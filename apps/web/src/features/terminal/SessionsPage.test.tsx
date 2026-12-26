import {
	APP_IDS,
	DEFAULT_TERMINAL_SETTINGS,
	refusalMessage,
} from "@neo/shared";
import {
	focusManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { AccessProvider } from "@/features/access/useAccess";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	ScreenTitleBar,
} from "@/features/native/ScreenChrome";
import { OpenServiceProvider } from "@/lib/open-service";
import { type WindowApi, WindowContext } from "@/lib/window";
import {
	confirmRequiredError,
	transportRefusedError,
	trpcError,
} from "@/test/errors";
import { mockViewport } from "@/test/media";
import { SessionsPage } from "./SessionsPage";
import { server } from "./servers/fixtures.test.support";
import { TakeoverToast } from "./TakeoverToast";
import { DEVICE, PHONE, session } from "./test-socket";
import { instance, ROUTE, status as vsStatus } from "./vscode-fixtures";
import { moveTab, updateTerminalWindows } from "./windows";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	targets: vi.fn(),
	events: vi.fn(),
	create: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
	rename: vi.fn(),
	kill: vi.fn(),
	detach: vi.fn(),
	remove: vi.fn(),
	clearEnded: vi.fn(),
	features: vi.fn(),
	vsStatus: vi.fn(),
	vsStart: vi.fn(),
	vsOpen: vi.fn(),
	accessMine: vi.fn(),
	services: vi.fn(),
	servers: vi.fn(),
	machines: vi.fn(),
	boxes: vi.fn(),
	settingsGet: vi.fn(),
	settingsSet: vi.fn(),
	quickRename: vi.fn(),
	quickRemove: vi.fn(),
	probe: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		sshServers: { list: { query: mocks.servers } },
		machines: { list: { query: mocks.machines } },
		boxes: {
			list: { query: mocks.boxes },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		vscode: {
			status: { query: mocks.vsStatus },
			start: { mutate: mocks.vsStart },
			open: { mutate: mocks.vsOpen },
		},
		desktop: { services: { list: { query: mocks.services } } },
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
		access: {
			mine: { query: mocks.accessMine },
		},
		terminal: {
			claude: { probe: { query: mocks.probe } },
			sessions: {
				list: { query: mocks.list },
				watch: { subscribe: mocks.watch },
				create: { mutate: mocks.create },
				rename: { mutate: mocks.rename },
				kill: { mutate: mocks.kill },
				detach: { mutate: mocks.detach },
				remove: { mutate: mocks.remove },
				clearEnded: { mutate: mocks.clearEnded },
			},
			targets: { list: { query: mocks.targets } },
			events: { subscribe: mocks.events },
			settings: {
				get: { query: mocks.settingsGet },
				set: { mutate: mocks.settingsSet },
				quickStarts: {
					rename: { mutate: mocks.quickRename },
					remove: { mutate: mocks.quickRemove },
				},
			},
		},
	},
}));

const HERE = session({ id: "abcde12345", name: "build", paneCommand: "vim" });
const ELSEWHERE = session({
	id: "fghij67890",
	name: "logs",
	controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
	paneCommand: "tail",
});
const MIRRORED = session({
	id: "klmno13579",
	name: "ops",
	controller: null,
	mirrors: [{ device: DEVICE, attachedAt: 1, lastSeenAt: 2 }],
});
const HOST = { id: "host", label: "neo-host (host)", kind: "host" as const };

type Observer<T> = { onData: (value: T) => void };
let pushObserver: Observer<unknown> | undefined;

/** The desktop window the page is in, for the tests of a minimized one. */
const FRAME: WindowApi = {
	id: "w1",
	key: "terminal",
	focused: true,
	close: () => {},
	setTitle: () => {},
	setBadge: () => {},
	setChromeless: () => {},
	setKeyboardCapture: () => {},
	setCloseGuard: () => {},
	registerCloseGuard: () => () => {},
	toggleFullscreen: () => {},
};
let setMinimized: (minimized: boolean) => void = () => {};
function InFrame({ start, children }: { start: boolean; children: ReactNode }) {
	const [minimized, set] = useState(start);
	setMinimized = (next) => act(() => set(next));
	return (
		<WindowContext.Provider value={{ window: FRAME, visible: !minimized }}>
			{children}
		</WindowContext.Provider>
	);
}

/** `/terminal/new?…` with an address that changes while the page stays, as a second link does it. */
type Link = {
	target?: string;
	cwd?: string;
	command?: string;
	/** `/terminal/sessions`: the panel is closed. */
	closed?: boolean;
};
let follow: (link: Link) => void = () => {};
function Linked({ first }: { first: Link }) {
	const [link, set] = useState(first);
	follow = (next) => act(() => set(next));
	return (
		<SessionsPage
			newSession={!link.closed}
			initialTarget={link.target}
			initialCwd={link.cwd}
			initialCommand={link.command}
		/>
	);
}

function renderPage({
	link,
	newSession = false,
	initialTarget,
	access = false,
	minimized,
	staleTime,
	cachedTargets,
}: {
	link?: Link;
	/** What the app read of the targets on an earlier visit. */
	cachedTargets?: readonly unknown[];
	newSession?: boolean;
	initialTarget?: string;
	/** Inside the network access provider (the policy). */
	access?: boolean;
	/** In a desktop window, minimized or not at the start. */
	minimized?: boolean;
	/** The app keeps an answer this long; the tests otherwise not at all. */
	staleTime?: number;
} = {}) {
	const content = (
		<>
			{link ? (
				<Linked first={link} />
			) : (
				<SessionsPage newSession={newSession} initialTarget={initialTarget} />
			)}
			<TakeoverToast />
		</>
	);
	const page =
		minimized === undefined ? (
			content
		) : (
			<InFrame start={minimized}>{content}</InFrame>
		);
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				{access ? <AccessProvider>{page}</AccessProvider> : page}
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/terminal/sessions"] }),
	});
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false, ...(staleTime ? { staleTime } : {}) },
		},
	});
	if (cachedTargets)
		queryClient.setQueryData(["terminal", "targets"], cachedTargets);
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return router;
}

/** Emits a value on the `sessions.watch` subscription, the way the server would. */
function pushSessions(list: unknown[]) {
	const observer = mocks.watch.mock.calls[0]?.[1] as Observer<unknown>;
	act(() => observer.onData(list));
}

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.setItem("neo-device-id", DEVICE.id);
	mockViewport(true);
	mocks.list.mockResolvedValue([HERE, ELSEWHERE, MIRRORED]);
	mocks.watch.mockReturnValue({ unsubscribe: () => {} });
	mocks.targets.mockResolvedValue([HOST]);
	mocks.events.mockImplementation((_: unknown, observer: Observer<unknown>) => {
		pushObserver = observer;
		return { unsubscribe: () => {} };
	});
	mocks.totpStatus.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	mocks.confirm.mockResolvedValue({ csrfToken: "fresh" });
	mocks.kill.mockResolvedValue({});
	mocks.detach.mockResolvedValue({});
	mocks.remove.mockResolvedValue({ ok: true });
	mocks.clearEnded.mockResolvedValue({ removed: 1 });
	mocks.create.mockResolvedValue(session({ id: "newsess123", name: "deploy" }));
	mocks.features.mockResolvedValue(["terminal", "vscode"]);
	mocks.vsStatus.mockResolvedValue(vsStatus());
	mocks.settingsGet.mockResolvedValue({ ...DEFAULT_TERMINAL_SETTINGS });
	mocks.probe.mockResolvedValue({ present: false });
});

/** The list of the open sessions, once it is there. */
const openList = async () =>
	within(await screen.findByRole("region", { name: "Open" }));

/** The second line of a row: the place, what runs there and in which folder. */
const secondLine = (name: string) =>
	rowOf(name).querySelector(".trm-s-l")?.textContent;

/** The one link of a row. */
const linkOf = (name: string) =>
	within(rowOf(name)).getByRole("link").getAttribute("href");

/** The row of a session, found by its name. */
function rowOf(name: string): HTMLElement {
	const row = screen
		.getAllByText(name)
		.map((el) => el.closest("li"))
		.find((li) => li !== null);
	if (!row) throw new Error(`no row for ${name}`);
	return row;
}

/** Opens the "More actions" menu of a row and picks an item. */
async function pickFromRow(name: string, item: string | RegExp) {
	await userEvent.click(
		within(rowOf(name)).getByRole("button", {
			name: `More actions for ${name}`,
		}),
	);
	await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}

describe("sessions list", () => {
	it("lists every open session with its place, what runs there, and how many there are", async () => {
		renderPage();
		const list = await openList();
		expect(list.getAllByRole("listitem")).toHaveLength(3);
		expect(list.getByRole("heading").textContent).toBe("Open");
		expect(list.getByText("3")).toBeTruthy();
		expect(secondLine("build")).toBe("neo-host (host) · vim in ~");
		// no heading per place, no "Online" or "Host" tags, and one place needs no filter
		expect(screen.queryByText("Online")).toBeNull();
		expect(screen.queryByRole("group", { name: "Show one place" })).toBeNull();
	});

	it("says at the right of each row how the session stands, and says Waiting for you of none that only idles", async () => {
		renderPage();
		await openList();
		expect(within(rowOf("build")).getByText("Working")).toBeTruthy();
		expect(within(rowOf("logs")).getByText("Open on your phone")).toBeTruthy();
		expect(within(rowOf("ops")).getByText("Read-only here")).toBeTruthy();
		expect(screen.queryByText("Waiting for you")).toBeNull();
	});

	it("asks about Claude Code only where the place can be reached", async () => {
		mocks.targets.mockResolvedValue([
			HOST,
			{ id: "off-box", label: "off-box", kind: "vm", state: "stopped" },
		]);
		mocks.list.mockResolvedValue([
			HERE,
			session({ id: "offsess001", name: "left there", target: "off-box" }),
		]);
		renderPage();
		await screen.findByText("Machine off");
		await waitFor(() =>
			// only a glance: an away server is not tried again for a list
			expect(mocks.probe).toHaveBeenCalledWith({ id: HERE.id, glance: true }),
		);
		expect(mocks.probe).not.toHaveBeenCalledWith(
			expect.objectContaining({ id: "offsess001" }),
		);
	});

	it("puts a session where Claude Code asks something first, under Waiting for you", async () => {
		mocks.probe.mockImplementation(async ({ id }: { id: string }) =>
			id === ELSEWHERE.id
				? { present: true, state: "waiting" }
				: { present: false },
		);
		renderPage();
		const waiting = within(
			await screen.findByRole("region", { name: "Waiting for you" }),
		);
		expect(waiting.getByText("logs")).toBeTruthy();
		expect(secondLine("logs")).toBe(
			"neo-host (host) · Claude Code asks you something",
		);
		const open = await openList();
		expect(open.getAllByRole("listitem")).toHaveLength(2);
		expect(open.queryByText("logs")).toBeNull();
		const [first] = screen.getAllByRole("listitem");
		expect(first?.textContent).toContain("logs");
	});

	it("re-renders when the watch subscription pushes a new list", async () => {
		renderPage();
		await screen.findByText("build");
		pushSessions([HERE]);
		await waitFor(() => expect(screen.queryByText("logs")).toBeNull());
	});
});

describe("take over and mirror", () => {
	it("opens by the row without taking over, and offers take over and mirror in its menu", async () => {
		const router = renderPage();
		await openList();
		expect(linkOf("logs")).toBe("/terminal/fghij67890");
		await pickFromRow("logs", "Mirror");
		await waitFor(() =>
			expect(router.state.location.search).toEqual({ mode: "mirror" }),
		);
		expect(router.state.location.pathname).toBe("/terminal/fghij67890");
	});

	it("takes over from the menu, also from a mirror, whose row stays a mirror", async () => {
		const router = renderPage();
		await openList();
		expect(linkOf("ops")).toBe("/terminal/klmno13579?mode=mirror");
		await pickFromRow("ops", "Take over");
		await waitFor(() =>
			expect(router.state.location.search).toEqual({ takeover: true }),
		);
		expect(router.state.location.pathname).toBe("/terminal/klmno13579");
	});

	it("opens the history of a session from its menu", async () => {
		const router = renderPage();
		await openList();
		await pickFromRow("build", "History");
		await waitFor(() =>
			expect(router.state.location.search).toEqual({ history: true }),
		);
	});
});

describe("kill", () => {
	it("confirms, then calls kill once", async () => {
		renderPage();
		await screen.findByText("build");
		await pickFromRow("build", "Kill session…");
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText("neo-abcde12345", { exact: false }),
		).toBeTruthy();
		expect(mocks.kill).not.toHaveBeenCalled();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Kill session" }),
		);
		expect(mocks.kill).toHaveBeenCalledTimes(1);
		expect(mocks.kill).toHaveBeenCalledWith({ id: "abcde12345" });
	});

	it("does nothing when the confirmation is cancelled", async () => {
		renderPage();
		await screen.findByText("build");
		await pickFromRow("build", "Kill session…");
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Cancel" }),
		);
		expect(mocks.kill).not.toHaveBeenCalled();
	});
});

describe("the menu of a row", () => {
	const items = () =>
		screen.getAllByRole("menuitem").map((item) => item.textContent);

	it("has on right click and Shift+F10 what its ⋮ has, and the browser keeps its own menu elsewhere", async () => {
		renderPage();
		await screen.findByText("build");
		await userEvent.click(
			screen.getByRole("button", { name: "More actions for build" }),
		);
		await screen.findByRole("menu");
		const kebab = items();
		await userEvent.keyboard("{Escape}");
		expect(fireEvent.contextMenu(rowOf("build"))).toBe(false);
		expect(items()).toEqual(kebab);
		expect(kebab).toEqual([
			"Open",
			"History",
			"Rename…",
			"Detach",
			"Kill session…",
		]);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
		within(rowOf("build")).getByRole("link").focus();
		await userEvent.keyboard("{Shift>}{F10}{/Shift}");
		await userEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
		expect(
			await screen.findByRole("dialog", { name: "Rename session" }),
		).toBeTruthy();
		expect(fireEvent.contextMenu(screen.getByText("How sessions work"))).toBe(
			true,
		);
	});

	it("titles a session nobody named by what runs there, and renames nothing left unchanged", async () => {
		mocks.list.mockResolvedValue([
			session({
				id: "abcde12345",
				name: "Session abcd",
				named: false,
				paneCommand: "npm",
				cwd: "/home/user/site/web",
				repo: "site",
			}),
		]);
		renderPage();
		await openList();
		expect(screen.getByText("npm · site")).toBeTruthy();
		expect(secondLine("npm · site")).toBe(
			"neo-host (host) · npm in ~/site/web",
		);
	});

	it("leaves the stored name alone when the rename dialog is closed unchanged", async () => {
		renderPage();
		await screen.findByText("build");
		await pickFromRow("build", "Rename…");
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Rename",
			}),
		);
		expect(mocks.rename).not.toHaveBeenCalled();
	});
});

describe("in the order of the places", () => {
	const VM = (id: string, state: "available" | "stopped" | "unreachable") => ({
		id,
		label: id,
		kind: "vm" as const,
		state,
	});

	it("lists this host first, then the machines by name, newest session first, with a chip per place", async () => {
		mocks.targets.mockResolvedValue([
			HOST,
			VM("zeta", "stopped"),
			VM("alpha", "available"),
		]);
		mocks.list.mockResolvedValue([
			session({ id: "zzzzzzzzz1", name: "on-zeta", target: "zeta" }),
			session({
				id: "aaaaaaaaa1",
				name: "old",
				target: "alpha",
				lastActivityAt: 10,
			}),
			session({
				id: "aaaaaaaaa2",
				name: "new",
				target: "alpha",
				lastActivityAt: 20,
			}),
			HERE,
		]);
		renderPage();
		const list = await openList();
		const names = () =>
			list
				.getAllByRole("listitem")
				.map((li) => li.querySelector("b")?.textContent);
		expect(names()).toEqual(["build", "new", "old", "on-zeta"]);
		expect(within(rowOf("on-zeta")).getByText("Machine off")).toBeTruthy();
		const chips = within(
			list.getByRole("group", { name: "Show one place" }),
		).getAllByRole("button");
		expect(chips.map((chip) => chip.textContent)).toEqual([
			"All",
			"neo-host (host) 1",
			"alpha 2",
			"zeta 1",
		]);
		await userEvent.click(chips[2] as HTMLElement);
		expect(chips[2]?.getAttribute("aria-pressed")).toBe("true");
		expect(names()).toEqual(["new", "old"]);
		await userEvent.click(chips[0] as HTMLElement);
		expect(names()).toHaveLength(4);
	});

	it("reaches every row by keyboard: the row is one link to the session, its menu beside it", async () => {
		renderPage();
		await openList();
		const link = within(rowOf("build")).getByRole("link");
		expect(link.getAttribute("href")).toBe("/terminal/abcde12345");
		expect(link.querySelector("button, a")).toBeNull();
		link.focus();
		await userEvent.tab();
		expect(document.activeElement?.getAttribute("aria-label")).toBe(
			"More actions for build",
		);
	});

	it("shows the empty state when there is no session at all", async () => {
		mocks.list.mockResolvedValue([]);
		renderPage();
		expect(await screen.findByText("No sessions yet")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Clear/ })).toBeNull();
	});
});

describe("ended sessions", () => {
	const ENDED = session({
		id: "endedsess1",
		name: "old build",
		state: "ended",
		controller: null,
		cwd: "/srv/app",
	});

	it("says ended, and Start again opens a plain shell on the same machine in the folder it was in", async () => {
		mocks.list.mockResolvedValue([
			HERE,
			{ ...ENDED, paneCommand: "make", named: true },
		]);
		mocks.create.mockResolvedValue(session({ id: "againsess1" }));
		renderPage();
		await screen.findByText("old build");
		const row = within(rowOf("old build"));
		expect(row.getByText("Ended")).toBeTruthy();
		expect(row.getByText("Plain shell in /srv/app")).toBeTruthy();
		expect(row.queryByRole("link", { name: "Open" })).toBeNull();
		await userEvent.click(
			row.getByRole("button", { name: "Start again: old build" }),
		);
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith({
				target: "host",
				name: "old build",
				named: true,
				cwd: "/srv/app",
			}),
		);
		// the options with that folder are still a menu away
		await userEvent.click(
			row.getByRole("button", { name: "More actions for old build" }),
		);
		expect(
			screen.getByRole("menuitem", {
				name: "New session with options here…",
			}),
		).toBeTruthy();
	});

	it("removes one ended row", async () => {
		mocks.list.mockResolvedValue([HERE, ENDED]);
		renderPage();
		await screen.findByText("old build");
		await userEvent.click(
			within(rowOf("old build")).getByRole("button", {
				name: "Remove old build",
			}),
		);
		expect(mocks.remove).toHaveBeenCalledWith({ id: "endedsess1" });
	});

	it("clears the ended rows of one machine, and of all machines", async () => {
		mocks.targets.mockResolvedValue([
			HOST,
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
		]);
		mocks.list.mockResolvedValue([
			HERE,
			ENDED,
			session({
				id: "endedsess2",
				name: "vm gone",
				state: "ended",
				controller: null,
				target: "dev-box",
			}),
		]);
		renderPage();
		await screen.findByText("old build");
		await userEvent.click(
			await screen.findByRole("button", {
				name: "Clear the ended sessions of one machine",
			}),
		);
		await userEvent.click(
			screen.getByRole("menuitem", {
				name: "Clear ended (1) on neo-host (host)",
			}),
		);
		expect(mocks.clearEnded).toHaveBeenLastCalledWith({ target: "host" });
		await userEvent.click(
			screen.getByRole("button", { name: "Clear all ended (2)" }),
		);
		expect(mocks.clearEnded).toHaveBeenLastCalledWith({});
	});

	it("offers no clear button when nothing has ended", async () => {
		renderPage();
		await screen.findByText("build");
		expect(screen.queryByRole("button", { name: /Clear/ })).toBeNull();
	});
});

describe("a target that is slow or does not answer", () => {
	const ON_VM = session({
		id: "slowsess01",
		name: "remote work",
		target: "claude-code",
	});
	const VM = {
		id: "claude-code",
		label: "claude-code",
		kind: "vm" as const,
		state: "available" as const,
	};
	const group = () => within(screen.getByRole("region", { name: "Open" }));

	beforeEach(() => mocks.targets.mockResolvedValue([HOST, VM]));

	it.each([
		[
			{ state: "slow", seconds: 12 } as const,
			"Slow to respond",
			"claude-code is responding very slowly (12 s). It may be under heavy load. Your sessions are kept.",
		],
		[
			{ state: "silent", retrySeconds: 30 } as const,
			"Not responding · retrying",
			"claude-code is not responding right now. Your sessions are kept, and neod tries again every 30 seconds.",
		],
	])(
		"%o: tagged on its rows, the sentence once, until it answers again",
		async (answering, label, detail) => {
			mocks.list.mockResolvedValue([
				{ ...ON_VM, answering },
				{ ...ON_VM, id: "slowsess02", name: "second", answering },
			]);
			renderPage();
			await screen.findByText("remote work");
			expect(group().getAllByText(label)).toHaveLength(2);
			expect(group().getAllByText(detail)).toHaveLength(1);
			expect(group().queryByText(/ended/i)).toBeNull();

			pushSessions([ON_VM]);
			await waitFor(() => expect(screen.queryAllByText(label)).toEqual([]));
			expect(screen.queryByText(detail)).toBeNull();
		},
	);

	it("Forget… while a kill that was left still hangs: no toast says later that it was not killed", async () => {
		const running = { ...ON_VM, controller: null };
		mocks.list.mockResolvedValue([running]);
		let fail: (error: Error) => void = () => {};
		mocks.kill.mockReturnValue(
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
		);
		renderPage();
		await screen.findByText("remote work");
		await pickFromRow("remote work", "Kill session…");
		const asked = within(await screen.findByRole("dialog"));
		await userEvent.click(asked.getByRole("button", { name: "Kill session" }));
		await userEvent.click(asked.getByRole("button", { name: "Cancel" }));
		pushSessions([
			{ ...running, answering: { state: "silent", retrySeconds: 30 } },
		]);
		await pickFromRow("remote work", "Forget…");
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Forget session",
			}),
		);
		expect(await screen.findByText(/^Forgot /)).toBeTruthy();
		await act(async () => fail(new Error("still no answer")));
		expect(screen.queryByText(/was not killed/)).toBeNull();
	});

	it.each(["available", "unreachable"] as const)(
		"%s and only not answering: the row is opened as usual, Forget… waits in its menu",
		async (state) => {
			mocks.targets.mockResolvedValue([HOST, { ...VM, state }]);
			mocks.list.mockResolvedValue([
				{
					...ON_VM,
					controller: null,
					answering: { state: "silent", retrySeconds: 30 },
				},
			]);
			renderPage();
			await screen.findByText("remote work");
			expect(linkOf("remote work")).toBe("/terminal/slowsess01");
			await pickFromRow("remote work", "Forget…");
			const dialog = await screen.findByRole("dialog");
			await userEvent.click(
				within(dialog).getByRole("button", { name: "Forget session" }),
			);
			expect(mocks.remove).toHaveBeenCalledWith({
				id: "slowsess01",
				forget: true,
			});
		},
	);

	it("a row of a machine that is only slow has no Forget", async () => {
		mocks.list.mockResolvedValue([
			{ ...ON_VM, answering: { state: "slow", seconds: 9 } },
		]);
		renderPage();
		await screen.findByText("remote work");
		await userEvent.click(
			screen.getByRole("button", { name: "More actions for remote work" }),
		);
		await screen.findByRole("menuitem", { name: "Kill session…" });
		expect(screen.queryByRole("menuitem", { name: "Forget…" })).toBeNull();
	});

	it("is called by the group's name on this host too", async () => {
		mocks.list.mockResolvedValue([
			{ ...HERE, answering: { state: "silent", retrySeconds: 30 } },
		]);
		renderPage();
		expect(
			await screen.findByText(
				/^neo-host \(host\) is not responding right now\./,
			),
		).toBeTruthy();
	});

	it("of an unreachable machine is not also called off", async () => {
		mocks.targets.mockResolvedValue([HOST, { ...VM, state: "unreachable" }]);
		mocks.list.mockResolvedValue([
			{ ...ON_VM, answering: { state: "silent", retrySeconds: 120 } },
		]);
		renderPage();
		await screen.findByText("remote work");
		expect(screen.queryByText("Machine off")).toBeNull();
		expect(screen.queryByText("Unreachable")).toBeNull();
		expect(group().getByText(/tries again after 2 minutes\.$/)).toBeTruthy();
	});
});

describe("sessions on a machine that cannot be reached", () => {
	const DOWN = session({
		id: "downsess01",
		name: "remote work",
		target: "dev-box",
	});

	it.each(["unreachable", "stopped"] as const)(
		"%s: no kill from a stopped one, forget after a confirmation that says the session may still exist",
		async (state) => {
			mocks.targets.mockResolvedValue([
				HOST,
				{ id: "dev-box", label: "dev-box", kind: "vm", state },
			]);
			mocks.list.mockResolvedValue([HERE, DOWN]);
			renderPage();
			await screen.findByText("remote work");
			const row = within(rowOf("remote work"));
			expect(
				row.getByText(state === "stopped" ? "Machine off" : "Not reachable"),
			).toBeTruthy();
			expect(row.queryByText("Open")).toBeNull();
			await pickFromRow("remote work", "Forget…");
			const dialog = await screen.findByRole("dialog");
			expect(
				within(dialog).getByText(/may still be running there/),
			).toBeTruthy();
			expect(
				within(dialog).getByText(/reappears in this list as “Session down”/),
			).toBeTruthy();
			expect(mocks.remove).not.toHaveBeenCalled();
			await userEvent.click(
				within(dialog).getByRole("button", { name: "Forget session" }),
			);
			expect(mocks.remove).toHaveBeenCalledWith({
				id: "downsess01",
				forget: true,
			});
		},
	);

	it("a machine that does not answer can still be asked to kill, a stopped one is not", async () => {
		for (const state of ["unreachable", "stopped"] as const) {
			mocks.targets.mockResolvedValue([
				HOST,
				{ id: "dev-box", label: "dev-box", kind: "vm", state },
			]);
			mocks.list.mockResolvedValue([HERE, DOWN]);
			renderPage();
			await screen.findByText("remote work");
			await userEvent.click(
				within(rowOf("remote work")).getByRole("button", {
					name: "More actions for remote work",
				}),
			);
			const kill = screen.queryByRole("menuitem", {
				name: "Try to kill session…",
			});
			expect(kill !== null).toBe(state === "unreachable");
			await userEvent.keyboard("{Escape}");
			cleanup();
		}
	});

	it("a machine neod no longer lists says so on its row, which can be forgotten", async () => {
		mocks.list.mockResolvedValue([HERE, DOWN]);
		renderPage();
		await screen.findByText("remote work");
		const row = within(rowOf("remote work"));
		expect(row.getByText("Not available")).toBeTruthy();
		expect(row.getByText(/neod no longer lists this machine/)).toBeTruthy();
		await userEvent.click(
			row.getByRole("button", { name: "More actions for remote work" }),
		);
		expect(
			await screen.findByRole("menuitem", { name: "Forget…" }),
		).toBeTruthy();
	});

	it("shows an error and leaves the row when the server refuses", async () => {
		mocks.targets.mockResolvedValue([
			HOST,
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "unreachable" },
		]);
		mocks.list.mockResolvedValue([HERE, DOWN]);
		mocks.remove.mockRejectedValue(
			new Error("the session is still running; kill it first"),
		);
		renderPage();
		await screen.findByText("remote work");
		await pickFromRow("remote work", "Forget…");
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Forget session",
			}),
		);
		expect(await screen.findByText(/kill it first/)).toBeTruthy();
		expect(rowOf("remote work")).toBeTruthy();
	});
});

describe("push toast", () => {
	it("asks to continue a session pushed to this device, and opens it", async () => {
		const router = renderPage();
		await waitFor(() => expect(pushObserver).toBeDefined());
		const push = {
			type: "push",
			sessionId: "abcde12345",
			title: "build",
			from: PHONE,
			toDeviceId: PHONE.id,
		};
		act(() =>
			pushObserver?.onData({
				...push,
				toDeviceId: "00000000-0000-4000-8000-000000000000",
			}),
		);
		expect(screen.queryByText("Continue “build”?")).toBeNull();
		act(() => pushObserver?.onData({ ...push, toDeviceId: DEVICE.id }));
		expect(await screen.findByText("Continue “build”?")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Open" }));
		expect(router.state.location.pathname).toBe("/terminal/abcde12345");
	});
});

describe("new session dialog", () => {
	it("opens on /terminal/new with the targets from the server", async () => {
		renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		expect(await within(dialog).findByText("neo-host (host)")).toBeTruthy();
	});

	it("in the classic layout the form stays a full-screen dialog on a phone-sized screen (the bottom sheet is the native phone app's)", async () => {
		renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		expect(dialog.getAttribute("data-phone")).toBe("full");
	});

	const VM = { id: "dev-box", label: "dev-box", kind: "vm" as const };

	it("starts on the machine named by ?target= and creates the session there", async () => {
		mocks.targets.mockResolvedValue([HOST, { ...VM, state: "available" }]);
		renderPage({ newSession: true, initialTarget: "dev-box" });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await within(dialog).findByText("dev-box");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Create session" }),
		);
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith(
				expect.objectContaining({ target: "dev-box" }),
			),
		);
	});

	it("follows a second link while the options are open, and only a new address does", async () => {
		mocks.targets.mockResolvedValue([HOST, VM]);
		renderPage({ link: { target: "host", command: "uptime" } });
		const panel = () =>
			screen.getByRole("dialog", { name: "New terminal session" });
		const place = () =>
			within(panel()).getByRole("button", { name: /^Where:/ }).textContent;
		const command = () =>
			(within(panel()).getByLabelText(/^Start command/) as HTMLInputElement)
				.value;
		await waitFor(() => expect(place()).toContain("neo-host"));
		await userEvent.type(
			within(panel()).getByLabelText(/^Session name/),
			"typed",
		);
		// drawn again with the same address: what was typed stays
		follow({ target: "host", command: "uptime" });
		pushSessions([HERE]);
		expect(
			(within(panel()).getByLabelText(/^Session name/) as HTMLInputElement)
				.value,
		).toBe("typed");

		// "Terminal" of another machine, clicked while this is open
		follow({ target: "dev-box", command: "top" });
		await waitFor(() => expect(place()).toContain("dev-box"));
		expect(command()).toBe("top");
		await userEvent.click(
			within(panel()).getByRole("button", { name: "Create session" }),
		);
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
			target: "dev-box",
			command: "top",
		});
	});

	it("empties the field for a second link whose place is not there", async () => {
		renderPage({ link: { target: "host" } });
		const panel = () =>
			screen.getByRole("dialog", { name: "New terminal session" });
		await waitFor(() =>
			expect(
				within(panel()).getByRole("button", { name: /^Where: neo-host/ }),
			).toBeTruthy(),
		);
		follow({ target: "gone-box" });
		await screen.findByText("That place is not available. Pick another one.");
		expect(
			within(panel()).getByRole("button", { name: /^Where: Choose a place/ }),
		).toBeTruthy();
	});

	it("changes nothing for the plain address beside an open panel, and starts fresh after a close", async () => {
		mocks.targets.mockResolvedValue([HOST, VM]);
		renderPage({ link: { target: "dev-box", command: "rm old.log" } });
		const panel = () =>
			screen.getByRole("dialog", { name: "New terminal session" });
		const place = () =>
			within(panel()).getByRole("button", { name: /^Where:/ }).textContent;
		const field = (label: RegExp) =>
			(within(panel()).getByLabelText(label) as HTMLInputElement).value;
		await waitFor(() => expect(place()).toContain("dev-box"));
		await userEvent.type(
			within(panel()).getByLabelText(/^Session name/),
			"typed",
		);

		// the tile or the picker's "New session with options…", pressed while this is open
		follow({});
		pushSessions([HERE]);
		expect(place()).toContain("dev-box");
		expect(field(/^Session name/)).toBe("typed");
		expect(field(/^Start command/)).toBe("rm old.log");

		follow({ closed: true });
		follow({});
		await waitFor(() => expect(place()).toContain("neo-host"));
		expect(field(/^Session name/)).toBe("");
		expect(field(/^Start command/)).toBe("");
	});

	it("does not preselect or allow a stopped machine, and says why", async () => {
		mocks.targets.mockResolvedValue([HOST, { ...VM, state: "stopped" }]);
		renderPage({ newSession: true, initialTarget: "dev-box" });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		// the link's place cannot be used: no other one is taken in its stead
		await within(dialog).findByText(
			"That place is not available. Pick another one.",
		);
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Create session",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await userEvent.click(
			within(dialog).getByRole("button", { name: /^Where: Choose a place/ }),
		);
		// a stopped machine leads to its page instead of being chosen
		const machine = screen.getByRole("option", { name: /^dev-box/ });
		expect(machine.textContent).toContain(
			"Stopped. Start it to open a terminal.",
		);
		expect(machine.textContent).toContain("Open the machine");
	});

	it("tells that an unreachable machine keeps its sessions", async () => {
		mocks.targets.mockResolvedValue([HOST, { ...VM, state: "unreachable" }]);
		renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await userEvent.click(
			await within(dialog).findByRole("button", { name: /^Where:/ }),
		);
		expect(await screen.findByText(/Not reachable over ssh/)).toBeTruthy();
	});

	it("rejects a name with control characters without calling the server", async () => {
		renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await within(dialog).findByText("neo-host (host)");
		await userEvent.type(
			within(dialog).getByLabelText(/^Session name/),
			"bad\u0007name",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Create session" }),
		);
		expect(within(dialog).getByText(/control characters/)).toBeTruthy();
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("rejects a name longer than 60 characters and a relative start directory", async () => {
		renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await within(dialog).findByText("neo-host (host)");
		await userEvent.type(
			within(dialog).getByLabelText(/^Session name/),
			"x".repeat(61),
		);
		await userEvent.type(
			within(dialog).getByLabelText(/^Start directory/),
			"relative/dir",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Create session" }),
		);
		expect(within(dialog).getByText("Use at most 60 characters.")).toBeTruthy();
		expect(
			within(dialog).getByText("Use an absolute path, such as /srv/app."),
		).toBeTruthy();
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("creates the session on the chosen target and opens it", async () => {
		const router = renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await within(dialog).findByText("neo-host (host)");
		await userEvent.type(
			within(dialog).getByLabelText(/^Session name/),
			"deploy",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Create session" }),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/newsess123"),
		);
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
			target: "host",
			name: "deploy",
		});
	});

	async function submitNewSession() {
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await within(dialog).findByText("neo-host (host)");
		await userEvent.type(
			within(dialog).getByLabelText(/^Session name/),
			"deploy",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Create session" }),
		);
	}

	it("keeps the dialog and shows the server's sentence when the policy refuses the new session", async () => {
		const sentence = refusalMessage("hostTerminal", "tailscale", "view");
		mocks.create.mockRejectedValue(trpcError(sentence, "FORBIDDEN"));
		renderPage({ newSession: true });
		await submitNewSession();
		expect((await screen.findAllByText(sentence)).length).toBeGreaterThan(0);
		expect(mocks.create).toHaveBeenCalledOnce();
		// Nothing asks for a code or a confirmation: the new session is not a critical call.
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(screen.queryByLabelText("6-digit code")).toBeNull();
	});

	it("explains a refused transport", async () => {
		mocks.create.mockRejectedValue(transportRefusedError());
		renderPage({ newSession: true });
		await submitNewSession();
		expect(await screen.findByText(/Open neod over one of those/)).toBeTruthy();
		expect(mocks.confirm).not.toHaveBeenCalled();
	});
});

/** The welcome screen as an app of the native shell hosts it: a window (title bar, tabs) or the phone (navigation bar). */
function renderHosted({
	kind = "window",
	shellOpen = null,
	guards,
	newSession = false,
}: {
	/** With the options open (`/terminal/new`): on the phone the new-session sheet. */
	newSession?: boolean;
	kind?: "window" | "phone";
	shellOpen?: ((routeId: string, path?: string) => void) | null;
	/** Given: the page is in a desktop window that keeps the close guards it registers. */
	guards?: Array<() => Promise<boolean>>;
} = {}) {
	const win: WindowApi | undefined = guards && {
		id: "w1",
		key: "terminal",
		focused: true,
		close: vi.fn(),
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		registerCloseGuard: (guard) => {
			guards.push(guard);
			return () => {
				guards.splice(guards.indexOf(guard), 1);
			};
		},
		toggleFullscreen: vi.fn(),
	};
	const page = <SessionsPage newSession={newSession} />;
	const host: AppHost = {
		kind,
		app: "terminal",
		wide: kind === "window",
		visible: true,
		setImmersive: () => {},
		setBadge: () => {},
		back: () => {},
	};
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<AppHostContext.Provider value={host}>
					<OpenServiceProvider value={shellOpen}>
						<ScreenChromeProvider>
							<div data-testid="title-bar">
								<ScreenTitleBar titleId="win-title" fallback="Terminal" />
							</div>
							{win ? (
								<WindowContext.Provider value={{ window: win, visible: true }}>
									{page}
								</WindowContext.Provider>
							) : (
								page
							)}
						</ScreenChromeProvider>
					</OpenServiceProvider>
				</AppHostContext.Provider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/terminal/sessions"] }),
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return router;
}

const titleBar = () => within(screen.getByTestId("title-bar"));
const vsCodeTile = () => screen.getByRole("button", { name: /VS Code/ });

describe("the look for Claude Code on the start screen", () => {
	const VM = {
		id: "dev-box",
		label: "dev-box",
		kind: "vm" as const,
		state: "available",
	};
	const THERE = session({
		id: "vmsess0001",
		name: "there",
		target: "dev-box",
	});
	const asked = () => mocks.probe.mock.calls.map((call) => call[0].id);
	const levels = (hostTerminal: string, shells: string) =>
		mocks.accessMine.mockResolvedValue({
			network: "lan",
			ip: "192.168.1.5",
			levels: { hostTerminal, shells },
			totpEnrolled: false,
		});

	beforeEach(() => {
		mocks.targets.mockResolvedValue([HOST, VM]);
		mocks.list.mockResolvedValue([HERE, THERE]);
	});
	afterEach(() => {
		focusManager.setFocused(undefined);
		vi.useRealTimers();
	});

	it.each([
		["may only look", "view"],
		["are hidden", "hidden"],
	])("asks nothing where shells %s on this network", async (_, level) => {
		levels(level, level);
		renderPage({ access: true });
		await screen.findByText("there");
		await act(() => new Promise((done) => setTimeout(done, 50)));
		expect(mocks.probe).not.toHaveBeenCalled();
	});

	it("asks nothing over a connection a shell is refused on", async () => {
		// plain HTTP: the network's levels say full, the transport rule says no
		mocks.accessMine.mockResolvedValue({
			network: "lan",
			ip: "192.168.1.5",
			levels: { hostTerminal: "full", shells: "full" },
			shellTransport: false,
			totpEnrolled: false,
		});
		renderPage({ access: true });
		await screen.findByText("there");
		await act(() => new Promise((done) => setTimeout(done, 50)));
		expect(mocks.probe).not.toHaveBeenCalled();
	});

	it("asks only about the places this network may use a shell on", async () => {
		levels("view", "full");
		renderPage({ access: true });
		await waitFor(() => expect(asked()).toContain(THERE.id));
		expect(asked()).not.toContain(HERE.id);
	});

	it("rests while the Terminal window is minimized, and looks once when it is back", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderPage({ minimized: true, staleTime: 30_000 });
		await screen.findByText("there");
		await act(() => vi.advanceTimersByTimeAsync(40_000));
		expect(mocks.probe).not.toHaveBeenCalled();

		setMinimized(false);
		await waitFor(() => expect(asked()).toEqual([HERE.id, THERE.id]));

		setMinimized(true);
		await act(() => vi.advanceTimersByTimeAsync(20_000));
		expect(asked()).toHaveLength(2);
		// back before the answer is old: still one look at once
		setMinimized(false);
		await waitFor(() => expect(asked()).toHaveLength(4));
	});

	it("rests while the browser tab is hidden, and looks once when it is back", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderPage({ staleTime: 30_000 });
		await waitFor(() => expect(asked()).toHaveLength(2));

		act(() => focusManager.setFocused(false));
		await act(() => vi.advanceTimersByTimeAsync(20_000));
		expect(asked()).toHaveLength(2);
		act(() => focusManager.setFocused(true));
		await waitFor(() => expect(asked()).toHaveLength(4));
	});
});

describe("the welcome screen in the native Terminal app", () => {
	// The start screen holds the window's tabs too: closing the window from there asks about them.
	it("closing the window from the start screen asks about its running sessions", async () => {
		localStorage.setItem(
			"neo-terminal-tabs",
			JSON.stringify([HERE.id, ELSEWHERE.id]),
		);
		const guards: Array<() => Promise<boolean>> = [];
		renderHosted({ guards });
		await waitFor(() => expect(guards).toHaveLength(1));
		const closing = guards[0]?.();
		const dialog = await screen.findByRole("dialog", {
			name: "Close this window?",
		});
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Close window" }),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(mocks.detach).not.toHaveBeenCalled();
	});

	beforeEach(() => {
		mocks.services.mockResolvedValue([
			{
				routeId: ROUTE,
				auth: "neo",
				origin: "https://code-neo.test",
				owner: { kind: "vscode", name: "VS Code (This host)" },
			},
		]);
	});

	it("starts with a row of tiles: New session, Files and VS Code", async () => {
		renderHosted();
		const region = await screen.findByRole("region", { name: "Start" });
		expect(
			within(region)
				.getByRole("link", { name: /New session/ })
				.getAttribute("href"),
		).toBe("/terminal/new");
		expect(
			within(region).getByRole("link", { name: /Files/ }).getAttribute("href"),
		).toBe("/files");
		expect(
			await within(region).findByRole("button", { name: /VS Code/ }),
		).toBeTruthy();
		// The open sessions are on the same screen.
		expect(await screen.findByRole("region", { name: "Open" })).toBeTruthy();
	});

	it("has no page header of its own to repeat the title bar: no breadcrumbs, no New session button beside the title", async () => {
		renderHosted();
		await screen.findByRole("region", { name: "Start" });
		expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
		expect(screen.getAllByRole("link", { name: /New session/ })).toHaveLength(
			1,
		);
	});

	it("VS Code starts or opens the editor in neod through the opener of the session's VS Code menu, in its own window", async () => {
		const user = userEvent.setup();
		const shellOpen = vi.fn();
		mocks.vsStart.mockResolvedValue(
			vsStatus({
				instance: instance({
					state: "running",
					routeId: ROUTE,
					label: "code-neo",
				}),
			}),
		);
		mocks.vsOpen.mockResolvedValue({
			routeId: ROUTE,
			path: "/?folder=%2Fhome%2Fuser%2Fsrc",
		});
		const router = renderHosted({ shellOpen });
		await screen.findByRole("button", { name: /VS Code/ });
		// The tile is replaced once the list says which session can host it, then enabled once the machine is looked up.
		await waitFor(() =>
			expect(vsCodeTile().getAttribute("aria-disabled")).toBe("false"),
		);
		await user.click(vsCodeTile());
		await waitFor(() =>
			expect(shellOpen).toHaveBeenCalledWith(
				ROUTE,
				"/?folder=%2Fhome%2Fuser%2Fsrc",
			),
		);
		// The session it works on is one this device controls; the same toasts as the toolbar menu.
		expect(mocks.vsStart).toHaveBeenCalledWith({
			sessionId: HERE.id,
			device: DEVICE.id,
		});
		expect(await screen.findByText("VS Code opened")).toBeTruthy();
		// A web app window of its own: nothing opened as a Terminal tab or screen.
		expect(router.state.location.pathname).toBe("/terminal/sessions");
		expect(
			JSON.parse(localStorage.getItem("neo-terminal-tabs") ?? "[]"),
		).toEqual([]);
	});

	it("VS Code is disabled with the way to switch it on while the feature is off", async () => {
		mocks.features.mockResolvedValue(["terminal"]);
		renderHosted();
		await screen.findByRole("button", { name: /VS Code/ });
		await waitFor(() =>
			expect(vsCodeTile().getAttribute("aria-disabled")).toBe("true"),
		);
		expect(vsCodeTile().textContent).toContain("NEO_FEATURES");
		expect(mocks.vsStatus).not.toHaveBeenCalled();
	});

	it("VS Code says why when no session of this device can host it", async () => {
		mocks.list.mockResolvedValue([ELSEWHERE, MIRRORED]);
		renderHosted();
		await screen.findByRole("button", { name: /VS Code/ });
		await waitFor(() =>
			expect(vsCodeTile().textContent).toContain(
				"The session is not connected to this device yet.",
			),
		);
		expect(vsCodeTile().getAttribute("aria-disabled")).toBe("true");
		expect(mocks.vsStart).not.toHaveBeenCalled();
	});

	it("shows the open sessions as tabs in the window's title bar, and takes one away after the question", async () => {
		const user = userEvent.setup();
		localStorage.setItem(
			"neo-terminal-tabs",
			JSON.stringify([HERE.id, ELSEWHERE.id]),
		);
		renderHosted();
		await waitFor(() =>
			expect(
				titleBar()
					.getAllByRole("tab")
					.map((t) => t.textContent),
			).toEqual(["build", "logs"]),
		);
		// No tab is the open one on this screen.
		expect(
			titleBar()
				.getAllByRole("tab")
				.map((t) => t.getAttribute("aria-selected")),
		).toEqual(["false", "false"]);
		await user.click(titleBar().getByRole("button", { name: "Close logs" }));
		await user.click(
			await screen.findByRole("button", {
				name: "Leave running in the background",
			}),
		);
		await waitFor(() =>
			expect(
				titleBar()
					.getAllByRole("tab")
					.map((t) => t.textContent),
			).toEqual(["build"]),
		);
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	// The strip in the title bar stays usable while the question is open, and other devices do not wait for it.
	it("the question about a tab goes by what is true now: taken over, no kill; dragged away, no question", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([HERE.id]));
		renderHosted();
		await screen.findByTestId("title-bar");
		await user.click(
			await titleBar().findByRole("button", { name: "Close build" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		const kill = () =>
			within(dialog).queryByRole("button", {
				name: "Kill session and close",
			});
		expect(kill()).toBeTruthy();
		pushSessions([{ ...HERE, controller: ELSEWHERE.controller }]);
		await waitFor(() => expect(kill()).toBeNull());
		// Let go again: no kill button appears under the open question.
		pushSessions([{ ...HERE, controller: null }]);
		await act(() => new Promise((done) => setTimeout(done, 20)));
		expect(kill()).toBeNull();
		act(() => {
			updateTerminalWindows((lists) => moveTab(lists, HERE.id, "w9"));
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("opens a session when its tab is chosen", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([HERE.id]));
		const router = renderHosted();
		await screen.findByTestId("title-bar");
		await user.click(await titleBar().findByRole("tab", { name: /build/ }));
		expect(router.state.location.pathname).toBe(`/terminal/${HERE.id}`);
	});

	it("moves Clear all ended and Detach all to the title bar's actions", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([
			HERE,
			session({
				id: "zzzzzzzzzz",
				name: "old",
				state: "ended",
				controller: null,
			}),
		]);
		renderHosted();
		await screen.findByTestId("title-bar");
		const clear = await titleBar().findByRole("button", {
			name: "Clear all ended (1)",
		});
		await user.click(clear);
		expect(mocks.clearEnded).toHaveBeenCalledWith({});
		await user.click(titleBar().getByRole("button", { name: "Detach all" }));
		expect(mocks.detach).toHaveBeenCalledWith({
			id: HERE.id,
			deviceId: DEVICE.id,
		});
	});

	it("on the phone the screen declares New session and the same actions for the navigation bar; the title bar tabs are desktop only", async () => {
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([HERE.id]));
		renderHosted({ kind: "phone" });
		await screen.findByRole("region", { name: "Start" });
		expect(titleBar().queryAllByRole("tab")).toHaveLength(0);
		expect(
			titleBar()
				.getByRole("link", { name: "New session" })
				.getAttribute("href"),
		).toBe("/terminal/new");
	});
});

describe("sessions on saved servers", () => {
	const silent = { state: "silent", retrySeconds: 30 } as const;
	const remote = (over: Parameters<typeof session>[0] = {}) =>
		session({
			id: "srvsession",
			name: "remote",
			target: "srv-00000001",
			answering: silent,
			// nobody is attached, so the row offers Attach
			controller: null,
			...over,
		});

	beforeEach(() => {
		mocks.features.mockResolvedValue(["terminal", "terminal.servers"]);
		mocks.servers.mockResolvedValue([
			server({
				last: {
					at: Date.now(),
					ok: false,
					text: "web-02 (192.168.1.50:22) cannot be reached: connection refused.",
				},
			}),
		]);
		mocks.targets.mockResolvedValue([
			HOST,
			{
				id: "srv-00000001",
				label: "web-02",
				kind: "server",
				state: "unreachable",
				colour: "blue",
			},
		]);
		mocks.list.mockResolvedValue([
			HERE,
			session({
				id: "srvsession",
				name: "remote",
				target: "srv-00000001",
				kept: true,
			}),
		]);
	});

	it("says on the row that the server is not reached, and keeps the session's actions", async () => {
		renderPage();
		await openList();
		await waitFor(() =>
			expect(rowOf("remote").querySelector(".trm-s-note")?.textContent).toMatch(
				/cannot be reached: connection refused/,
			),
		);
		expect(within(rowOf("remote")).getByText("in neod")).toBeTruthy();
		expect(within(rowOf("remote")).queryByText("Machine off")).toBeNull();
		// neod holds the shell, so it can be opened or killed; neod refuses to forget a shell it holds, so that is not offered
		await userEvent.click(
			within(rowOf("remote")).getByRole("button", {
				name: "More actions for remote",
			}),
		);
		await screen.findByRole("menuitem", { name: "Kill session…" });
		expect(screen.queryByRole("menuitem", { name: "Forget…" })).toBeNull();
	});

	it("lets a tmux session of a server that is not reached be dropped from the list", async () => {
		mocks.list.mockResolvedValue([HERE, remote({ answering: undefined })]);
		renderPage();
		await openList();
		await pickFromRow("remote", "Forget…");
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	const NO_TMUX =
		"tmux was not found on web-02. The sessions that were in it are kept, but cannot be opened until tmux is there again and the server has been tested.";
	const withoutTmux = () =>
		server({
			tmux: false,
			last: {
				at: Date.now(),
				ok: false,
				text: "tmux is not installed on the server; its sessions are kept in neod instead",
			},
		});

	// the driver opens no such session until the server has been tested again; a kill is tried, tmux may be back
	it.each([
		["asked about, without an answer", silent],
		["not asked about yet", undefined],
	])(
		"offers no Attach to a session that was in a tmux that is gone, %s",
		async (_how, answering) => {
			mocks.servers.mockResolvedValue([withoutTmux()]);
			mocks.list.mockResolvedValue([remote({ answering })]);
			renderPage();
			const group = await openList();
			expect(await group.findByText(NO_TMUX)).toBeTruthy();
			await userEvent.click(
				group.getByRole("button", { name: "More actions for remote" }),
			);
			await screen.findByRole("menuitem", { name: "Kill session…" });
			expect(screen.getByRole("menuitem", { name: "Forget…" })).toBeTruthy();
		},
	);

	// the server lost tmux, and one failed start made it "unreachable": the shell neod keeps there works all the same
	it("keeps the usual actions of a kept shell beside a tmux session that cannot be asked about", async () => {
		mocks.servers.mockResolvedValue([withoutTmux()]);
		mocks.list.mockResolvedValue([
			remote({ id: "oldsess001", name: "old work" }),
			remote({
				id: "plainsess1",
				name: "plain shell",
				kept: true,
				answering: undefined,
			}),
		]);
		renderPage();
		await openList();
		const row = within(rowOf("plain shell"));
		expect(linkOf("plain shell")).toBe("/terminal/plainsess1");
		expect(row.queryByText("Machine off")).toBeNull();
		await userEvent.click(
			row.getByRole("button", { name: "More actions for plain shell" }),
		);
		await screen.findByRole("menuitem", { name: "Kill session…" });
		expect(screen.queryByRole("menuitem", { name: "Forget…" })).toBeNull();
		await userEvent.keyboard("{Escape}");
		await pickFromRow("old work", "Forget…");
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	// another device still has its connection from before; a new one would not get through
	it.each([
		[
			"a refused password",
			() => server({ refused: { at: 1, reason: "password", by: "dest" } }),
			false,
		],
		["a tmux that is gone", withoutTmux, false],
		["nothing wrong", () => server(), true],
	])(
		"offers to take over a session on a server with %s only where a tab can attach",
		async (_what, view, offered) => {
			mocks.servers.mockResolvedValue([view()]);
			mocks.list.mockResolvedValue([
				remote({
					answering: undefined,
					controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
				}),
			]);
			renderPage();
			await openList();
			// the saved servers are read after the list
			await waitFor(() => expect(mocks.servers).toHaveBeenCalled());
			await act(async () => {});
			await userEvent.click(
				screen.getByRole("button", { name: "More actions for remote" }),
			);
			await screen.findByRole("menuitem", { name: "Rename…" });
			expect(
				screen.queryByRole("menuitem", { name: "Take over" }) !== null,
			).toBe(offered);
		},
	);

	const CANNOT_ASK =
		"neod cannot ask web-02 about this session now. It may still be running there. Forget only removes it from this list; nothing on the server is stopped.";

	// a saved server is asked only while a session on it runs in the list
	it.each([
		[
			"the last one there that runs",
			[session({ id: "goneasess1", target: "srv-00000001", state: "ended" })],
			"It does not come back by itself: neod asks a saved server only while a session on it runs in this list.",
			"neod asks web-02 only while a session there runs in this list, so it does not come back by itself",
		],
		[
			"not the only one there",
			[remote({ id: "othersess1", name: "other", answering: undefined })],
			"If neod finds it still running there, it reappears in this list as “Session srvs”, without the name it has now.",
			"If neod finds it still running on web-02, it reappears as “Session srvs”",
		],
	])(
		"says what Forget leads to for a saved server's session that is %s",
		async (_which, others, comesBack, after) => {
			mocks.list.mockResolvedValue([HERE, remote(), ...others]);
			renderPage();
			await openList();
			await pickFromRow("remote", "Forget…");
			const dialog = await screen.findByRole("dialog");
			expect(
				within(dialog).getByText(`${CANNOT_ASK} ${comesBack}`),
			).toBeTruthy();
			await userEvent.click(
				within(dialog).getByRole("button", { name: "Forget session" }),
			);
			expect(await screen.findByText(after)).toBeTruthy();
		},
	);

	// the calls behind them are refused from this network: a way there would end at a refusal
	it.each([
		["full", true],
		["hidden", false],
	])(
		"while shells are %s, the Servers page and adding a server are offered: %s",
		async (shells, offered) => {
			mocks.accessMine.mockResolvedValue({
				network: "tailscale",
				ip: "100.101.102.103",
				levels: Object.fromEntries(
					APP_IDS.map((app) => [app, app === "shells" ? shells : "full"]),
				),
				totpEnrolled: true,
			});
			renderPage({ access: true });
			await openList();
			await waitFor(() =>
				expect(
					screen.queryAllByRole("button", { name: "Servers" }).length > 0,
				).toBe(offered),
			);
			cleanup();
			renderPage({ access: true, newSession: true });
			await userEvent.click(
				await screen.findByRole("button", { name: /^Where: neo-host/ }),
			);
			await waitFor(() =>
				expect(screen.queryByText("Add a server…") !== null).toBe(offered),
			);
		},
	);

	// what neod knows of the server comes first, then how it answers, then online or off
	it("tags a server that does not answer, with Forget… once, in the menu", async () => {
		mocks.list.mockResolvedValue([HERE, remote()]);
		renderPage();
		const group = await openList();
		expect(await group.findByText("Not responding · retrying")).toBeTruthy();
		const row = within(rowOf("remote"));
		expect(linkOf("remote")).toBe("/terminal/srvsession");
		await userEvent.click(
			row.getByRole("button", { name: "More actions for remote" }),
		);
		expect(
			await screen.findAllByRole("menuitem", { name: "Forget…" }),
		).toHaveLength(1);
	});

	// a tab of such a server opens no connection (`gate.ts`), whoever keeps the shell
	it.each([
		["a tmux session", {}],
		["a shell that neod keeps", { kept: true }],
	])(
		"says a refused password instead of the tag and offers no take over or history to %s",
		async (_what, over) => {
			mocks.servers.mockResolvedValue([
				server({
					refused: { at: Date.now(), reason: "password", by: "dest" },
				}),
			]);
			mocks.list.mockResolvedValue([HERE, remote(over)]);
			renderPage();
			const group = await openList();
			expect(
				await group.findByText("Saved password refused: not signed in"),
			).toBeTruthy();
			expect(group.queryByText("Not responding · retrying")).toBeNull();
			const row = within(rowOf("remote"));
			await userEvent.click(
				row.getByRole("button", { name: "More actions for remote" }),
			);
			await screen.findByRole("menuitem", { name: "Rename…" });
			// a shell that neod holds is killed, never forgotten; one in tmux cannot be reached without a sign-in
			expect(
				screen.queryByRole("menuitem", { name: "Kill session…" }) !== null,
			).toBe("kept" in over);
			expect(screen.queryByRole("menuitem", { name: "Forget…" }) !== null).toBe(
				!("kept" in over),
			);
		},
	);

	// a shell that neod keeps is not in tmux, and is not called that
	it("does not call a shell that neod keeps a tmux session", async () => {
		renderPage();
		await openList();
		expect(
			screen.getByText("Close the window and your sessions keep going."),
		).toBeTruthy();
		await pickFromRow("remote", /^Kill/);
		expect(
			screen.getByText(
				"This ends the shell neod keeps for this session and everything running in it. Detaching keeps it running; killing cannot be undone.",
			),
		).toBeTruthy();
	});

	it("has a way to the Servers page", async () => {
		const router = renderPage();
		await userEvent.click(
			(await screen.findAllByRole("button", { name: "Servers" }))[0] as Element,
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/servers"),
		);
	});
});

describe("machines of the other box", () => {
	const UUID = "11111111-2222-4333-8444-555555555555";
	const machine = (name: string, over: Record<string, unknown> = {}) => ({
		id: UUID,
		name,
		state: "running",
		box: "local",
		offline: false,
		...over,
	});

	it("a box that is away is named, and its sessions stay", async () => {
		mocks.targets.mockResolvedValue([
			HOST,
			{
				id: "dev-box",
				label: "dev-box",
				kind: "vm",
				state: "unreachable",
				away: "box-2",
			},
		]);
		mocks.list.mockResolvedValue([
			HERE,
			session({
				id: "downsess01",
				name: "remote work",
				target: "dev-box",
				answering: { state: "silent", retrySeconds: 30 },
			}),
		]);
		renderPage();
		await screen.findByText("remote work");
		const row = within(rowOf("remote work"));
		// what is known for certain comes before "not responding"
		expect(row.queryByText(/not responding/i)).toBeNull();
		expect(
			row.getByText(
				/^box-2 is away, .*sessions and its terminal access are kept.*Forget removes the sessions/,
			),
		).toBeTruthy();
		expect(row.queryByText("Machine off")).toBeNull();
		expect(row.getByText("Box away")).toBeTruthy();
		// nothing to try without an address: Forget… is in the menu, and the sentence says what it does
		await userEvent.click(
			row.getByRole("button", { name: "More actions for remote work" }),
		);
		expect(
			await screen.findByRole("menuitem", { name: "Forget…" }),
		).toBeTruthy();
	});

	it.each([
		["does not answer", { state: "silent", retrySeconds: 30 } as const],
		["answers", undefined],
	])(
		"a machine of a box that is away but has an address, and %s, is still tried",
		async (_how, answering) => {
			mocks.targets.mockResolvedValue([
				HOST,
				{
					id: "dev-box",
					label: "dev-box",
					kind: "vm",
					state: "available",
					away: "box-2",
				},
			]);
			mocks.list.mockResolvedValue([
				session({
					id: "downsess01",
					name: "remote work",
					target: "dev-box",
					controller: null,
					...(answering ? { answering } : {}),
				}),
			]);
			renderPage();
			await screen.findByText("remote work");
			const row = within(rowOf("remote work"));
			expect(secondLine("remote work")).toContain("dev-box · box-2 is away");
			expect(row.queryByText(/cannot reach|Forget removes/)).toBeNull();
			expect(
				row.queryByText(
					"dev-box is not responding right now. Your sessions are kept, and neod tries again every 30 seconds.",
				) !== null,
			).toBe(answering !== undefined);
			expect(linkOf("remote work")).toBe("/terminal/downsess01");
			await userEvent.click(
				row.getByRole("button", { name: "More actions for remote work" }),
			);
			await screen.findByRole("menuitem", { name: "Try to kill session…" });
			expect(screen.queryByRole("menuitem", { name: "Forget…" }) !== null).toBe(
				answering !== undefined,
			);
		},
	);

	// a saved server that lost tmux: the shell neod keeps there answers, the session that was in tmux does not
	it("tags the rows that do not answer, not the group, while others on it work", async () => {
		mocks.targets.mockResolvedValue([
			HOST,
			{
				id: "srv-0a1b2c3d",
				label: "web-02",
				kind: "server",
				state: "available",
			},
		]);
		mocks.list.mockResolvedValue([
			session({
				id: "oldsess001",
				name: "old work",
				target: "srv-0a1b2c3d",
				controller: null,
				answering: { state: "silent", retrySeconds: 30 },
			}),
			session({
				id: "plainsess1",
				name: "plain shell",
				target: "srv-0a1b2c3d",
				controller: null,
			}),
		]);
		renderPage();
		await screen.findByText("plain shell");
		const group = await openList();
		expect(group.queryByText(/is not responding right now/)).toBeNull();
		expect(group.getAllByText("Not responding · retrying")).toHaveLength(1);
		expect(
			within(rowOf("old work")).getByText("Not responding · retrying"),
		).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "More actions for plain shell" }),
		);
		await screen.findByRole("menuitem", { name: "Kill session…" });
		expect(screen.queryByRole("menuitem", { name: "Forget…" })).toBeNull();
	});

	// the same server, slow on top: the shell is tagged "slow", the old tmux session "not responding"
	it.each([
		["the tmux session", 2, 1],
		["the shell", 1, 2],
	])(
		"leaves each row its own tag when the answers differ (newest: %s)",
		async (_newest, tmuxAt, shellAt) => {
			mocks.targets.mockResolvedValue([
				HOST,
				{
					id: "srv-0a1b2c3d",
					label: "web-02",
					kind: "server",
					state: "available",
				},
			]);
			mocks.list.mockResolvedValue([
				session({
					id: "oldsess001",
					name: "old work",
					target: "srv-0a1b2c3d",
					controller: null,
					lastActivityAt: tmuxAt,
					answering: { state: "silent", retrySeconds: 30 },
				}),
				session({
					id: "plainsess1",
					name: "plain shell",
					target: "srv-0a1b2c3d",
					controller: null,
					lastActivityAt: shellAt,
					answering: { state: "slow", seconds: 9 },
				}),
			]);
			renderPage();
			await screen.findByText("plain shell");
			const group = await openList();
			expect(
				group.queryByText(/is (not responding|responding very slowly)/),
			).toBeNull();
			expect(
				within(rowOf("old work")).getByText("Not responding · retrying"),
			).toBeTruthy();
			expect(
				within(rowOf("plain shell")).getByText("Slow to respond"),
			).toBeTruthy();
		},
	);

	it("New session offers to set up terminal access for a machine that has none", async () => {
		mocks.features.mockResolvedValue(["terminal", "terminal.vms", "machines"]);
		mocks.targets.mockResolvedValue([
			{ ...HOST, secondBox: true },
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
		]);
		mocks.machines.mockResolvedValue([
			machine("dev-box"),
			machine("media-server", { box: "box-00000b02" }),
		]);
		renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await userEvent.click(
			await within(dialog).findByRole("button", { name: /^Where:/ }),
		);
		const link = await screen.findByRole("link", {
			name: "Set up terminal access for media-server",
		});
		expect(link.getAttribute("href")).toBe("/machines/media-server");
		expect(
			screen.queryByRole("link", {
				name: "Set up terminal access for dev-box",
			}),
		).toBeNull();
	});

	it("offers no setup where terminals on machines are off", async () => {
		mocks.machines.mockResolvedValue([machine("media-server")]);
		renderPage({ newSession: true });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await within(dialog).findByText("neo-host (host)");
		expect(mocks.machines).not.toHaveBeenCalled();
		expect(within(dialog).queryByText("No terminal access yet")).toBeNull();
	});
});

describe("the start screen", () => {
	const VM = {
		id: "dev-box",
		label: "dev-box",
		kind: "vm" as const,
		state: "available" as const,
	};
	const STOPPED = { ...VM, id: "db-01", label: "db-01", state: "stopped" };
	const QUICK = {
		id: "q1",
		name: "Logs",
		target: "dev-box",
		command: "docker compose logs -f",
	};
	const GONE = { id: "q2", name: "Old", target: "nas-01", command: "top" };
	const where = () => screen.findByRole("region", { name: "Where" });
	const search = () =>
		screen.findByRole("searchbox", {
			name: "Search sessions, machines and commands",
		});

	beforeEach(() => {
		mocks.targets.mockResolvedValue([HOST, VM, STOPPED]);
		mocks.settingsGet.mockResolvedValue({
			...DEFAULT_TERMINAL_SETTINGS,
			templates: [QUICK, GONE],
		});
		// the server has one more than this page read: it was added on another device meanwhile
		const stored = [
			QUICK,
			GONE,
			{ id: "q3", name: "Elsewhere", target: "host" },
		];
		const answer = (templates: typeof stored) => ({
			...DEFAULT_TERMINAL_SETTINGS,
			templates,
		});
		mocks.quickRename.mockImplementation(async ({ id, name }) =>
			answer(stored.map((q) => (q.id === id ? { ...q, name } : q))),
		);
		mocks.quickRemove.mockImplementation(async ({ id }) =>
			answer(stored.filter((q) => q.id !== id)),
		);
	});

	/** Picks a place in the field of the start screen. */
	const pick = async (name: RegExp) => {
		await userEvent.click(
			await within(await where()).findByRole("button", { name: /^Where:/ }),
		);
		await userEvent.click(await screen.findByRole("option", { name }));
	};
	const start = () => screen.getByRole("button", { name: "Start session" });
	const placeField = async () =>
		within(await where()).findByRole("button", { name: /^Where:/ });
	const LINE = "That place is not available. Pick another one.";
	/** The list of targets is read again, as when the window comes back to the front. */
	const readAgain = () => {
		act(() => focusManager.setFocused(false));
		act(() => focusManager.setFocused(true));
	};
	afterEach(() => focusManager.setFocused(undefined));

	it("keeps its place when a start elsewhere changes the last used one, until it is opened again", async () => {
		renderPage();
		await waitFor(async () =>
			expect((await placeField()).textContent).toContain("neo-host"),
		);
		// another window, another tab, Docker's "Open shell"
		localStorage.setItem("neo-terminal-last-target", "dev-box");
		pushSessions([HERE]);
		await userEvent.type(await search(), "x");
		await userEvent.clear(await search());
		expect((await placeField()).textContent).toContain("neo-host");
		await userEvent.click(start());
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ target: "host" });

		cleanup();
		localStorage.setItem("neo-terminal-last-target", "dev-box");
		renderPage();
		await waitFor(async () =>
			expect((await placeField()).textContent).toContain("dev-box"),
		);
	});

	it("takes the last used place from what neod lists now, not from a list kept from before", async () => {
		localStorage.setItem("neo-terminal-last-target", "dev-box");
		// the app still holds the list from before the machine was made
		renderPage({ cachedTargets: [HOST] });
		await waitFor(async () =>
			expect((await placeField()).textContent).toContain("dev-box"),
		);
		expect(screen.queryByText(LINE)).toBeNull();
	});

	it("turns empty when the place it shows goes away, and takes no other", async () => {
		localStorage.setItem("neo-terminal-last-target", "dev-box");
		renderPage();
		await waitFor(async () =>
			expect((await placeField()).textContent).toContain("dev-box"),
		);
		// the machine is deleted
		mocks.targets.mockResolvedValue([HOST, STOPPED]);
		readAgain();
		expect(await within(await where()).findByText(LINE)).toBeTruthy();
		expect((await placeField()).textContent).toContain("Choose a place");
		expect(start().getAttribute("aria-disabled")).toBe("true");
		expect((await placeField()).textContent).not.toContain("neo-host");
		await userEvent.click(start());
		expect(mocks.create).not.toHaveBeenCalled();

		await pick(/neo-host/);
		expect(screen.queryByText(LINE)).toBeNull();
		await userEvent.click(start());
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ target: "host" });
	});

	it("follows a start made from this screen", async () => {
		renderPage();
		await pick(/neo-host/);
		const quick = await screen.findByRole("region", { name: "Quick starts" });
		await userEvent.click(within(quick).getByRole("button", { name: /^Logs/ }));
		await userEvent.click(
			await screen.findByRole("button", { name: "Start and run" }),
		);
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		await waitFor(async () =>
			expect((await placeField()).textContent).toContain("dev-box"),
		);
	});

	it("starts on the chosen place, once for a double click, with the automatic name, and offers it again next time", async () => {
		renderPage();
		await pick(/^dev-box/);
		expect(mocks.create).not.toHaveBeenCalled();
		await userEvent.dblClick(start());
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		// a double click is one session
		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(mocks.create).toHaveBeenCalledWith({
			target: "dev-box",
			name: "dev-box",
			named: false,
		});
		expect(localStorage.getItem("neo-terminal-last-target")).toBe("dev-box");
	});

	it("a held Enter starts no session after session", async () => {
		renderPage();
		await screen.findByRole("region", { name: "Open" });
		const quick = await screen.findByRole("region", { name: "Quick starts" });
		await where();
		for (const button of [
			start(),
			within(quick).getByRole("button", { name: /^Logs/ }),
		]) {
			// false: the browser is told not to click for this key
			expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(
				false,
			);
			expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
		}
		const field = await search();
		await userEvent.type(field, "dev-b");
		await screen.findByText("Enter starts a session on dev-box");
		fireEvent.keyDown(field, { key: "Enter", repeat: true });
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("a held Enter on Start again starts nothing more", async () => {
		mocks.list.mockResolvedValue([
			session({ name: "job", state: "ended", controller: null }),
		]);
		renderPage();
		const again = await screen.findByRole("button", {
			name: "Start again: job",
		});
		expect(fireEvent.keyDown(again, { key: "Enter", repeat: true })).toBe(
			false,
		);
		expect(fireEvent.keyDown(again, { key: "Enter" })).toBe(true);
	});

	it("a held Enter on a quick start of the phone's sheet starts nothing more", async () => {
		renderHosted({ kind: "phone", newSession: true });
		const sheet = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		const quick = await within(sheet).findByRole("button", { name: /^Logs/ });
		expect(fireEvent.keyDown(quick, { key: "Enter", repeat: true })).toBe(
			false,
		);
		expect(fireEvent.keyDown(quick, { key: "Enter" })).toBe(true);
	});

	it("a stopped machine says why in the panel and leads to Machines, nothing is started", async () => {
		const router = renderPage();
		await pick(/^db-01.*Stopped\. Start it to open a terminal\./);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/machines/db-01"),
		);
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("searches everything, says what Enter does, and does it", async () => {
		renderPage();
		const field = await search();
		await screen.findByRole("region", { name: "Open" });
		await userEvent.type(field, "vim");
		expect(await screen.findByText("Enter opens build")).toBeTruthy();
		expect(screen.queryByText("logs")).toBeNull();
		await userEvent.clear(field);
		await userEvent.type(field, "dev-b");
		expect(
			await screen.findByText("Enter starts a session on dev-box"),
		).toBeTruthy();
		await userEvent.keyboard("{Enter}");
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith(
				expect.objectContaining({ target: "dev-box" }),
			),
		);
		await userEvent.clear(field);
		await userEvent.type(field, "zzz");
		expect(screen.getByText("Nothing matches “zzz”.")).toBeTruthy();
	});

	it("shows a quick start in full before it runs one this browser has not seen", async () => {
		renderPage();
		const quick = await screen.findByRole("region", { name: "Quick starts" });
		await userEvent.click(within(quick).getByRole("button", { name: /^Logs/ }));
		const ask = await screen.findByRole("dialog", { name: "Run “Logs”?" });
		expect(within(ask).getByText("docker compose logs -f")).toBeTruthy();
		expect(mocks.create).not.toHaveBeenCalled();
		await userEvent.click(
			within(ask).getByRole("button", { name: "Start and run" }),
		);
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith({
				target: "dev-box",
				name: "Logs",
				named: true,
				command: "docker compose logs -f",
			}),
		);
		// seen now: the next press runs it at once
		mocks.create.mockClear();
		await userEvent.click(within(quick).getByRole("button", { name: /^Logs/ }));
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(screen.queryByRole("dialog", { name: "Run “Logs”?" })).toBeNull();
	});

	it("greys a quick start whose machine is gone, and renames and removes from its menu", async () => {
		renderPage();
		const quick = await screen.findByRole("region", { name: "Quick starts" });
		const old = within(quick).getByRole("button", { name: /^Old/ });
		expect(old.getAttribute("aria-disabled")).toBe("true");
		expect(within(old).getByText("Machine not available")).toBeTruthy();
		await userEvent.click(old);
		expect(mocks.create).not.toHaveBeenCalled();

		await userEvent.click(
			within(quick).getByRole("button", { name: "More actions for Old" }),
		);
		await userEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
		const field = screen.getByLabelText("Name");
		await userEvent.clear(field);
		await userEvent.type(field, "Older{Enter}");
		// that one by its id: a list this page holds is never written back
		await waitFor(() =>
			expect(mocks.quickRename).toHaveBeenCalledWith({
				id: GONE.id,
				name: "Older",
			}),
		);
		await userEvent.click(
			await within(quick).findByRole("button", {
				name: "More actions for Older",
			}),
		);
		await userEvent.click(screen.getByRole("menuitem", { name: "Remove…" }));
		await userEvent.click(
			screen.getByRole("button", { name: "Remove quick start" }),
		);
		await waitFor(() =>
			expect(mocks.quickRemove).toHaveBeenCalledWith({ id: GONE.id }),
		);
		expect(mocks.settingsSet).not.toHaveBeenCalled();
		// the server's answer is what shows, with what was added elsewhere
		expect(
			await within(quick).findByRole("button", { name: /^Elsewhere/ }),
		).toBeTruthy();
		expect(within(quick).queryByRole("button", { name: /^Old/ })).toBeNull();
	});

	it("shows five ended sessions and the rest on request", async () => {
		mocks.list.mockResolvedValue(
			Array.from({ length: 7 }, (_, i) =>
				session({
					id: `ended0000${i}`,
					name: `job ${i}`,
					state: "ended",
					controller: null,
					lastActivityAt: 100 - i,
				}),
			),
		);
		renderPage();
		const recent = await screen.findByRole("region", { name: "Recent" });
		expect(within(recent).getAllByRole("listitem")).toHaveLength(5);
		await userEvent.click(
			within(recent).getByRole("button", { name: "Show all (7)" }),
		);
		expect(within(recent).getAllByRole("listitem")).toHaveLength(7);
	});

	it("from a network that may only look, says so once and draws the ways to start switched off", async () => {
		mocks.accessMine.mockResolvedValue({
			network: "tailscale",
			ip: "100.101.102.103",
			levels: Object.fromEntries(
				APP_IDS.map((app) => [
					app,
					app === "shells" || app === "hostTerminal" ? "view" : "full",
				]),
			),
			totpEnrolled: true,
		});
		renderPage({ access: true });
		expect(
			await screen.findByText(
				"Not available from here: this network can only look at the session list.",
			),
		).toBeTruthy();
		await screen.findByRole("region", { name: "Where" });
		const go = screen.getByRole("button", { name: "Start session" });
		await waitFor(() => expect(go.getAttribute("aria-disabled")).toBe("true"));
		// the line is on the screen once, not under the field again
		expect(screen.getAllByText(/this network can only look/)).toHaveLength(1);
		fireEvent.click(go);
		expect(mocks.create).not.toHaveBeenCalled();
	});
});

describe("Sessions page colours", () => {
	beforeEach(() => {
		mocks.targets.mockResolvedValue([{ ...HOST, colour: "#a1b2c3" }]);
		mocks.list.mockResolvedValue([HERE]);
	});

	it("gives a coloured machine's rows its colour on their picture", async () => {
		renderPage();
		await openList();
		await waitFor(() =>
			expect(
				(
					rowOf("build").querySelector(".trm-s-tile") as HTMLElement
				).style.getPropertyValue("--c-dark"),
			).toBe("#a1b2c3"),
		);
	});
});
