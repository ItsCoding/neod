import {
	APP_IDS,
	driveLayoutDigest,
	type FileEntry,
	type FilePlace,
	type ManagedFolder,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { AccessProvider } from "@/features/access/useAccess";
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
	changeFavorites: vi.fn(),
	mounts: vi.fn(),
	access: vi.fn(),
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
			placeInfo: { mutate: host.placeInfo },
			favorites: { change: { mutate: host.changeFavorites } },
		},
		access: { mine: { query: host.access } },
		storage: {
			mounts: {
				list: { query: host.mounts },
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
	"/mnt",
	"/mnt/neo",
	"/mnt/neo/media",
	"/mnt/neo/nas",
	"/mnt/neo/slow",
	"/srv",
	"/srv/stacks",
	"/srv/stacks/immich",
	"/srv/stacks/immich/data",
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
	shares: [
		{ path: "/mnt/neo/media", reason: "Disconnected" },
		{ path: "/mnt/neo/slow", reason: "The NAS does not answer" },
		{ path: "/mnt/neo/nas", reason: null as string | null },
	],
});

/** The server's answer about these paths: the stack for its folder, and `over` on top. */
const info = (
	paths: string[],
	over: { users?: unknown[]; unchecked?: boolean } = {},
) => ({
	items: paths.map((path) => ({
		path,
		real: path,
		kind: path.startsWith("/srv/") ? "apps" : "yours",
	})),
	users: paths.some((path) => path.startsWith(STACK.path))
		? [{ type: "stack", name: "immich", path: STACK.path }]
		: [],
	unchecked: false,
	...over,
});
const MACHINE = { type: "machine", name: "web", path: `${HOME}/docs/disks` };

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
	host.changeFavorites.mockResolvedValue({ ok: true });
	host.mounts.mockResolvedValue([]);
	host.placeInfo.mockImplementation(async ({ paths }: { paths: string[] }) =>
		info(paths),
	);
});
afterEach(() => {
	slot.remove();
	vi.useRealTimers();
});

/** The files and folders in a drag, as the browser hands them over. */
function transfer() {
	const data = new Map<string, string>();
	return {
		get types() {
			return [...data.keys()];
		},
		setData: (type: string, value: string) => data.set(type, value),
		getData: (type: string) => data.get(type) ?? "",
		dropEffect: "none",
		effectAllowed: "all",
		items: [],
	};
}
async function drag(from: string, to: string) {
	const dataTransfer = transfer();
	fireEvent.dragStart(await row(from), { dataTransfer });
	fireEvent.dragOver(await row(to), { dataTransfer });
	fireEvent.drop(await row(to), { dataTransfer });
}
const tick = async (
	user: ReturnType<typeof userEvent.setup>,
	...names: string[]
) => {
	await row(names[0] as string);
	for (const name of names)
		await user.click(screen.getByRole("checkbox", { name: `Select ${name}` }));
};
const bulk = (name: RegExp) =>
	within(screen.getByRole("toolbar", { name: /selected/i })).getByRole(
		"button",
		{ name },
	);
const off = (button: HTMLElement) =>
	(button as HTMLButtonElement).disabled ||
	button.getAttribute("aria-disabled") === "true";
/** Every folder the browser asked for. */
const listed = () =>
	host.list.mock.calls.map(([input]) => input.path as string);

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
		// the shares are asked for their state of now, then the places are read again
		await waitFor(() => expect(host.mounts).toHaveBeenCalled());
		await waitFor(() =>
			expect(host.home.mock.calls.length).toBeGreaterThan(asked),
		);
	});

	it("is neod's own share too, which has no button: nothing below it is asked", async () => {
		host.home.mockImplementation(async () => ({
			...answer(),
			places: [
				...answer().places,
				place({
					id: "neo-share",
					group: "system",
					label: "neod's share",
					path: "/mnt/neo/nas",
					available: false,
					reason: "The NAS does not answer",
				}),
			],
			shares: [{ path: "/mnt/neo/nas", reason: "The NAS does not answer" }],
		}));
		renderBrowser({
			initialPath: "/mnt/neo/nas/neo-host",
			sidebarSlot: slot,
		});
		expect(
			await screen.findByText("neod's share does not answer"),
		).toBeTruthy();
		expect(listed().filter((p) => p.startsWith("/mnt/neo/nas"))).toEqual([]);
		expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
	});

	it("takes no drop", async () => {
		renderBrowser({ initialPath: "/mnt/neo" });
		await drag("nas", "media");
		expect(
			await screen.findByText("/mnt/neo/media: Disconnected."),
		).toBeTruthy();
		expect(host.rename).not.toHaveBeenCalled();
		expect(host.placeInfo).not.toHaveBeenCalled();
	});

	it("takes no upload", async () => {
		renderBrowser({ initialPath: "/mnt/neo/slow" });
		const text = await screen.findByText("Slow does not answer");
		const file = new File(["x"], "a.txt");
		fireEvent.drop(text, {
			dataTransfer: {
				types: ["Files"],
				items: [{ kind: "file", getAsFile: () => file }],
			},
		});
		expect(await screen.findByText("The NAS does not answer.")).toBeTruthy();
		expect(screen.queryByText("a.txt")).toBeNull();
	});

	it("is not asked for by the folder tree", async () => {
		renderBrowser({
			initialPath: "/mnt/neo/slow/films",
			sidebarSlot: slot,
		});
		expect(await screen.findByText("Slow does not answer")).toBeTruthy();
		await waitFor(() => expect(listed()).toContain("/mnt/neo"));
		expect(listed().filter((p) => p.startsWith("/mnt/neo/slow"))).toEqual([]);
	});

	it("is not asked for by the Move dialog", async () => {
		const user = renderBrowser({ initialPath: "/mnt/neo" });
		await tick(user, "nas");
		await user.click(bulk(/Move/));
		const dialog = await screen.findByRole("dialog", { name: /Move 1 item/ });
		await user.click(await within(dialog).findByText("media"));
		expect(await within(dialog).findByText("Disconnected.")).toBeTruthy();
		expect(listed()).not.toContain("/mnt/neo/media");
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
	beforeEach(() => {
		host.home.mockImplementation(async () => withThings());
	});

	it("disconnects the ordinary way first and offers Unmount anyway only when the share is busy", async () => {
		host.unmount.mockRejectedValueOnce(
			trpcError("The share is busy: bash (pid 7)", "CONFLICT"),
		);
		const user = renderBrowser({ sidebarSlot: slot });
		await user.click(
			await screen.findByRole("button", { name: "Disconnect Attic" }),
		);
		expect(host.unmount).toHaveBeenLastCalledWith({ name: "nas" });
		const dialog = await screen.findByRole("dialog", {
			name: "Disconnect Attic?",
		});
		expect(
			within(dialog).getByText("The share is busy: bash (pid 7)"),
		).toBeTruthy();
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

	it("offers no force where neod itself refuses, and says why", async () => {
		host.unmount.mockRejectedValueOnce(
			trpcError("Cannot unmount nas: stack immich is running", "CONFLICT"),
		);
		const user = renderBrowser({ sidebarSlot: slot });
		await user.click(
			await screen.findByRole("button", { name: "Disconnect Attic" }),
		);
		expect(
			await screen.findByText(/Cannot unmount nas: stack immich is running/),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Unmount anyway" })).toBeNull();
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

describe("where Settings is view only from this network", () => {
	it("Connect, Disconnect and Eject are off, as the server would refuse them", async () => {
		host.home.mockImplementation(async () => withThings());
		host.access.mockResolvedValue({
			network: "tailscale",
			ip: "100.64.0.7",
			levels: {
				...Object.fromEntries(APP_IDS.map((app) => [app, "full"])),
				settings: "view",
			},
			totpEnrolled: false,
			unlocks: [],
		});
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<ConfirmProvider>
						<AccessProvider>
							<FilesBrowser initialPath="/mnt/neo/media" sidebarSlot={slot} />
						</AccessProvider>
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		await screen.findByRole("button", { name: "Disconnect Attic" });
		for (const name of [
			"Connect Media",
			"Disconnect Attic",
			"Eject Stick",
			"Connect",
		])
			expect(off(screen.getByRole("button", { name })), name).toBe(true);
	});
});

describe("the places as the app's first screen", () => {
	it("is grouped, and Edit changes the order of the favorites", async () => {
		host.changeFavorites.mockResolvedValue({ ok: true });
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
		await waitFor(() =>
			expect(within(dialog).queryByText("Checking what uses this…")).toBeNull(),
		);
		expect(within(dialog).getByRole("button", { name: "Rename" })).toBeTruthy();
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

	it("asks too where the browser is locked to the stack's folder (the stack's Files tab)", async () => {
		const user = renderBrowser({ root: "/srv/stacks/immich" });
		await choose(user, "data", /^Delete/);
		expect(
			await screen.findByText(/The stack “immich” uses this folder/),
		).toBeTruthy();
		expect(host.placeInfo).toHaveBeenCalledWith(
			{ paths: ["/srv/stacks/immich/data"] },
			ALONE,
		);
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

/** A question is a call of its own: a batch would put several into one body. */
const ALONE = { context: { skipBatch: true } };

describe("until neod has said who uses a folder", () => {
	const CHECKING = "Checking what uses this…";
	const COULD_NOT = /neod could not check what uses/;
	const never = () => host.placeInfo.mockReturnValue(new Promise(() => {}));

	it("Rename and Delete wait, and say so", async () => {
		never();
		const user = renderBrowser();
		await choose(user, "docs", /^Rename/);
		let dialog = await screen.findByRole("dialog", { name: "Rename" });
		await user.type(within(dialog).getByRole("textbox"), "2");
		expect(within(dialog).getByText(CHECKING)).toBeTruthy();
		expect(off(within(dialog).getByRole("button", { name: /Rename/ }))).toBe(
			true,
		);
		await user.keyboard("{Enter}");
		expect(host.rename).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await choose(user, "docs", /^Delete/);
		dialog = await screen.findByRole("dialog", { name: /Delete this folder/ });
		expect(within(dialog).getByText(CHECKING)).toBeTruthy();
		expect(
			off(within(dialog).getByRole("button", { name: /Delete folder/ })),
		).toBe(true);
	});

	it("deleting several and Move to… wait too", async () => {
		never();
		const user = renderBrowser();
		await tick(user, "docs", "notes.txt");
		await user.click(bulk(/Delete/));
		let dialog = await screen.findByRole("dialog", { name: /Delete 2 items/ });
		// with a folder chosen the number is typed: that alone must not free the button
		await user.type(within(dialog).getByRole("textbox"), "2");
		expect(within(dialog).getByText(CHECKING)).toBeTruthy();
		expect(
			off(within(dialog).getByRole("button", { name: /Delete 2 items/ })),
		).toBe(true);
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await user.click(bulk(/Move/));
		dialog = await screen.findByRole("dialog", { name: /Move 2 items/ });
		await user.click(await within(dialog).findByText("target"));
		expect(within(dialog).getByText(CHECKING)).toBeTruthy();
		expect(
			off(within(dialog).getByRole("button", { name: /Move to target/ })),
		).toBe(true);
	});

	it("a move by drag waits", async () => {
		never();
		renderBrowser();
		await drag("docs", "target");
		expect(await screen.findByText(CHECKING)).toBeTruthy();
		expect(host.rename).not.toHaveBeenCalled();
	});

	it("a failed answer asks, saying that it could not check", async () => {
		host.placeInfo.mockRejectedValue(
			trpcError("The host is busy", "UNAVAILABLE"),
		);
		const user = renderBrowser();
		await choose(user, "docs", /^Rename/);
		const dialog = await screen.findByRole("dialog", { name: "Rename" });
		expect(await within(dialog).findByText(COULD_NOT)).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Rename anyway" }),
		).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await drag("docs", "target");
		const move = await screen.findByRole("dialog", { name: "Move “docs”?" });
		expect(within(move).getByText(COULD_NOT)).toBeTruthy();
		expect(host.rename).not.toHaveBeenCalled();
	});

	it("an answer that takes too long asks the same, and blocks no longer", async () => {
		never();
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderBrowser();
		await drag("docs", "target");
		// the server gives a share that is only waking up 5 s
		await act(() => vi.advanceTimersByTimeAsync(7000));
		expect(screen.queryByRole("dialog")).toBeNull();
		await act(() => vi.advanceTimersByTimeAsync(4000));
		const move = await screen.findByRole("dialog", { name: "Move “docs”?" });
		expect(within(move).getByText(COULD_NOT)).toBeTruthy();
	});

	it("an answer that is not complete is said", async () => {
		host.placeInfo.mockImplementation(async ({ paths }: { paths: string[] }) =>
			info(paths, { unchecked: true }),
		);
		const user = renderBrowser();
		await choose(user, "docs", /^Delete/);
		expect(await screen.findByText(COULD_NOT)).toBeTruthy();
	});

	it.each([
		["still loading", () => new Promise(() => {})],
		[
			"failed",
			() => Promise.reject(trpcError("The host is busy", "UNAVAILABLE")),
		],
	])("is asked also while the places are %s", async (_how, places) => {
		host.home.mockImplementation(places);
		const user = renderBrowser({ initialPath: "/srv/stacks" });
		await drag("immich", "spare");
		const move = await screen.findByRole("dialog", {
			name: "Move “immich”?",
		});
		expect(within(move).getByText(/The stack “immich” uses/)).toBeTruthy();
		expect(host.rename).not.toHaveBeenCalled();
		await user.click(within(move).getByRole("button", { name: "Cancel" }));
		await choose(user, "immich", /^Rename/);
		const dialog = await screen.findByRole("dialog", { name: "Rename" });
		expect(
			await within(dialog).findByText(/The stack “immich” uses/),
		).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await tick(user, "immich", "spare");
		await user.click(bulk(/Delete/));
		expect(
			await screen.findByText(/The stack “immich” uses part of/),
		).toBeTruthy();
	});
});

describe("what only the server knows is said on every way of changing", () => {
	beforeEach(() => {
		host.placeInfo.mockImplementation(async ({ paths }: { paths: string[] }) =>
			info(paths, { users: [MACHINE] }),
		);
	});
	const SAID = /The machine “web” has a disk in/;

	it("deleting several", async () => {
		const user = renderBrowser();
		await tick(user, "docs", "notes.txt");
		await user.click(bulk(/Delete/));
		expect(await screen.findByText(SAID)).toBeTruthy();
		expect(host.placeInfo).toHaveBeenCalledWith(
			{ paths: [`${HOME}/docs`, `${HOME}/notes.txt`] },
			ALONE,
		);
	});

	it("Move to… of one item", async () => {
		const user = renderBrowser();
		await choose(user, "docs", /^Move/);
		expect(await screen.findByText(SAID)).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /^Move to .* anyway$/ }),
		).toBeTruthy();
	});

	it("drag", async () => {
		renderBrowser();
		await drag("docs", "target");
		const move = await screen.findByRole("dialog", { name: "Move “docs”?" });
		expect(within(move).getByText(SAID)).toBeTruthy();
	});

	it("a drag of something nobody uses moves without a question", async () => {
		host.placeInfo.mockImplementation(async ({ paths }: { paths: string[] }) =>
			info(paths),
		);
		renderBrowser();
		await drag("docs", "target");
		await waitFor(() =>
			expect(host.rename).toHaveBeenCalledWith({
				from: `${HOME}/docs`,
				to: `${HOME}/target/docs`,
			}),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("Favorites: each change is sent as what was done", () => {
	it("adds a folder", async () => {
		const user = renderBrowser();
		await choose(user, "docs", "Add to Favorites");
		await waitFor(() =>
			expect(host.changeFavorites).toHaveBeenCalledWith({
				op: "add",
				paths: [`${HOME}/docs`],
				before: null,
			}),
		);
		expect(await screen.findByText("Added “docs” to Favorites")).toBeTruthy();
	});

	it("removes one", async () => {
		host.home.mockImplementation(async () => ({
			...answer(),
			places: [
				...answer().places,
				place({
					id: "fav:1",
					group: "favorites",
					label: "docs",
					path: `${HOME}/docs`,
				}),
			],
			favorites: [
				{ path: HOME, label: "Home" },
				{ path: `${HOME}/docs`, label: "docs" },
			],
		}));
		const user = renderBrowser({ sidebarSlot: slot });
		await user.click(
			await screen.findByRole("button", {
				name: "Remove docs from Favorites",
			}),
		);
		await waitFor(() =>
			expect(host.changeFavorites).toHaveBeenCalledWith({
				op: "remove",
				path: `${HOME}/docs`,
			}),
		);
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
