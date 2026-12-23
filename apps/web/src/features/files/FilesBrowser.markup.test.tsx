import type { FileEntry } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { trpcError } from "@/test/errors";
import { FilesBrowser, type FilesBrowserProps } from "./FilesBrowser";
import { RemoteBanner } from "./RemoteBanner";
import { type FilesTarget, FilesTargetProvider } from "./target";
import { registerTerminalCd } from "./terminal-bridge";

// The rendered markup of the Files browser, recorded before it is cut into parts (plan FA0). It must not change while the
// parts are moved out, and it goes when they are all out.

process.env.TZ = "UTC";

const api = vi.hoisted(() => ({
	send: vi.fn(),
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
		},
	},
}));
vi.mock("./upload", async (original) => ({
	...(await original<typeof import("./upload")>()),
	sendUpload: api.send,
}));

const HOME = "/home/user";

const entry = (
	name: string,
	type: FileEntry["type"],
	link: FileEntry["link"] = null,
): FileEntry => ({
	name,
	type,
	size: 2048,
	mtime: 1_700_000_000_000,
	mode: type === "dir" ? 0o755 : 0o644,
	link,
});

const ENTRIES: FileEntry[] = [
	entry("docs", "dir"),
	entry("empty-dir", "dir"),
	entry("hidden-only", "dir"),
	entry("locked", "dir"),
	entry("slow", "dir"),
	entry("a.zip", "file"),
	entry("compose.yaml", "file"),
	entry("notes.txt", "file"),
	entry("pic.png", "file"),
	entry(".profile", "file"),
	entry("to-dir", "symlink", { target: "docs", kind: "dir" }),
	entry("to-file", "symlink", { target: "notes.txt", kind: "file" }),
	entry("gone", "symlink", { target: "nowhere", kind: "broken" }),
	entry("sock", "other"),
];

const homeAnswer = {
	home: HOME,
	user: "user",
	maxUploadBytes: 100_000,
	places: [
		{ id: "home", label: "Home", path: HOME, available: true, as: "login" },
		{ id: "host", label: "Host (/)", path: "/", available: true, as: "login" },
		{
			id: "shares",
			label: "Shares",
			path: "/mnt/neo",
			available: true,
			as: "neo",
		},
		{
			id: "stacks",
			label: "Stacks",
			path: "/srv/stacks",
			available: false,
			as: "neo",
		},
	],
};

const VM: FilesTarget = {
	sessionId: "abcde12345",
	device: "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c",
	machine: "vm-web",
};

async function list({ path }: { path: string }) {
	const name = path.split("/").pop();
	if (name === "slow") return new Promise<never>(() => {});
	if (name === "locked") throw trpcError("Permission denied", "FORBIDDEN");
	if (name === "missing") throw trpcError("Not found", "NOT_FOUND");
	if (name === "broken") throw trpcError("It broke", "INTERNAL_SERVER_ERROR");
	if (name === "empty-dir") return { path, entries: [], truncated: false };
	if (name === "hidden-only")
		return { path, entries: [entry(".a", "file")], truncated: false };
	return { path, entries: ENTRIES, truncated: path === "/mnt/neo" };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
	document.body.innerHTML = "";
	api.home.mockImplementation(async () => homeAnswer);
	api.list.mockImplementation(list);
	api.stat.mockRejectedValue(trpcError("Not found", "NOT_FOUND"));
	api.send.mockImplementation(() => new Promise(() => {}));
});
afterAll(() => vi.useRealTimers());

const appHost = (kind: AppHost["kind"], wide: boolean): AppHost => ({
	kind,
	app: "files",
	wide,
	measured: true,
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
});

function mount({
	host = null,
	target = null,
	props = {},
	above,
}: {
	host?: AppHost | null;
	target?: FilesTarget | null;
	props?: FilesBrowserProps;
	above?: React.ReactNode;
} = {}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<AppHostContext.Provider value={host}>
						<FilesTargetProvider target={target}>
							{above}
							<FilesBrowser {...props} />
						</FilesTargetProvider>
					</AppHostContext.Provider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

/** One tag per line, and the ids React and Radix make up numbered in the order they appear. */
function markup(html: string) {
	const ids = new Map<string, string>();
	return html
		.replace(/_r_[0-9a-z]+_/g, (id) => {
			if (!ids.has(id)) ids.set(id, `_id${ids.size}_`);
			return ids.get(id) as string;
		})
		.replace(/></g, ">\n<");
}
const shot = (name: string) =>
	expect(markup(document.body.innerHTML)).toMatchSnapshot(name);

const row = (name: string) => screen.findByRole("row", { name });
type User = ReturnType<typeof userEvent.setup>;

/** Opens the menu behind `trigger`, records it and closes it again. */
async function menuShot(user: User, trigger: string, name: string) {
	await user.click(screen.getByRole("button", { name: trigger }));
	const menu = await screen.findByRole("menu");
	expect(markup(menu.outerHTML)).toMatchSnapshot(name);
	await user.keyboard("{Escape}");
	await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}
const rowMenus = async (user: User, names: string[], state: string) => {
	for (const name of names)
		await menuShot(user, `Actions for ${name}`, `${state}: menu of ${name}`);
};
const EVERY = [
	"docs",
	"a.zip",
	"notes.txt",
	"pic.png",
	"to-dir",
	"to-file",
	"gone",
	"sock",
];

const upload = () =>
	fireEvent.change(screen.getByTestId("fb-picker"), {
		target: { files: [new File(["hello"], "new.txt")] },
	});

/** A drag of the row `name` held over the crumb or folder row `over`. */
function dragOver(name: HTMLElement, over: HTMLElement) {
	const data = new Map<string, string>();
	const dataTransfer = {
		get types() {
			return [...data.keys()];
		},
		setData: (type: string, value: string) => data.set(type, value),
		getData: (type: string) => data.get(type) ?? "",
		effectAllowed: "",
		dropEffect: "",
	};
	fireEvent.dragStart(name, { dataTransfer });
	fireEvent.dragOver(over, { dataTransfer });
}

function sidebar() {
	const slot = document.createElement("div");
	slot.id = "slot";
	document.body.append(slot);
	return slot;
}

describe("the markup of the Files browser", () => {
	it("in a wide window", async () => {
		const user = userEvent.setup();
		mount({
			host: appHost("window", true),
			props: {
				sidebarSlot: sidebar(),
				initialPath: `${HOME}/docs`,
				barExtra: <button type="button">Split</button>,
				onOpenInTerminal: vi.fn(),
				onShareLink: vi.fn(),
			},
		});
		await row("notes.txt");
		shot("wide window");
		await menuShot(user, "New", "wide window: New");
		await rowMenus(user, EVERY, "wide window");
		const crumb = screen.getByRole("button", { name: "user" });
		dragOver(await row("notes.txt"), crumb);
		expect(crumb.className).toContain("is-drop");
		shot("wide window: rows held over a crumb");
		fireEvent.dragEnd(await row("notes.txt"));
		await user.click(
			screen.getByRole("checkbox", { name: "Select notes.txt" }),
		);
		await user.click(screen.getByRole("checkbox", { name: "Select docs" }));
		await user.click(screen.getByRole("button", { name: "Select" }));
		shot("wide window: ticked");
		await user.click(screen.getByRole("button", { name: "Type a path" }));
		shot("wide window: typing a path");
		await user.keyboard("{Escape}");
		upload();
		await screen.findByRole("region", { name: "Uploads" });
		await screen.findByRole("progressbar");
		shot("wide window: uploading");
	});

	it("in no app frame", async () => {
		mount({ props: { onOpenInTerminal: vi.fn() } });
		await row("notes.txt");
		shot("classic page");
	});

	it("in a narrow window", async () => {
		const user = userEvent.setup();
		mount({
			host: appHost("window", false),
			props: { onOpenInTerminal: vi.fn(), onShareLink: vi.fn() },
		});
		await row("notes.txt");
		shot("narrow window");
		await menuShot(user, "New", "narrow window: New");
		await rowMenus(user, ["docs", "notes.txt"], "narrow window");
		await user.click(screen.getByRole("button", { name: "Folder tree" }));
		await screen.findByRole("dialog");
		shot("narrow window: folder tree");
	});

	it("on the phone", async () => {
		const user = userEvent.setup();
		mount({ host: appHost("phone", false) });
		await row("notes.txt");
		shot("phone");
		upload();
		await screen.findByRole("button", { name: /1 uploading/ });
		shot("phone: uploading");
		await user.dblClick(await row("notes.txt"));
		await screen.findByRole("region", { name: "Editor" });
		shot("phone: editor");
	});

	it("as a pane of a split window", async () => {
		const user = userEvent.setup();
		const traySlot = document.createElement("div");
		document.body.append(traySlot);
		mount({
			host: appHost("window", true),
			props: {
				paneLabel: "Left pane",
				traySlot,
				sidebarSlot: null,
				barExtra: <button type="button">Split</button>,
			},
		});
		await row("notes.txt");
		shot("split pane");
		await menuShot(user, "New", "split pane: New");
		await menuShot(user, "More actions", "split pane: More");
		upload();
		await screen.findByRole("region", { name: "Uploads, Left pane" });
		await screen.findByRole("progressbar");
		shot("split pane: uploading");
	});

	it("as a pane of a stacked split", async () => {
		const user = userEvent.setup();
		mount({
			host: appHost("window", false),
			props: { paneLabel: "Right pane", onOpenInTerminal: vi.fn() },
		});
		await row("notes.txt");
		shot("stacked split pane");
		await menuShot(user, "More actions", "stacked split pane: More");
	});

	it.each([false, true])("beside a machine, watching: %s", async (readOnly) => {
		const user = userEvent.setup();
		const off = registerTerminalCd(VM.sessionId, vi.fn());
		api.home.mockResolvedValue({ ...homeAnswer, machine: "vm-web" });
		mount({
			target: { ...VM, readOnly },
			above: (
				<RemoteBanner
					target="vm-web"
					address="192.168.1.21"
					session={VM.sessionId}
					path={HOME}
				/>
			),
		});
		await row("notes.txt");
		shot(`machine, watching ${readOnly}`);
		await rowMenus(user, ["docs", "a.zip"], `machine, watching ${readOnly}`);
		off();
	});

	it("of a machine that cannot be reached", async () => {
		api.home.mockRejectedValue(
			trpcError("vm-web is stopped", "SERVICE_UNAVAILABLE"),
		);
		mount({ target: VM, above: <RemoteBanner target="vm-web" path="/" /> });
		await screen.findByRole("button", { name: "Try again" });
		shot("machine, unreachable");
	});

	it("of a read-only root", async () => {
		const user = userEvent.setup();
		mount({
			host: appHost("window", true),
			props: {
				root: HOME,
				rootLabel: "my-stack",
				readOnly: true,
				readOnlyNote: "These files are only shown.",
				initialPath: `${HOME}/docs`,
				banner: <p>A banner of the page.</p>,
				decorate: (path) =>
					path.endsWith("compose.yaml")
						? { badge: "config", readOnly: true }
						: null,
			},
		});
		await row("notes.txt");
		shot("read-only root");
		await rowMenus(
			user,
			["docs", "a.zip", "notes.txt", "compose.yaml"],
			"read-only root",
		);
		await user.click(
			screen.getByRole("checkbox", { name: "Select notes.txt" }),
		);
		shot("read-only root: ticked");
	});

	it("of a root that can be changed, with a pinned file", async () => {
		const user = userEvent.setup();
		mount({
			props: {
				root: HOME,
				decorate: (path) =>
					path.endsWith("compose.yaml")
						? { badge: "config", readOnly: true }
						: null,
				onShareLink: vi.fn(),
			},
		});
		await row("notes.txt");
		shot("root with a pinned file");
		await rowMenus(
			user,
			["compose.yaml", "notes.txt"],
			"root with a pinned file",
		);
	});

	it.each([
		["empty folder", { initialPath: `${HOME}/empty-dir` }],
		["hidden files only", { initialPath: `${HOME}/hidden-only` }],
		[
			"empty read-only folder",
			{ initialPath: `${HOME}/empty-dir`, readOnly: true },
		],
		["loading", { initialPath: `${HOME}/slow` }],
		["no access", { initialPath: `${HOME}/locked`, root: HOME }],
		["not there", { initialPath: `${HOME}/missing`, root: HOME }],
		["another error", { initialPath: `${HOME}/broken`, root: HOME }],
		["gone start folder", { initialPath: `${HOME}/missing` }],
		["truncated share", { initialPath: "/mnt/neo" }],
	] as [string, FilesBrowserProps][])("with: %s", async (name, props) => {
		mount({ props });
		if (name === "loading")
			await waitFor(() => expect(api.list).toHaveBeenCalled());
		else if (name === "gone start folder" || name === "truncated share")
			await row("notes.txt");
		else if (["no access", "not there", "another error"].includes(name))
			await screen.findByRole("button", { name: "Try again" });
		else await screen.findByText("This folder is empty");
		shot(name);
	});

	it("of an error on a folder reached from home", async () => {
		const user = userEvent.setup();
		mount();
		await user.dblClick(await row("locked"));
		await screen.findByRole("button", { name: "Try again" });
		shot("no access, below home");
	});

	it("of the Move dialog", async () => {
		const user = userEvent.setup();
		mount();
		await row("notes.txt");
		await user.click(screen.getByRole("button", { name: "Actions for docs" }));
		await user.click(await screen.findByRole("menuitem", { name: /Move to/ }));
		await screen.findByRole("button", { name: "empty-dir" });
		shot("Move dialog: where the items are");
		const open = async (name: string) =>
			user.click(await screen.findByRole("button", { name }));
		await open("empty-dir");
		await screen.findByText("There are no folders here.");
		shot("Move dialog: no folders");
		await open("Parent folder");
		await open("locked");
		await screen.findByText("Permission denied");
		shot("Move dialog: error");
		await open("Home folder");
		await open("slow");
		shot("Move dialog: loading");
		await user.selectOptions(
			screen.getAllByRole("combobox", { name: "Place" }).at(-1) as HTMLElement,
			"shares",
		);
		await screen.findByRole("button", { name: "empty-dir" });
		shot("Move dialog: a share");
	});

	it("of the Copy dialog inside a root", async () => {
		const user = userEvent.setup();
		mount({ props: { root: HOME, rootLabel: "my-stack" } });
		await row("notes.txt");
		await user.click(
			screen.getByRole("button", { name: "Actions for notes.txt" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Copy to/ }));
		await screen.findByRole("button", { name: "empty-dir" });
		shot("Copy dialog in a root");
	});
});
