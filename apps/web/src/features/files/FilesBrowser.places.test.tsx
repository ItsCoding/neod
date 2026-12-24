import {
	driveLayoutDigest,
	type FileEntry,
	type FilePlace,
	type ManagedFolder,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { FilesBrowser, type FilesBrowserProps } from "./FilesBrowser";
import { baseName, parentOf } from "./paths";
import { PlacesScreen } from "./places";

// This server's own places: the grouped sidebar, a share that is not there, the question before an app's folder is
// changed, Favorites and the two keys.

const host = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	rename: vi.fn(),
	remove: vi.fn(),
	placeInfo: vi.fn(),
	setFavorites: vi.fn(),
	mount: vi.fn(),
	unmount: vi.fn(),
	eject: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: host.home },
			list: { query: host.list },
			rename: { mutate: host.rename },
			remove: { mutate: host.remove },
			placeInfo: { query: host.placeInfo },
			favorites: { set: { mutate: host.setFavorites } },
		},
		storage: {
			mounts: {
				mount: { mutate: host.mount },
				unmount: { mutate: host.unmount },
			},
		},
		disk: {
			drives: { query: async () => ({ drives: [DRIVE] }) },
			drive: { eject: { mutate: host.eject } },
		},
	},
}));

const HOME = "/home/user";
const DIRS = [
	"/",
	HOME,
	`${HOME}/.cache`,
	`${HOME}/docs`,
	`${HOME}/target`,
	"/srv",
	"/srv/stacks",
	"/srv/stacks/immich",
	"/srv/stacks/spare",
];

const place = (
	over: Partial<FilePlace> & Pick<FilePlace, "id" | "group" | "path" | "label">,
): FilePlace => ({
	kind: "yours",
	available: true,
	reason: null,
	as: "neo",
	detach: null,
	...over,
});

const share = (name: string, label: string, reason: string, on: boolean) =>
	place({
		id: `share:${name}`,
		group: "locations",
		label,
		path: `/mnt/neo/${name}`,
		available: false,
		reason,
		detach: { kind: "share", name, connected: on },
	});

const STACK: ManagedFolder = {
	path: "/srv/stacks/immich",
	kind: "apps",
	text: "Files of the stack immich.",
	users: [{ type: "stack", name: "immich" }],
};

const answer = () => ({
	home: HOME,
	user: "user",
	maxUploadBytes: 1000,
	places: [
		place({
			id: "home",
			group: "favorites",
			label: "Home",
			path: HOME,
			as: "login",
		}),
		share("media", "Media", "Disconnected", false),
		share("slow", "Slow", "The NAS does not answer", true),
		place({
			id: "stacks",
			group: "apps",
			label: "Stacks",
			path: "/srv/stacks",
			kind: "apps",
		}),
	],
	favorites: [{ path: HOME, label: "Home" }],
	managed: [STACK],
	areas: { apps: ["/srv/stacks"], neoShare: null },
});

const entry = (path: string, type: "dir" | "file"): FileEntry => ({
	name: baseName(path),
	type,
	size: 1,
	mtime: 1_700_000_000_000,
	mode: 0o755,
	link: null,
});

let slot: HTMLElement;

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	slot = document.body.appendChild(document.createElement("div"));
	host.home.mockImplementation(async () => answer());
	host.list.mockImplementation(async ({ path }: { path: string }) => ({
		path,
		truncated: false,
		entries: [
			...DIRS.filter((d) => d !== "/" && parentOf(d) === path).map((d) =>
				entry(d, "dir"),
			),
			...(path === HOME ? [entry(`${HOME}/notes.txt`, "file")] : []),
		],
	}));
	host.rename.mockResolvedValue({ ok: true });
	host.remove.mockResolvedValue({ ok: true });
	host.mount.mockResolvedValue({ ok: true });
	host.unmount.mockResolvedValue({ ok: true });
	host.eject.mockResolvedValue({ poweredOff: true });
	host.setFavorites.mockResolvedValue({ ok: true });
	host.placeInfo.mockImplementation(async ({ path }: { path: string }) => ({
		kind: path.startsWith("/srv/") ? "apps" : "yours",
		label: "Somewhere",
		users: path.startsWith(STACK.path)
			? [{ type: "stack", name: "immich", path: STACK.path }]
			: [],
	}));
});
afterEach(() => slot.remove());

function renderBrowser(props: FilesBrowserProps = {}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesBrowser {...props} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

const row = (name: string) => screen.findByRole("row", { name });
const choose = async (
	user: ReturnType<typeof userEvent.setup>,
	name: string,
	item: string | RegExp,
) => {
	await user.click(
		within(await row(name)).getByRole("button", {
			name: `Actions for ${name}`,
		}),
	);
	await user.click(await screen.findByRole("menuitem", { name: item }));
};

describe("a share that is not there", () => {
	it("disconnected: is never listed, says so and connects from there", async () => {
		const user = renderBrowser({ initialPath: "/mnt/neo/media" });
		expect(await screen.findByText("This share is disconnected")).toBeTruthy();
		expect(host.list).not.toHaveBeenCalledWith({ path: "/mnt/neo/media" });
		await user.click(screen.getByRole("button", { name: "Connect" }));
		await waitFor(() =>
			expect(host.mount).toHaveBeenCalledWith({ name: "media" }),
		);
	});

	it("does not answer: says so for a folder below it too, and asks again only on Try again", async () => {
		const user = renderBrowser({ initialPath: "/mnt/neo/slow/films" });
		expect(await screen.findByText("Slow does not answer")).toBeTruthy();
		expect(host.list).not.toHaveBeenCalledWith({ path: "/mnt/neo/slow/films" });
		const asked = host.home.mock.calls.length;
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() =>
			expect(host.home.mock.calls.length).toBeGreaterThan(asked),
		);
	});
});

const DRIVE = {
	id: "usb-1",
	path: "/dev/sdb",
	sizeBytes: 1,
	model: "Stick",
	vendor: "Acme",
	serial: "1",
	table: "gpt",
	partitions: [
		{
			path: "/dev/sdb1",
			start: 0,
			sizeBytes: 1,
			uuid: "u",
			mountpoints: ["/media/neo/stick"],
		},
	],
};

const withThings = () => {
	const base = answer();
	return {
		...base,
		places: [
			...base.places,
			place({
				id: "share:nas",
				group: "locations",
				label: "Attic",
				path: "/mnt/neo/nas",
				detach: { kind: "share", name: "nas", connected: true },
			}),
			place({
				id: "drive:0",
				group: "locations",
				label: "Stick",
				path: "/media/neo/stick",
				detach: { kind: "drive", name: "Stick", connected: true },
			}),
		],
	};
};

describe("Disconnect and Eject in the sidebar", () => {
	beforeEach(() => host.home.mockImplementation(async () => withThings()));

	it("disconnects the ordinary way first and offers Unmount anyway only when the share is busy", async () => {
		host.unmount.mockRejectedValueOnce(
			trpcError("Held by the stack immich", "CONFLICT"),
		);
		const user = renderBrowser({ sidebarSlot: slot });
		await user.click(
			await screen.findByRole("button", { name: "Disconnect Attic" }),
		);
		expect(host.unmount).toHaveBeenLastCalledWith({ name: "nas" });
		const dialog = await screen.findByRole("dialog", {
			name: "Disconnect Attic?",
		});
		expect(within(dialog).getByText("Held by the stack immich")).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Unmount anyway" }),
		);
		await waitFor(() =>
			expect(host.unmount).toHaveBeenLastCalledWith({
				name: "nas",
				force: true,
			}),
		);
		expect(await screen.findByText("Attic is disconnected.")).toBeTruthy();
	});

	it("ejects the drive mounted at the place", async () => {
		const user = renderBrowser({ sidebarSlot: slot });
		await user.click(
			await screen.findByRole("button", { name: "Eject Stick" }),
		);
		await waitFor(() =>
			expect(host.eject).toHaveBeenCalledWith({
				driveId: "usb-1",
				expect: driveLayoutDigest(DRIVE as never),
			}),
		);
		expect(await screen.findByText("Stick can be unplugged.")).toBeTruthy();
	});
});

describe("the places as the app's first screen", () => {
	it("is grouped, and Edit changes the order of the favorites", async () => {
		host.setFavorites.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<ConfirmProvider>
						<PlacesScreen hrefOf={(path) => path} onOpen={vi.fn()} />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		const favorites = await screen.findByRole("list", { name: "Favorites" });
		expect(within(favorites).getByRole("link", { name: /Home/ })).toBeTruthy();
		// a share that is not there is shown with the reason and is no link
		const places = screen.getByRole("list", { name: "Locations" });
		expect(within(places).queryByRole("link")).toBeNull();
		expect(within(places).getByText("Disconnected")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Edit" }));
		expect(screen.getByRole("button", { name: "Move Home up" })).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Remove Home from Favorites" }),
		).toBeNull();
		expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
	});
});

describe("an app's folder", () => {
	it("renaming it names the app and asks", async () => {
		const user = renderBrowser({ initialPath: "/srv/stacks" });
		await choose(user, "immich", /^Rename/);
		const dialog = await screen.findByRole("dialog", { name: "Rename" });
		expect(
			await within(dialog).findByText(/The stack “immich” uses this folder/),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Rename anyway" }),
		).toBeTruthy();
	});

	it("renaming a folder of your own asks nothing new", async () => {
		const user = renderBrowser();
		await choose(user, "docs", /^Rename/);
		const dialog = await screen.findByRole("dialog", { name: "Rename" });
		await waitFor(() => expect(host.placeInfo).toHaveBeenCalled());
		expect(
			await within(dialog).findByRole("button", { name: "Rename" }),
		).toBeTruthy();
		expect(within(dialog).queryByText(/stack/)).toBeNull();
	});

	it("deleting it asks", async () => {
		const user = renderBrowser({ initialPath: "/srv/stacks" });
		await choose(user, "immich", /^Delete/);
		expect(
			await screen.findByText(/The stack “immich” uses this folder/),
		).toBeTruthy();
	});

	it("deleting several asks when one of them is an app's", async () => {
		const user = renderBrowser({ initialPath: "/srv/stacks" });
		await row("immich");
		await user.click(screen.getByRole("checkbox", { name: "Select immich" }));
		await user.click(screen.getByRole("checkbox", { name: "Select spare" }));
		await user.click(
			within(screen.getByRole("toolbar", { name: /selected/i })).getByRole(
				"button",
				{ name: /Delete/ },
			),
		);
		expect(
			await screen.findByText(/The stack “immich” uses part of what you chose/),
		).toBeTruthy();
	});

	it("a move by drag waits for Move anyway", async () => {
		const user = renderBrowser({ initialPath: "/srv/stacks" });
		const data = new Map<string, string>();
		const dataTransfer = {
			get types() {
				return [...data.keys()];
			},
			setData: (type: string, value: string) => data.set(type, value),
			getData: (type: string) => data.get(type) ?? "",
			dropEffect: "none",
			effectAllowed: "all",
			items: [],
		};
		fireEvent.dragStart(await row("immich"), { dataTransfer });
		fireEvent.dragOver(await row("spare"), { dataTransfer });
		fireEvent.drop(await row("spare"), { dataTransfer });
		const dialog = await screen.findByRole("dialog", {
			name: "Move “immich”?",
		});
		expect(host.rename).not.toHaveBeenCalled();
		await user.click(
			within(dialog).getByRole("button", { name: "Move anyway" }),
		);
		await waitFor(() =>
			expect(host.rename).toHaveBeenCalledWith({
				from: "/srv/stacks/immich",
				to: "/srv/stacks/spare/immich",
			}),
		);
	});

	it("Move to… says it too", async () => {
		const user = renderBrowser({ initialPath: "/srv/stacks" });
		await choose(user, "immich", /^Move/);
		expect(
			await screen.findByRole("button", { name: /^Move to .* anyway$/ }),
		).toBeTruthy();
	});

	it("wears App and a mark in the path bar", async () => {
		renderBrowser({ initialPath: "/srv/stacks/immich" });
		expect(await screen.findByText("App")).toBeTruthy();
		expect(
			screen.getByRole("button", {
				name: "immich: Files of the stack immich.",
			}),
		).toBeTruthy();
	});
});

describe("Favorites from the folder's menu", () => {
	it("adds a folder to the list the server has", async () => {
		const user = renderBrowser();
		await choose(user, "docs", "Add to Favorites");
		await waitFor(() =>
			expect(host.setFavorites).toHaveBeenCalledWith({
				favorites: [
					{ path: HOME, label: "Home" },
					{ path: `${HOME}/docs`, label: "docs" },
				],
				removed: [],
			}),
		);
		expect(await screen.findByText("Added “docs” to Favorites")).toBeTruthy();
	});
});

const press = (target: Element, key: string, code: string) =>
	fireEvent.keyDown(target, { key, code, ctrlKey: true, shiftKey: true });

describe("the keys", () => {
	it("Ctrl+Shift+G opens Go to folder, from around the browser too", async () => {
		renderBrowser({ sidebarSlot: slot });
		await row("docs");
		press(document.body, "G", "KeyG");
		expect(screen.getByRole("combobox", { name: "Go to folder" })).toBeTruthy();
	});

	it("leaves a text field and a terminal their keys, and a pane that is not the active one the window's", async () => {
		renderBrowser({ keys: false });
		await row("docs");
		const field = document.body.appendChild(document.createElement("input"));
		const terminal = document.body.appendChild(document.createElement("div"));
		terminal.className = "xterm";
		press(field, "G", "KeyG");
		press(terminal, "G", "KeyG");
		press(document.body, "G", "KeyG");
		expect(screen.queryByRole("combobox", { name: "Go to folder" })).toBeNull();
		// its own rows still answer
		press(await row("docs"), "G", "KeyG");
		expect(screen.getByRole("combobox", { name: "Go to folder" })).toBeTruthy();
		field.remove();
		terminal.remove();
	});

	it("Ctrl+Shift+. shows the hidden files and says so", async () => {
		renderBrowser();
		await row("docs");
		press(document.body, ">", "Period");
		expect(await row(".cache")).toBeTruthy();
		expect(await screen.findByText("Hidden files are shown")).toBeTruthy();
	});
});
