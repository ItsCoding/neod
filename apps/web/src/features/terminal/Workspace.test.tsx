import {
	APP_IDS,
	refusalMessage,
	TERMINAL_CLOSE,
	TERMINAL_GONE,
	type TerminalSession,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { AccessProvider } from "@/features/access/useAccess";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { readViewChoice } from "@/features/claude-view/view-choice";
import { terminalCdOf } from "@/features/files/terminal-bridge";
import {
	ScreenChromeProvider,
	ScreenTitleBar,
} from "@/features/native/ScreenChrome";
import { ThemeProvider } from "@/lib/theme";
import { type WindowApi, WindowContext } from "@/lib/window";
import { mockViewport } from "@/test/media";
import { renderApp } from "@/test/render-app";
import { takeEndedHere, takeForgottenHere } from "./close-ask";
import { targetsKey } from "./NewSessionDialog";
import { sessionsKey } from "./queries";
import { DEVICE, FakeWebSocket, hello, PHONE, session } from "./test-socket";
import { Workspace } from "./Workspace";
import {
	MAIN_WINDOW,
	moveTab,
	readTerminalWindows,
	removeTab,
	updateTerminalWindows,
} from "./windows";
import type { Scheme, XtermOptions } from "./xterm";

const mocks = vi.hoisted(() => ({
	me: vi.fn(),
	totpStatus: vi.fn(),
	features: vi.fn(),
	health: vi.fn(),
	hostInfo: vi.fn(),
	list: vi.fn(),
	watch: vi.fn(),
	settingsGet: vi.fn(),
	settingsSet: vi.fn(),
	clipList: vi.fn(),
	clipClear: vi.fn(),
	targets: vi.fn(),
	create: vi.fn(),
	kill: vi.fn(),
	remove: vi.fn(),
	accessMine: vi.fn(),
	claudeProbe: vi.fn(),
	claudeWatch: vi.fn(),
	approvalsWatch: vi.fn(),
	gone: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { me: { query: mocks.me } },
		totp: { status: { query: mocks.totpStatus } },
		access: {
			mine: { query: mocks.accessMine },
		},
		features: { list: { query: mocks.features } },
		health: { get: { query: mocks.health } },
		host: { info: { query: mocks.hostInfo } },
		// What the shell's menu bar reads (the host load and the attention items); the Terminal's own page needs none of it.
		metrics: {
			live: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
			history: { query: vi.fn().mockResolvedValue([]) },
		},
		attention: {
			list: { query: vi.fn().mockResolvedValue([]) },
			watch: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
		},
		terminal: {
			sessions: {
				list: { query: mocks.list },
				watch: { subscribe: mocks.watch },
				kill: { mutate: mocks.kill },
				remove: { mutate: mocks.remove },
				create: { mutate: mocks.create },
				gone: { query: mocks.gone },
			},
			settings: {
				get: { query: mocks.settingsGet },
				set: { mutate: mocks.settingsSet },
			},
			clipboard: {
				list: { query: mocks.clipList },
				clear: { mutate: mocks.clipClear },
			},
			targets: { list: { query: mocks.targets } },
			claude: {
				probe: { query: mocks.claudeProbe },
				watch: { subscribe: mocks.claudeWatch },
				history: { query: vi.fn() },
				// sending from the chat view
				commands: { query: () => Promise.resolve({ commands: [] }) },
				// answering dialogs from the chat view
				approvals: {
					watch: { subscribe: mocks.approvalsWatch },
					arm: { mutate: vi.fn() },
					disarm: { mutate: vi.fn() },
					answer: { mutate: vi.fn() },
				},
			},
			// The push toast mounted on the terminal routes.
			events: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		// The Drop listener mounted in the shell.
		drop: {
			me: { mutate: () => Promise.resolve({ id: "d1", name: "Mac" }) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

const screen_ = vi.hoisted(() => ({
	options: undefined as XtermOptions | undefined,
	writes: [] as string[],
	pasted: [] as string[],
	resets: 0,
	focuses: 0,
	readOnly: undefined as boolean | undefined,
	font: undefined as number | undefined,
	scheme: undefined as Scheme | undefined,
	renderers: [] as string[],
}));

// The Files page the classic layout serves: its browser needs the files API, the page is checked through what it hands it.
vi.mock("@/features/files/FilesBrowser", () => ({
	FilesBrowser: (props: { initialPath?: string }) => (
		<div data-testid="files-browser" data-path={props.initialPath} />
	),
}));

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("./xterm", async (importOriginal) => ({
	...(await importOriginal<typeof import("./xterm")>()),
	createXterm: (_host: HTMLElement, options: XtermOptions) => {
		screen_.options = options;
		return {
			write: (bytes: Uint8Array) =>
				screen_.writes.push(new TextDecoder().decode(bytes)),
			paste: (text: string) => {
				screen_.pasted.push(text);
			},
			reset: () => {
				screen_.resets += 1;
				screen_.writes.length = 0;
			},
			size: () => ({ cols: 100, rows: 30 }),
			focus: () => {
				screen_.focuses += 1;
			},
			setFont: (px: number) => {
				screen_.font = px;
			},
			setScheme: (scheme: Scheme) => {
				screen_.scheme = scheme;
			},
			setRenderer: (mode: string) => {
				screen_.renderers.push(mode);
			},
			setReadOnly: (readOnly: boolean) => {
				screen_.readOnly = readOnly;
			},
			dispose: () => {},
		};
	},
}));

const HOST_TARGET = { id: "host", label: "This host", kind: "host" } as const;
const vmTarget = (state: "available" | "stopped" | "unreachable") =>
	({ id: "vm-web", label: "vm-web", kind: "vm", state }) as const;

const ID = "abcde12345";
const OTHER = "fghij67890";
const SETTINGS = {
	templates: [],
	autoDetach: false,
	autoDetachMin: 30,
	scrollbackLines: 5000,
	scheme: "auto",
	fontSize: 14,
	bell: false,
};

/** The query client of the last `renderWorkspace` (a test that wants the server's answers to change invalidates them). */
let lastQueryClient: QueryClient | undefined;
let lastRouter:
	| { state: { location: { href: string; search: unknown } } }
	| undefined;

function renderWorkspace(
	props: Partial<React.ComponentProps<typeof Workspace>> = {},
	win?: WindowApi,
	/** Inside the network access provider (the policy holds a session back). */
	access = false,
) {
	const root = createRootRoute({
		component: () =>
			access ? (
				<AccessProvider>
					<Workspace sessionId={ID} {...props} />
				</AccessProvider>
			) : win ? (
				<WindowContext.Provider value={{ window: win, visible: true }}>
					{/* The window's title bar, where the page puts its session tabs (the desktop frame draws it). */}
					<ScreenChromeProvider>
						<div data-testid="title-bar">
							<ScreenTitleBar titleId="win-title" fallback="Terminal" />
						</div>
						<Workspace sessionId={ID} {...props} />
					</ScreenChromeProvider>
				</WindowContext.Provider>
			) : (
				<Workspace sessionId={ID} {...props} />
			),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({
			initialEntries: [
				props.takeover
					? "/?takeover=true&keep=1"
					: props.view === "chat"
						? "/?view=chat&mode=x"
						: "/",
			],
		}),
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	lastQueryClient = queryClient;
	lastRouter = router;
	render(
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<ConfirmProvider>
						<RouterProvider router={router} />
					</ConfirmProvider>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
	return router;
}

/** The socket the page opened; waits for the effect that opens it. */
async function socketOf() {
	await waitFor(() =>
		expect(FakeWebSocket.instances.length).toBeGreaterThan(0),
	);
	return FakeWebSocket.last;
}

/** An entry of the phone header's "More" sheet, which is opened first. */
async function fromMore(
	user: ReturnType<typeof userEvent.setup>,
	name: string,
) {
	await user.click(await screen.findByRole("button", { name: "More" }));
	const sheet = await screen.findByRole("dialog", { name: "More" });
	return within(sheet).getByRole<HTMLButtonElement>("button", { name });
}

async function live(role: "controller" | "mirror" = "controller") {
	const socket = await socketOf();
	act(() => {
		socket.open();
		socket.serverSend(
			hello(role, {
				session:
					role === "mirror"
						? session({
								controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
							})
						: session(),
			}),
		);
	});
	return socket;
}

beforeEach(() => {
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
	mockViewport(true);
	localStorage.setItem("neo-device-id", DEVICE.id);
	Object.assign(screen_, {
		options: undefined,
		writes: [],
		pasted: [],
		resets: 0,
		readOnly: undefined,
		font: undefined,
		scheme: undefined,
		renderers: [],
	});
	localStorage.removeItem("neo.terminal.renderer");
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.me.mockResolvedValue({ csrfToken: "csrf" });
	mocks.totpStatus.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	mocks.features.mockResolvedValue(["home", "terminal"]);
	mocks.health.mockResolvedValue({ ok: true, version: "0.0.1" });
	mocks.hostInfo.mockResolvedValue({ hostname: "neo-host", os: "Debian" });
	mocks.list.mockResolvedValue([
		session({ id: ID, name: "build" }),
		session({ id: OTHER, name: "logs", controller: null }),
	]);
	mocks.watch.mockReturnValue({ unsubscribe: vi.fn() });
	mocks.kill.mockResolvedValue({ ok: true });
	mocks.claudeProbe.mockResolvedValue({ present: false, state: "none" });
	// neod's answer for a row that went without the owner taking it
	mocks.gone.mockResolvedValue({ why: null });
	mocks.claudeWatch.mockReturnValue({ unsubscribe: vi.fn() });
	mocks.approvalsWatch.mockReturnValue({ unsubscribe: vi.fn() });
	mocks.targets.mockResolvedValue([HOST_TARGET]);
	mocks.settingsGet.mockResolvedValue(SETTINGS);
	mocks.settingsSet.mockImplementation(async (patch) => ({
		...SETTINGS,
		...patch,
	}));
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("a live session", () => {
	it("shows the session in the status bar once the server said hello", async () => {
		renderWorkspace();
		expect(
			await screen.findByText(/Attaching to “build”|Attaching to “abcde12345”/),
		).toBeTruthy();
		await live();
		expect(await screen.findByText(/^Connected/)).toBeTruthy();
		expect(screen.getByText("user@host")).toBeTruthy();
		expect(screen.getByText("Controller")).toBeTruthy();
		expect(screen.getByText("Controlling: Desktop · Chrome")).toBeTruthy();
		expect(screen.getByText("100×30")).toBeTruthy();
		expect(screen_.readOnly).toBe(false);
	});

	it("writes output to the terminal and sends input as binary frames", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => socket.serverBytes("$ "));
		expect(screen_.writes).toEqual(["$ "]);
		act(() => screen_.options?.onInput(new TextEncoder().encode("ls\r")));
		expect(socket.stdin).toEqual(["ls\r"]);
	});

	it("sends a resize control frame when the terminal is resized", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => screen_.options?.onResize({ cols: 132, rows: 43 }));
		expect(socket.frames).toContainEqual({ t: "resize", cols: 132, rows: 43 });
		expect(await screen.findByText("132×43")).toBeTruthy();
	});

	it("shows the latency from the ping round trip", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderWorkspace();
		const socket = await live();
		act(() => vi.advanceTimersByTime(35));
		act(() => socket.serverSend({ t: "pong" }));
		expect(await screen.findByText(/Connected · \d+ ms/)).toBeTruthy();
	});

	it("detaches and leaves for the sessions manager", async () => {
		const user = userEvent.setup();
		const router = renderWorkspace();
		const socket = await live();
		await user.click(screen.getByRole("button", { name: "Detach" }));
		expect(socket.frames.map((f) => f.t)).toContain("detach");
		expect(router.state.location.pathname).toBe("/terminal/sessions");
	});
});

describe("in a desktop window", () => {
	const fakeWindow = (): WindowApi => ({
		id: "w1",
		key: `terminal:${ID}`,
		focused: true,
		close: vi.fn(),
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		toggleFullscreen: vi.fn(),
	});

	/** The tabs the page put into the window's title bar. */
	const barTabs = () =>
		within(screen.getByTestId("title-bar")).queryAllByRole("tab");

	it("shows the open sessions as tabs in the window's title bar, not in the page", async () => {
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() =>
			expect(barTabs().map((t) => t.textContent)).toEqual(["logs", "build"]),
		);
		// The open one is the selected one.
		expect(barTabs().map((t) => t.getAttribute("aria-selected"))).toEqual([
			"false",
			"true",
		]);
		// The page itself has no strip of its own any more; the toolbar stays.
		expect(
			within(screen.getByRole("region", { name: "Terminal" })).queryAllByRole(
				"tab",
			),
		).toHaveLength(0);
		expect(screen.getByRole("button", { name: "Detach" })).toBeTruthy();
	});

	it("+ in the title bar starts at once on the target in front, and opens it in this window", async () => {
		const user = userEvent.setup();
		mocks.create.mockReset().mockResolvedValue(session({ id: "newsess000" }));
		const router = renderWorkspace({}, fakeWindow());
		await live();
		const bar = within(screen.getByTestId("title-bar"));
		await user.dblClick(
			await bar.findByRole("button", { name: "New session" }),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/newsess000"),
		);
		// a double click starts one
		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(mocks.create).toHaveBeenCalledWith({
			target: "host",
			name: "This host",
			named: false,
		});
	});

	it("a held Enter on + presses it once", async () => {
		renderWorkspace({}, fakeWindow());
		await live();
		const plus = await within(screen.getByTestId("title-bar")).findByRole(
			"button",
			{ name: "New session" },
		);
		// false: the browser is told not to click for this key
		expect(fireEvent.keyDown(plus, { key: "Enter", repeat: true })).toBe(false);
		expect(fireEvent.keyDown(plus, { key: "Enter" })).toBe(true);
	});

	it("the arrow's list goes to the start screen and the options through the window's own navigation", async () => {
		const user = userEvent.setup();
		const router = renderWorkspace({}, fakeWindow());
		await live();
		const arrow = within(screen.getByTestId("title-bar")).getByRole("button", {
			name: "Choose where to start a session",
		});
		await user.click(arrow);
		expect(
			await screen.findByRole("option", { name: /Same as this tab/ }),
		).toBeTruthy();
		await user.click(screen.getByRole("option", { name: "Start screen" }));
		expect(router.state.location.pathname).toBe("/terminal/sessions");
	});

	it("opens another session when its tab is chosen", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace({}, fakeWindow());
		await live();
		await user.click(await screen.findByRole("tab", { name: /logs/ }));
		expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`);
	});

	// Spec 14, 3.1: with several Terminal windows each is named after the session in front (the shell puts "Terminal — " first).
	it("names the window after the session in front, so several windows can be told apart", async () => {
		const win = fakeWindow();
		renderWorkspace({}, win);
		await live();
		await waitFor(() =>
			expect(barTabs().map((t) => t.textContent)).toEqual(["build"]),
		);
		expect(win.setTitle).toHaveBeenLastCalledWith("build");
		cleanup();
		expect(win.setTitle).toHaveBeenLastCalledWith("Terminal");
	});

	it("takes the keyboard only in the focused window, so a window behind is not raised", async () => {
		const before = screen_.focuses;
		renderWorkspace({}, { ...fakeWindow(), focused: false });
		await live();
		expect(screen_.focuses).toBe(before);
		cleanup();
		FakeWebSocket.reset();
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() => expect(screen_.focuses).toBeGreaterThan(before));
	});

	it("lets tabs of sessions that are gone go first when the window is full, never a running one", async () => {
		const gone = Array.from(
			{ length: 15 },
			(_, i) => `gone${String(i).padStart(6, "0")}`,
		);
		localStorage.setItem(
			"neo-terminal-windows:v1",
			JSON.stringify({ v: 1, windows: { main: { tabs: [OTHER, ...gone] } } }),
		);
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() =>
			expect(
				JSON.parse(localStorage.getItem("neo-terminal-windows:v1") ?? "{}")
					.windows.main.tabs,
			).toEqual([OTHER, ID]),
		);
	});

	const storedMain = (): string[] =>
		JSON.parse(localStorage.getItem("neo-terminal-windows:v1") ?? "{}").windows
			?.main?.tabs ?? [];
	const deadIds = Array.from(
		{ length: 20 },
		(_, i) => `dead${String(i).padStart(6, "0")}`,
	);

	// The upgrade: the old list had no cap and kept killed sessions, so the running ones can be anywhere in it.
	it("keeps the old running tab when the list from before is full of dead ids", async () => {
		localStorage.setItem(
			"neo-terminal-tabs",
			JSON.stringify([OTHER, ...deadIds, ID]),
		);
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() => expect(storedMain()).toEqual([OTHER, ID]));
		expect(barTabs().map((t) => t.textContent)).toEqual(["logs", "build"]);
	});

	// Another browser tab of neod shares the stored lists: what this one has not heard of yet is not gone.
	it("asks the server again before a tab the cached list does not know is dropped", async () => {
		mocks.list
			.mockResolvedValueOnce([session({ id: ID, name: "build" })])
			.mockResolvedValue([
				session({ id: ID, name: "build" }),
				session({ id: OTHER, name: "logs" }),
			]);
		localStorage.setItem(
			"neo-terminal-windows:v1",
			JSON.stringify({ v: 1, windows: { main: { tabs: [OTHER, ID] } } }),
		);
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
		await act(async () => {});
		expect(storedMain()).toEqual([OTHER, ID]);
	});

	it("drops no tab while the server does not answer", async () => {
		mocks.list
			.mockResolvedValueOnce([session({ id: ID, name: "build" })])
			.mockRejectedValue(new Error("offline"));
		localStorage.setItem(
			"neo-terminal-windows:v1",
			JSON.stringify({ v: 1, windows: { main: { tabs: [OTHER, ID] } } }),
		);
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
		await act(async () => {});
		expect(storedMain()).toEqual([OTHER, ID]);
	});

	it("waits for that answer before a full window takes the open session", async () => {
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build" }),
			session({ id: OTHER, name: "logs", controller: null }),
		]);
		// Sixteen tabs, the open session not among them: taking it first would push out the running one.
		localStorage.setItem(
			"neo-terminal-tabs",
			JSON.stringify([OTHER, ...deadIds.slice(0, 15)]),
		);
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() => expect(storedMain()).toEqual([OTHER, ID]));
	});

	it("lets an ended session go before a running one when the window is full", async () => {
		const ended = deadIds.slice(0, 15);
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build" }),
			session({ id: OTHER, name: "main shell", controller: null }),
			...ended.map((id) => session({ id, name: id, state: "ended" })),
		]);
		localStorage.setItem(
			"neo-terminal-tabs",
			JSON.stringify([OTHER, ...ended]),
		);
		renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() =>
			expect(storedMain()).toEqual([OTHER, ...ended.slice(1), ID]),
		);
	});

	it("moves to a tab that still exists when the one beside the closed tab is gone", async () => {
		const user = userEvent.setup();
		const GONE = "klmno13579";
		const three = [
			session({ id: ID, name: "build" }),
			session({ id: OTHER, name: "logs", controller: null }),
			session({ id: GONE, name: "scratch", controller: null }),
		];
		mocks.list.mockResolvedValue(three);
		localStorage.setItem(
			"neo-terminal-tabs",
			JSON.stringify([OTHER, GONE, ID]),
		);
		const router = renderWorkspace({}, fakeWindow());
		await live();
		await waitFor(() => expect(barTabs()).toHaveLength(3));
		// removed elsewhere (the sessions page, another device) while the window is open
		mocks.list.mockResolvedValue(three.slice(0, 2));
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, three.slice(0, 2));
		});
		await waitFor(() => expect(barTabs()).toHaveLength(2));
		await user.click(screen.getByRole("button", { name: "Close build" }));
		await user.click(
			await screen.findByRole("button", {
				name: "Leave running in the background",
			}),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
		);
	});

	it("gives the keyboard to the neighbour tab after a tab is closed with the keyboard, also through the question", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		renderWorkspace({}, fakeWindow());
		await live();
		const logs = await screen.findByRole("tab", { name: /logs/ });
		logs.focus();
		await user.keyboard("{Delete}");
		await user.click(
			await screen.findByRole("button", {
				name: "Leave running in the background",
			}),
		);
		await waitFor(() =>
			expect(document.activeElement).toBe(barTabs()[0] as HTMLElement),
		);
	});

	it("asks before it kills a session from the tab menu, also while it is not connected", async () => {
		const user = userEvent.setup();
		renderWorkspace({}, fakeWindow());
		const socket = await live();
		act(() => socket.close(1006));
		await user.pointer({
			keys: "[MouseRight]",
			target: barTabs()[0] as HTMLElement,
		});
		await user.click(
			await screen.findByRole("menuitem", { name: /^Kill session/ }),
		);
		expect(
			await screen.findByRole("button", { name: /Leave running/ }),
		).toBeTruthy();
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("Detach detaches the socket and closes the tab, not the window; with no tab left the sessions manager shows", async () => {
		const user = userEvent.setup();
		const win = fakeWindow();
		const router = renderWorkspace({}, win);
		const socket = await live();
		await user.click(screen.getByRole("button", { name: "Detach" }));
		expect(socket.frames.map((f) => f.t)).toContain("detach");
		expect(win.close).not.toHaveBeenCalled();
		expect(router.state.location.pathname).toBe("/terminal/sessions");
		expect(
			JSON.parse(localStorage.getItem("neo-terminal-tabs") ?? "[]"),
		).toEqual([]);
	});

	it("Detach keeps the session running and shows the neighbouring tab", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace({}, fakeWindow());
		await live();
		await user.click(screen.getByRole("button", { name: "Detach" }));
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`);
		expect(
			JSON.parse(localStorage.getItem("neo-terminal-tabs") ?? "[]"),
		).toEqual([OTHER]);
	});

	it("Close tab on the open session moves to its neighbour", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace({}, fakeWindow());
		const socket = await live();
		await user.click(
			await screen.findByRole("button", { name: "Close build" }),
		);
		// The session is live, so closing its tab asks whether to kill it or leave it running.
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		await user.click(
			within(dialog).getByRole("button", {
				name: "Leave running in the background",
			}),
		);
		expect(socket.frames.map((f) => f.t)).toContain("detach");
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`);
	});

	it("Close tab on the last tab shows the sessions manager", async () => {
		const user = userEvent.setup();
		const router = renderWorkspace({}, fakeWindow());
		await live();
		await user.click(
			await screen.findByRole("button", { name: "Close build" }),
		);
		await user.click(
			await screen.findByRole("button", {
				name: "Leave running in the background",
			}),
		);
		expect(router.state.location.pathname).toBe("/terminal/sessions");
	});

	it.each([["Close build"], ["Kill session…"], ["Detach"]])(
		"%s asks when a message to Claude is typed and not sent",
		async (step) => {
			// the chat thread's stick-to-bottom needs it
			vi.stubGlobal(
				"ResizeObserver",
				class {
					observe() {}
					unobserve() {}
					disconnect() {}
				},
			);
			const user = userEvent.setup();
			mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
			localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
			const router = renderWorkspace({}, fakeWindow());
			await live();
			await user.click(await screen.findByRole("button", { name: "Chat" }));
			const message = () =>
				screen.getByRole<HTMLTextAreaElement>("textbox", {
					name: "Message Claude Code",
				});
			await screen.findByRole("textbox", { name: "Message Claude Code" });
			// the fake session never says it listens, which keeps the field off: typed into all the same
			fireEvent.change(message(), { target: { value: "run the tests" } });
			const question = () =>
				screen.findByRole("dialog", { name: "Discard unsaved changes?" });
			/** Takes the step as far as neod's question about the message. */
			const take = async () => {
				if (step === "Kill session…") {
					await user.pointer({
						keys: "[MouseRight]",
						target: screen.getByRole("tab", { name: /build/ }),
					});
					await user.click(
						await screen.findByRole("menuitem", { name: /^Kill session/ }),
					);
				} else await user.click(screen.getByRole("button", { name: step }));
				// closing a running session asks what is to become of it; leaving it running is a plain close
				if (step !== "Detach")
					await user.click(
						await screen.findByRole("button", {
							name: "Leave running in the background",
						}),
					);
			};

			await take();
			await user.click(
				within(await question()).getByRole("button", { name: "Keep editing" }),
			);
			expect(message().value).toBe("run the tests");
			expect(router.state.location.pathname).toBe("/");
			expect(localStorage.getItem("neo-terminal-windows:v1")).toContain(ID);

			await take();
			await user.click(
				within(await question()).getByRole("button", {
					name: "Discard changes",
				}),
			);
			await waitFor(() =>
				expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
			);
			// the tab is gone by the owner's step: the router is told that nothing is left to ask about
			expect(router.history.location.state).toMatchObject(DONE);
			expect(mocks.kill).not.toHaveBeenCalled();
			vi.unstubAllGlobals();
		},
	);

	it("the question about killing the session says that an unsent message goes with it", async () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace({}, fakeWindow());
		await live();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		const message = await screen.findByRole("textbox", {
			name: "Message Claude Code",
		});
		const dialog = () =>
			screen.findByRole("dialog", { name: "Close terminal" });
		const closeTab = () =>
			user.click(screen.getByRole("button", { name: "Close build" }));
		const lost = /did not send is lost if you kill/;

		await closeTab();
		expect(within(await dialog()).queryByText(lost)).toBeNull();
		await user.click(
			within(await dialog()).getByRole("button", { name: "Cancel" }),
		);
		fireEvent.change(message, { target: { value: "run the tests" } });
		await closeTab();
		expect(within(await dialog()).getByText(lost)).toBeTruthy();
		vi.unstubAllGlobals();
	});

	it("asks about a file on its way to Claude as well", async () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		// the upload never ends
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise(() => {})),
		);
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace({}, fakeWindow());
		await live();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		await screen.findByRole("textbox", { name: "Message Claude Code" });
		const input = document.querySelector(
			'.cv-stage [data-testid="attach-input"]',
		) as HTMLInputElement;
		fireEvent.change(input, {
			target: { files: [new File([new Uint8Array(3)], "shot.png")] },
		});

		await user.click(screen.getByRole("button", { name: "Detach" }));
		expect(
			await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
		).toBeTruthy();
		vi.unstubAllGlobals();
	});

	it("Detach without a window asks before it detaches when a message to Claude is not sent", async () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		mockViewport(false);
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		const router = renderWorkspace();
		const socket = await live();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		const message = await screen.findByRole("textbox", {
			name: "Message Claude Code",
		});
		fireEvent.change(message, { target: { value: "run the tests" } });
		const question = () =>
			screen.findByRole("dialog", { name: "Discard unsaved changes?" });

		await user.click(await fromMore(user, "Detach"));
		await user.click(
			within(await question()).getByRole("button", { name: "Keep editing" }),
		);
		// still attached: nothing was let go of before the answer
		expect(socket.frames.map((f) => f.t)).not.toContain("detach");
		expect(router.state.location.pathname).toBe("/");

		await user.click(await fromMore(user, "Detach"));
		await user.click(
			within(await question()).getByRole("button", {
				name: "Discard changes",
			}),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/sessions"),
		);
		// one question, not a second one from the screen that is left
		expect(router.history.location.state).toMatchObject(DONE);
		vi.unstubAllGlobals();
	});

	it("Close tab on another session asks, and leaving it running only takes its tab away", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace({}, fakeWindow());
		const socket = await live();
		await user.click(await screen.findByRole("button", { name: "Close logs" }));
		await user.click(
			await screen.findByRole("button", {
				name: "Leave running in the background",
			}),
		);
		await waitFor(() =>
			expect(barTabs().map((t) => t.textContent)).toEqual(["build"]),
		);
		expect(router.state.location.pathname).toBe("/");
		expect(socket.frames.map((f) => f.t)).not.toContain("detach");
		expect(mocks.kill).not.toHaveBeenCalled();
	});
});

describe("closing a terminal window", () => {
	/** A window that keeps the guards a page registers, so the test can close it the way the desktop does. */
	function guardedWindow() {
		const guards: Array<() => Promise<boolean>> = [];
		const win: WindowApi = {
			id: "w1",
			key: `terminal:${ID}`,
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
		/** Like the desktop's `requestClose`: one guard after the other, stopping at the first no. */
		const requestClose = async () => {
			for (const guard of [...guards]) if (!(await guard())) return false;
			return true;
		};
		return { win, guards, requestClose };
	}

	/** The window with a tab of a second running session, "logs", behind the open one. */
	async function twoTabs(tabs = [OTHER]) {
		localStorage.setItem("neo-terminal-tabs", JSON.stringify(tabs));
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		const socket = await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		await waitFor(() =>
			expect(
				within(screen.getByTestId("title-bar")).getAllByRole("tab"),
			).toHaveLength(tabs.length + 1),
		);
		return { ...w, socket };
	}
	const windowDialog = () =>
		screen.findByRole("dialog", { name: "Close this window?" });
	const buttonsOf = (dialog: HTMLElement) =>
		within(dialog)
			.getAllByRole("button")
			.map((b) => b.textContent)
			.filter((t) => t);
	const storedTabs = (): string[] =>
		JSON.parse(localStorage.getItem("neo-terminal-windows:v1") ?? "{}").windows
			?.main?.tabs ?? [];

	it("Close session after the window's hanging kill was left: no toast says later that it was not killed", async () => {
		const user = userEvent.setup();
		const w = await twoTabs([]);
		let fail: (error: Error) => void = () => {};
		mocks.kill.mockReturnValue(
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
		);
		mocks.remove.mockResolvedValue({ ok: true });
		const closing = w.requestClose();
		await user.click(
			await screen.findByRole("button", { name: "Kill session and close" }),
		);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(await closing).toBe(false);
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, (list: TerminalSession[]) =>
				list.map((s) =>
					s.id === ID
						? {
								...s,
								target: "vm-web",
								answering: { state: "silent", retrySeconds: 30 },
							}
						: s,
				),
			);
		});
		await user.click(
			await screen.findByRole("button", { name: "Close session" }),
		);
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith({ id: ID, forget: true }),
		);
		await act(async () => fail(new Error("still no answer")));
		expect(screen.queryByText("“build” was not killed")).toBeNull();
	});

	it("asks once about all sessions of the window, with Close window as the default", async () => {
		const user = userEvent.setup();
		const w = await twoTabs();
		const closing = w.requestClose();
		const dialog = await windowDialog();
		expect(within(dialog).getByText("2 sessions keep running.")).toBeTruthy();
		expect(
			within(dialog)
				.getAllByRole("listitem")
				.map((row) => row.textContent),
		).toEqual(["logs", "build"]);
		expect(buttonsOf(dialog)).toEqual(["Cancel", "Kill all…", "Close window"]);
		await waitFor(() =>
			expect(document.activeElement?.textContent).toBe("Close window"),
		);
		await user.keyboard("{Escape}");
		expect(await closing).toBe(false);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(w.socket.frames.map((f) => f.t)).not.toContain("detach");
		expect(storedTabs()).toEqual([OTHER, ID]);
	});

	it("Close window leaves every session running and keeps the tabs", async () => {
		const user = userEvent.setup();
		const w = await twoTabs();
		const closing = w.requestClose();
		await user.click(
			within(await windowDialog()).getByRole("button", {
				name: "Close window",
			}),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(w.socket.frames.map((f) => f.t)).toContain("detach");
		expect(storedTabs()).toEqual([OTHER, ID]);
	});

	it("Kill all… asks a second time by name, and kills only after that", async () => {
		const user = userEvent.setup();
		const w = await twoTabs();
		const closing = w.requestClose();
		await user.click(
			within(await windowDialog()).getByRole("button", { name: "Kill all…" }),
		);
		let confirm = await screen.findByRole("dialog", {
			name: "Kill 2 sessions?",
		});
		expect(
			within(confirm)
				.getAllByRole("listitem")
				.map((row) => row.textContent),
		).toEqual(["logs", "build"]);
		expect(mocks.kill).not.toHaveBeenCalled();
		await user.click(within(confirm).getByRole("button", { name: "Back" }));
		await user.click(
			within(await windowDialog()).getByRole("button", { name: "Kill all…" }),
		);
		confirm = await screen.findByRole("dialog", { name: "Kill 2 sessions?" });
		await user.click(
			within(confirm).getByRole("button", { name: "Kill all and close" }),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill.mock.calls).toEqual([[{ id: OTHER }], [{ id: ID }]]);
		expect(storedTabs()).toEqual([]);
	});

	it("keeps the window when a kill of Kill all fails, and says which", async () => {
		const user = userEvent.setup();
		const w = await twoTabs();
		mocks.kill.mockImplementation(async ({ id }: { id: string }) => {
			if (id === ID) throw new Error("tmux did not answer");
			return { ok: true };
		});
		let closed: boolean | undefined;
		void w.requestClose().then((value) => {
			closed = value;
		});
		await user.click(
			within(await windowDialog()).getByRole("button", { name: "Kill all…" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Kill all and close" }),
		);
		expect((await screen.findByRole("alert")).textContent).toBe(
			"build: tmux did not answer",
		);
		expect(closed).toBeUndefined();
		// the killed one is off the window, the other one still in it
		expect(storedTabs()).toEqual([ID]);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(closed).toBe(false));
	});

	it("never kills what another device controls, and offers no Kill all when that is everything", async () => {
		const user = userEvent.setup();
		const elsewhere = { device: PHONE, attachedAt: 1, lastSeenAt: 2 };
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build" }),
			session({ id: OTHER, name: "logs", controller: elsewhere }),
		]);
		const w = await twoTabs();
		const closing = w.requestClose();
		await user.click(
			within(await windowDialog()).getByRole("button", { name: "Kill all…" }),
		);
		const confirm = await screen.findByRole("dialog", {
			name: "Kill 1 session?",
		});
		expect(
			within(confirm).getByText(
				`“logs” keeps running: ${PHONE.label} controls it.`,
			),
		).toBeTruthy();
		await user.click(
			within(confirm).getByRole("button", { name: "Kill all and close" }),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill.mock.calls).toEqual([[{ id: ID }]]);
		cleanup();

		FakeWebSocket.reset();
		localStorage.removeItem("neo-terminal-windows:v1");
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", controller: elsewhere }),
			session({ id: OTHER, name: "logs", controller: elsewhere }),
		]);
		const mirrored = await twoTabs();
		void mirrored.requestClose();
		expect(buttonsOf(await windowDialog())).toEqual(["Cancel", "Close window"]);
	});

	it("asks about the other running session when the one in front has ended, and leaves ended ones out", async () => {
		const user = userEvent.setup();
		const GONE = "klmno13579";
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", state: "ended" }),
			session({ id: OTHER, name: "logs", controller: null }),
			session({ id: GONE, name: "old", state: "ended" }),
		]);
		const w = await twoTabs([OTHER, GONE]);
		const closing = w.requestClose();
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		expect(within(dialog).getByText("“logs”")).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Kill session and close" }),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill.mock.calls).toEqual([[{ id: OTHER }]]);
	});

	it("keeps the window while the question about a tab is open", async () => {
		const user = userEvent.setup();
		const w = await twoTabs();
		await user.click(screen.getByRole("button", { name: "Close logs" }));
		await screen.findByRole("button", { name: /Leave running/ });
		expect(await w.requestClose()).toBe(false);
		expect(screen.getAllByRole("dialog")).toHaveLength(1);
	});

	/** The list changes while the question is open: another device took `id` over. */
	const takenOver = (id: string) => {
		const elsewhere = { device: PHONE, attachedAt: 1, lastSeenAt: 2 };
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, (list: TerminalSession[]) =>
				list.map((s) => (s.id === id ? { ...s, controller: elsewhere } : s)),
			);
		});
	};
	/** A tab leaves for another window while the question is open (the strip in the title bar is not inert). */
	const movedAway = (id: string) =>
		act(() => {
			updateTerminalWindows((lists) => moveTab(lists, id, "w9"));
		});
	const killed = () => mocks.kill.mock.calls.map((call) => call[0].id);
	const THIRD = "klmno13579";
	const threeSessions = () =>
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build" }),
			session({ id: OTHER, name: "logs", controller: null }),
			session({ id: THIRD, name: "docs", controller: null }),
		]);
	const toKillStep = async (user: ReturnType<typeof userEvent.setup>) =>
		user.click(
			within(await windowDialog()).getByRole("button", { name: "Kill all…" }),
		);

	it("never kills a tab that was dragged to another window while the question was open", async () => {
		const user = userEvent.setup();
		threeSessions();
		const w = await twoTabs([OTHER, THIRD]);
		const closing = w.requestClose();
		await toKillStep(user);
		movedAway(OTHER);
		const confirm = await screen.findByRole("dialog", {
			name: "Kill 2 sessions?",
		});
		await user.click(
			within(confirm).getByRole("button", { name: "Kill all and close" }),
		);
		expect(await closing).toBe(true);
		expect(killed()).toEqual([THIRD, ID]);
	});

	it("never kills what another device took over while the question was open", async () => {
		const user = userEvent.setup();
		const w = await twoTabs();
		const closing = w.requestClose();
		await toKillStep(user);
		takenOver(OTHER);
		const confirm = await screen.findByRole("dialog", {
			name: "Kill 1 session?",
		});
		expect(
			within(confirm).getByText(
				`“logs” keeps running: ${PHONE.label} controls it.`,
			),
		).toBeTruthy();
		await user.click(
			within(confirm).getByRole("button", { name: "Kill all and close" }),
		);
		expect(await closing).toBe(true);
		expect(killed()).toEqual([ID]);
	});

	it("looks again before each kill: one taken over meanwhile keeps running and the window stays", async () => {
		const user = userEvent.setup();
		threeSessions();
		const w = await twoTabs([OTHER, THIRD]);
		mocks.kill.mockImplementation(async ({ id }: { id: string }) => {
			if (id === OTHER) takenOver(THIRD);
			return { ok: true };
		});
		let closed: boolean | undefined;
		void w.requestClose().then((value) => {
			closed = value;
		});
		await toKillStep(user);
		await user.click(
			await screen.findByRole("button", { name: "Kill all and close" }),
		);
		expect((await screen.findByRole("alert")).textContent).toBe(
			`docs: ${PHONE.label} controls it now, so it was not killed`,
		);
		expect(killed()).toEqual([OTHER, ID]);
		expect(closed).toBeUndefined();
	});

	it("looks again before each kill: one dragged away meanwhile is left alone", async () => {
		const user = userEvent.setup();
		threeSessions();
		const w = await twoTabs([OTHER, THIRD]);
		mocks.kill.mockImplementation(async ({ id }: { id: string }) => {
			if (id === OTHER) movedAway(THIRD);
			return { ok: true };
		});
		const closing = w.requestClose();
		await toKillStep(user);
		await user.click(
			await screen.findByRole("button", { name: "Kill all and close" }),
		);
		expect(await closing).toBe(true);
		expect(killed()).toEqual([OTHER, ID]);
	});

	it("closes the question when nothing is left to ask about, and keeps the window", async () => {
		const w = await twoTabs();
		const closing = w.requestClose();
		await windowDialog();
		movedAway(OTHER);
		movedAway(ID);
		expect(await closing).toBe(false);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("answers a question whose page goes away with no", async () => {
		const w = await twoTabs();
		const closing = w.requestClose();
		await windowDialog();
		cleanup();
		expect(await closing).toBe(false);
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("Kill session and close, about the only session, is taken back when that session is taken over", async () => {
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", state: "ended" }),
			session({ id: OTHER, name: "logs", controller: null }),
		]);
		const w = await twoTabs();
		void w.requestClose();
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		takenOver(OTHER);
		await waitFor(() =>
			expect(
				within(dialog).queryByRole("button", {
					name: "Kill session and close",
				}),
			).toBeNull(),
		);
	});

	it("the question about one tab goes away when the tab is dragged elsewhere, and kills nothing", async () => {
		const user = userEvent.setup();
		await twoTabs();
		await user.click(screen.getByRole("button", { name: "Close logs" }));
		await screen.findByRole("dialog", { name: "Close terminal" });
		movedAway(OTHER);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("the question about one tab offers no kill once another device controls it", async () => {
		const user = userEvent.setup();
		await twoTabs();
		await user.click(screen.getByRole("button", { name: "Close logs" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		expect(
			within(dialog).getByRole("button", { name: "Kill session and close" }),
		).toBeTruthy();
		takenOver(OTHER);
		await waitFor(() =>
			expect(
				within(dialog).queryByRole("button", {
					name: "Kill session and close",
				}),
			).toBeNull(),
		);
	});

	/** The query cache tells its watchers on a timer: waits until the page has drawn what was set. */
	const drawn = () => act(() => new Promise((done) => setTimeout(done, 20)));
	/** The other device lets go of `id` again. */
	const letGo = (id: string) =>
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, (list: TerminalSession[]) =>
				list.map((s) => (s.id === id ? { ...s, controller: null } : s)),
			);
		});
	const ended = (id: string) =>
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, (list: TerminalSession[]) =>
				list.map((s) => (s.id === id ? { ...s, state: "ended" } : s)),
			);
		});

	// A click may be on its way: no live change may put "Kill session and close" where "Close window" was.
	it("stays the window question when only one session is left to ask about", async () => {
		const w = await twoTabs();
		void w.requestClose();
		const dialog = await windowDialog();
		ended(OTHER);
		await waitFor(() =>
			expect(within(dialog).getByText("1 session keeps running.")).toBeTruthy(),
		);
		expect(screen.getByRole("dialog", { name: "Close this window?" })).toBe(
			dialog,
		);
		expect(buttonsOf(dialog)).toEqual(["Cancel", "Kill all…", "Close window"]);
	});

	it("goes back from Kill all when nothing can be killed any more, and does not return by itself", async () => {
		const user = userEvent.setup();
		const w = await twoTabs();
		void w.requestClose();
		await toKillStep(user);
		await screen.findByRole("dialog", { name: "Kill 2 sessions?" });
		takenOver(OTHER);
		takenOver(ID);
		await windowDialog();
		letGo(OTHER);
		letGo(ID);
		await drawn();
		expect(buttonsOf(await windowDialog())).toEqual(["Cancel", "Close window"]);
	});

	it("gains no kill button when the other device lets go of the only session", async () => {
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", state: "ended" }),
			session({ id: OTHER, name: "logs", controller: null }),
		]);
		const w = await twoTabs();
		void w.requestClose();
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		takenOver(OTHER);
		const gone = () =>
			expect(
				within(dialog).queryByRole("button", {
					name: "Kill session and close",
				}),
			).toBeNull();
		await waitFor(gone);
		letGo(OTHER);
		await drawn();
		gone();
	});

	it("gains no kill button in the question about one tab when the other device lets go", async () => {
		const user = userEvent.setup();
		await twoTabs();
		await user.click(screen.getByRole("button", { name: "Close logs" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		takenOver(OTHER);
		const gone = () =>
			expect(
				within(dialog).queryByRole("button", {
					name: "Kill session and close",
				}),
			).toBeNull();
		await waitFor(gone);
		letGo(OTHER);
		await drawn();
		gone();
	});

	it("asks with three choices, and Cancel keeps the window and the session", async () => {
		const user = userEvent.setup();
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		const socket = await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		const closing = w.requestClose();
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		expect(
			within(dialog)
				.getAllByRole("button")
				.map((b) => b.textContent)
				.filter((t) => t),
		).toEqual([
			"Cancel",
			"Leave running in the background",
			"Kill session and close",
		]);
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(await closing).toBe(false);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(socket.frames.map((f) => f.t)).not.toContain("detach");
	});

	it("Escape is a Cancel", async () => {
		const user = userEvent.setup();
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		const closing = w.requestClose();
		await screen.findByRole("dialog", { name: "Close terminal" });
		await user.keyboard("{Escape}");
		expect(await closing).toBe(false);
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("Leave running detaches this device and lets the window close, without killing", async () => {
		const user = userEvent.setup();
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		const socket = await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		const closing = w.requestClose();
		await user.click(
			await screen.findByRole("button", {
				name: "Leave running in the background",
			}),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(socket.frames.map((f) => f.t)).toContain("detach");
	});

	it("Kill session and close kills the session once and lets the window close", async () => {
		const user = userEvent.setup();
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		const closing = w.requestClose();
		await user.click(
			await screen.findByRole("button", { name: "Kill session and close" }),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill).toHaveBeenCalledTimes(1);
		expect(mocks.kill).toHaveBeenCalledWith({ id: ID });
	});

	it("keeps the dialog open with the reason when the kill fails; Cancel then keeps the window", async () => {
		const user = userEvent.setup();
		mocks.kill.mockRejectedValue(new Error("dev-box did not answer"));
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		const closing = w.requestClose();
		await user.click(
			await screen.findByRole("button", { name: "Kill session and close" }),
		);
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toBe("dev-box did not answer");
		// Still asking: the choices are back, and the window has not been told anything yet.
		const dialog = screen.getByRole("dialog", { name: "Close terminal" });
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(await closing).toBe(false);
	});

	it("shows progress while the kill runs; Cancel still works and the result is a toast", async () => {
		const user = userEvent.setup();
		let finish: (value: unknown) => void = () => {};
		mocks.kill.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		const closing = w.requestClose();
		await user.click(
			await screen.findByRole("button", { name: "Kill session and close" }),
		);
		const busy = await screen.findByRole("button", { name: "Killing…" });
		expect((busy as HTMLButtonElement).disabled).toBe(true);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(await closing).toBe(false);
		expect(screen.queryByRole("dialog")).toBeNull();
		await act(async () => finish({ ok: true }));
		expect(await screen.findByText("Killed “build”")).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(mocks.kill).toHaveBeenCalledTimes(1);
	});

	it("closing a window of silent computers offers Close sessions: off the list, no kill", async () => {
		const user = userEvent.setup();
		const answering = { state: "silent", retrySeconds: 30 } as const;
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", answering }),
			session({ id: OTHER, name: "logs", controller: null, answering }),
		]);
		mocks.remove.mockResolvedValue({ ok: true });
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		await waitFor(() =>
			expect(
				within(screen.getByTestId("title-bar")).getAllByRole("tab"),
			).toHaveLength(2),
		);
		const closing = w.requestClose();
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"This host does not answer. Closing takes the sessions off neod's list; they may still run there.",
		);
		expect(buttonsOf(dialog)).toEqual([
			"Cancel",
			"Leave running in the background",
			"Close sessions",
		]);
		await user.click(
			within(dialog).getByRole("button", { name: "Close sessions" }),
		);
		expect(await closing).toBe(true);
		expect(mocks.remove.mock.calls.map(([input]) => input)).toEqual([
			{ id: OTHER, forget: true },
			{ id: ID, forget: true },
		]);
		expect(mocks.kill).not.toHaveBeenCalled();
		await waitFor(() =>
			expect(Object.values(readTerminalWindows()).flat()).toEqual([]),
		);
	});

	it("Kill all with one computer silent kills the other, then offers to close what is left", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build" }),
			session({
				id: OTHER,
				name: "logs",
				controller: null,
				answering: { state: "silent", retrySeconds: 30 },
			}),
		]);
		mocks.kill.mockImplementation(async ({ id }) => {
			if (id === OTHER) throw new Error("logs did not answer");
			return { ok: true };
		});
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		await waitFor(() =>
			expect(
				within(screen.getByTestId("title-bar")).getAllByRole("tab"),
			).toHaveLength(2),
		);
		void w.requestClose();
		await user.click(await screen.findByRole("button", { name: "Kill all…" }));
		expect(screen.queryByRole("button", { name: /^Close session/ })).toBeNull();
		await user.click(
			screen.getByRole("button", { name: "Kill all and close" }),
		);
		expect((await screen.findByRole("alert")).textContent).toContain(
			"logs did not answer",
		);
		expect(buttonsOf(screen.getByRole("dialog"))).toEqual([
			"Cancel",
			"Leave running in the background",
			"Close session",
		]);
	});

	it("a device that only mirrors is not offered the kill; it names who controls", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([
			session({
				id: ID,
				name: "build",
				controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
			}),
		]);
		const w = guardedWindow();
		renderWorkspace({ mode: "mirror" }, w.win);
		await live("mirror");
		await waitFor(() => expect(w.guards).toHaveLength(1));
		await waitFor(() => expect(mocks.list).toHaveBeenCalled());
		const closing = w.requestClose();
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		expect(
			within(dialog).queryByRole("button", { name: "Kill session and close" }),
		).toBeNull();
		expect(
			within(dialog).getByText(/Phone · Safari controls this session/),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", {
				name: "Leave running in the background",
			}),
		);
		expect(await closing).toBe(true);
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("asks every time: nothing is remembered", async () => {
		const user = userEvent.setup();
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		for (let round = 0; round < 2; round++) {
			const closing = w.requestClose();
			await user.click(await screen.findByRole("button", { name: "Cancel" }));
			expect(await closing).toBe(false);
		}
		expect(screen.queryByRole("checkbox")).toBeNull();
	});

	it("does not ask before the terminal ever connected", async () => {
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		await socketOf();
		expect(w.guards).toHaveLength(0);
		expect(await w.requestClose()).toBe(true);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("does not ask once the session has ended", async () => {
		const w = guardedWindow();
		renderWorkspace({}, w.win);
		const socket = await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		act(() => socket.serverClose(4410));
		await screen.findByText("Session ended");
		await waitFor(() => expect(w.guards).toHaveLength(0));
		expect(await w.requestClose()).toBe(true);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("the Detach button already chose to leave it running: closing the window does not ask again", async () => {
		const user = userEvent.setup();
		const w = guardedWindow();
		w.win.close = vi.fn();
		renderWorkspace({}, w.win);
		await live();
		await waitFor(() => expect(w.guards).toHaveLength(1));
		await user.click(screen.getByRole("button", { name: "Detach" }));
		// Detach takes the tab away; the window stays until it is closed on its own.
		expect(w.win.close).not.toHaveBeenCalled();
		await waitFor(() => expect(w.guards).toHaveLength(0));
		expect(await w.requestClose()).toBe(true);
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("roles", () => {
	it("a mirror cannot type and can take over", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([
			session({
				id: ID,
				name: "build",
				controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
			}),
		]);
		renderWorkspace({ mode: "mirror" });
		const socket = await live("mirror");
		expect(screen.getByText("Mirroring Phone · Safari")).toBeTruthy();
		expect(screen_.readOnly).toBe(true);
		act(() => screen_.options?.onInput(new TextEncoder().encode("rm -rf /\r")));
		act(() => screen_.options?.onResize({ cols: 90, rows: 20 }));
		expect(socket.stdin).toEqual([]);
		expect(socket.frames.map((f) => f.t)).toEqual(["ping"]);
		await user.click(
			screen.getAllByRole("button", { name: "Take over" })[0] as HTMLElement,
		);
		expect(socket.frames.map((f) => f.t)).toContain("takeover");
	});

	it("opened with takeover, a mirror takes the session once, by itself", async () => {
		mocks.list.mockResolvedValue([
			session({
				id: ID,
				name: "build",
				controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
			}),
		]);
		renderWorkspace({ mode: "mirror", takeover: true });
		const socket = await live("mirror");
		expect(socket.frames.filter((f) => f.t === "takeover")).toHaveLength(1);
		act(() =>
			socket.serverSend(hello("controller", { session: session({ id: ID }) })),
		);
		expect(socket.frames.filter((f) => f.t === "takeover")).toHaveLength(1);
	});

	it("the takeover is a one-shot: once acted on, the address no longer carries it (a saved desktop layout would replay it)", async () => {
		mocks.list.mockResolvedValue([
			session({
				id: ID,
				name: "build",
				controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
			}),
		]);
		const router = renderWorkspace({ mode: "mirror", takeover: true });
		expect(router.state.location.href).toContain("takeover=true");
		await live("mirror");
		await waitFor(() =>
			expect(router.state.location.href).not.toContain("takeover"),
		);
		// The rest of the address stays.
		expect(router.state.location.href).toContain("keep=1");
	});

	it("a controller can step down to a mirror", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		const socket = await live();
		await user.click(screen.getByRole("button", { name: "Step down" }));
		expect(socket.frames.map((f) => f.t)).toContain("mirror");
	});

	it("says where the session moved and offers to take it back", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		const socket = await live();
		act(() => {
			socket.serverSend({ t: "moved", to: PHONE });
			socket.serverSend({
				t: "role",
				role: "mirror",
				session: session({
					controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
				}),
			});
		});
		expect(
			await screen.findByText("Session moved to Phone · Safari"),
		).toBeTruthy();
		expect(screen.queryByText("Mirroring Phone · Safari")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Take back" }));
		expect(socket.frames.map((f) => f.t)).toContain("takeover");
		act(() =>
			socket.serverSend({ t: "role", role: "controller", session: session() }),
		);
		await waitFor(() => expect(screen.queryByText(/Session moved/)).toBeNull());
	});
});

/** `access.mine` for Tailscale with the given levels (everything else full). */
function mineOn(levels: Record<string, string>) {
	return {
		network: "tailscale",
		ip: "100.101.102.103",
		levels: Object.fromEntries(
			APP_IDS.map((app) => [app, levels[app] ?? "full"]),
		),
		totpEnrolled: true,
	};
}

describe("a network that holds a terminal back", () => {
	it("attaches a session of a machine while only the host terminal is view only", async () => {
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "vm", target: "web01" }),
		]);
		mocks.accessMine.mockResolvedValue(mineOn({ hostTerminal: "view" }));
		renderWorkspace({}, undefined, true);
		await socketOf();
		expect(screen.queryByText("Terminal not allowed")).toBeNull();
	});

	it("says so and does not retry when the app is view only or hidden from this network", async () => {
		mocks.accessMine.mockResolvedValue(mineOn({ hostTerminal: "view" }));
		renderWorkspace({}, undefined, true);
		expect(await screen.findByText("Terminal not allowed")).toBeTruthy();
		expect(
			screen.getByText(
				"Host terminal is view only from Tailscale. Changes need your LAN.",
			),
		).toBeTruthy();
		expect(FakeWebSocket.instances).toHaveLength(0);
	});

	it("a dropped socket shows Reconnecting at once, even while access.mine never answers", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.accessMine.mockResolvedValue(mineOn({}));
		renderWorkspace({}, undefined, true);
		const first = await live();
		// The server (or the device's network) is gone: the refresh neither answers nor fails.
		mocks.accessMine.mockImplementation(() => new Promise(() => {}));
		act(() => first.serverClose(1006));
		expect(screen.getAllByText(/Reconnecting/).length).toBeGreaterThan(0);
		// The refresh is bounded, so the reconnect still happens on the usual backoff.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("a dropped socket keeps retrying when access.mine fails", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.accessMine.mockResolvedValue(mineOn({}));
		renderWorkspace({}, undefined, true);
		const first = await live();
		mocks.accessMine.mockRejectedValue(new Error("down"));
		act(() => first.serverClose(1006));
		expect(screen.getAllByText(/Reconnecting/).length).toBeGreaterThan(0);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(FakeWebSocket.instances).toHaveLength(2);
	});
});

describe("connection loss", () => {
	it("reconnects, resets the screen and does not replay output twice", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderWorkspace();
		const first = await live();
		act(() => first.serverBytes("$ top\r\n"));
		expect(screen_.writes).toEqual(["$ top\r\n"]);

		act(() => first.serverClose(1006));
		expect(await screen.findByText(/Retrying in 1 s/)).toBeTruthy();

		act(() => vi.advanceTimersByTime(1000));
		const second = FakeWebSocket.last;
		expect(second).not.toBe(first);
		act(() => {
			second.open();
			second.serverSend(hello());
			second.serverBytes("$ top\r\n");
		});
		expect(screen_.resets).toBe(2);
		expect(screen_.writes).toEqual(["$ top\r\n"]);
		expect(screen.queryByText(/Retrying in/)).toBeNull();
	});

	it("connects again by itself to a session that was shown as ended and runs after all", async () => {
		renderWorkspace();
		const first = await live();
		act(() => first.serverClose(TERMINAL_CLOSE.ENDED));
		const listed = (state: "running" | "ended") =>
			act(() => {
				lastQueryClient?.setQueryData(sessionsKey, [
					session({ id: ID, name: "build", state }),
				]);
			});
		listed("ended");
		expect(await screen.findByText(/its tmux session is gone/)).toBeTruthy();
		expect(FakeWebSocket.instances).toHaveLength(1);

		listed("running");
		await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
		act(() => {
			FakeWebSocket.last.open();
			FakeWebSocket.last.serverSend(hello());
		});
		await waitFor(() =>
			expect(screen.queryByText(/its tmux session is gone/)).toBeNull(),
		);
	});

	it("an attach that never says hello ends in an error after 15 s, with Try again", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderWorkspace();
		const socket = await socketOf();
		act(() => socket.open());
		act(() => vi.advanceTimersByTime(14_000));
		expect(
			screen.queryByRole("alertdialog", { name: "Cannot connect" }),
		).toBeNull();
		act(() => vi.advanceTimersByTime(1500));
		expect(
			await screen.findByRole("alertdialog", { name: "Cannot connect" }),
		).toBeTruthy();
		expect(screen.getByText(/did not answer within 15 seconds/)).toBeTruthy();
		const before = FakeWebSocket.instances.length;
		act(() => screen.getByRole("button", { name: "Try again" }).click());
		expect(FakeWebSocket.instances).toHaveLength(before + 1);
	});

	it("Try again now reconnects without waiting", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		const first = await live();
		act(() => first.serverClose(1006));
		await user.click(
			await screen.findByRole("button", { name: "Try again now" }),
		);
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("4408: a forced detach sticks and offers Reattach", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		const socket = await live();
		act(() => socket.serverClose(4408));
		await user.click(await screen.findByRole("button", { name: "Reattach" }));
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("4409: another tab took the session, offers Use here", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		const socket = await live();
		act(() => socket.serverClose(4409));
		expect(
			await screen.findByRole("alertdialog", { name: "Open in another tab" }),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Use here" }));
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("gives up after repeated failed connects and offers Try again", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderWorkspace();
		await socketOf();
		for (let i = 0; i < 7; i++) {
			act(() => FakeWebSocket.last.serverClose(1006));
			act(() => vi.advanceTimersByTime(10_000));
		}
		const retry = await screen.findByRole("button", { name: "Try again" });
		expect(
			screen.getByRole("alertdialog", { name: "Cannot connect" }),
		).toBeTruthy();
		const before = FakeWebSocket.instances.length;
		act(() => retry.click());
		expect(FakeWebSocket.instances).toHaveLength(before + 1);
	});

	it("4403 shows the reason the server gave", async () => {
		renderWorkspace();
		const socket = await socketOf();
		act(() => {
			socket.open();
			socket.serverSend({
				t: "error",
				code: "insecure_transport",
				message: "Open the terminal over HTTPS or Tailscale.",
			});
			socket.serverClose(4403);
		});
		expect(
			await screen.findByText("Open the terminal over HTTPS or Tailscale."),
		).toBeTruthy();
	});

	it("4410 says the process exited, and an exit frame gives the code", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => {
			socket.serverSend({ t: "exit", code: 2 });
			socket.serverClose(4410);
		});
		expect(await screen.findByText("Process exited (code 2)")).toBeTruthy();
	});

	it("4410 after a restart says the session ended and offers a new one in the same machine and directory", async () => {
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", state: "ended", cwd: "/srv/app" }),
		]);
		renderWorkspace();
		const socket = await socketOf();
		act(() => socket.serverClose(4410));
		expect(await screen.findByText("Session ended")).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: /Start a new session here/ })
				.getAttribute("href"),
		).toBe("/terminal/new?target=host&cwd=%2Fsrv%2Fapp");
	});

	it("4404 for a session neod knows the owner ended says that it has ended", async () => {
		renderWorkspace();
		const socket = await socketOf();
		act(() => socket.serverClose(4404, TERMINAL_GONE.killed));
		expect(await screen.findByText("This session has ended")).toBeTruthy();
	});

	it.each([
		["does not know why", "no_session"],
		["took it off the list only", TERMINAL_GONE.forgotten],
	])(
		"4404 where neod %s says only that it is not in the list",
		async (_, reason) => {
			renderWorkspace();
			const socket = await socketOf();
			act(() => socket.serverClose(4404, reason));
			expect(
				await screen.findByText("This session is no longer in the list"),
			).toBeTruthy();
			expect(screen.queryByText(/has ended|was ended/)).toBeNull();
		},
	);

	it("a session the owner ended somewhere else takes its tab with it, with no card to dismiss", async () => {
		// an earlier test of this file ended the same id from this page
		takeEndedHere(ID);
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([ID]));
		const router = renderWorkspace();
		const socket = await live();
		// ended on another device: its line closes, and the list neod pushes holds no row of it
		act(() => socket.serverClose(4410, TERMINAL_GONE.killed));
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, []);
		});
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/sessions"),
		);
		expect(screen.queryByText("Session ended")).toBeNull();
		expect(await screen.findByText(/was ended/)).toBeTruthy();
	});

	it("a session taken off the list elsewhere closes its tab and does not claim it was ended", async () => {
		// an earlier test of this file took the same id off from this page
		takeForgottenHere(ID);
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([ID]));
		const router = renderWorkspace();
		const socket = await live();
		act(() => socket.serverClose(4410, TERMINAL_GONE.forgotten));
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, []);
		});
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/sessions"),
		);
		expect(
			await screen.findByText("This session is no longer in the list."),
		).toBeTruthy();
		expect(screen.queryByText(/was ended/)).toBeNull();
	});

	it("a session that ended by itself keeps its screen and tab until the owner closes the tab", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([ID]));
		const router = renderWorkspace();
		const socket = await live();
		act(() => socket.serverClose(4410, "session ended"));
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, [
				session({ id: ID, name: "build", state: "ended" }),
			]);
		});
		expect(await screen.findByText("Session ended")).toBeTruthy();
		// a day later neod drops the row
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, []);
		});
		await act(() => new Promise((done) => setTimeout(done, 20)));
		expect(router.state.location.pathname).not.toBe("/terminal/sessions");
		expect(screen.getByText(/“build” ended/)).toBeTruthy();
		expect(screen.queryByText(/was ended|no longer in the list/)).toBeNull();
		expect(screen.getByRole("tab", { name: /build/ })).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "Close build" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/sessions"),
		);
		// nothing runs there: no question
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("keeps the last listed name of a tab whose session ended and was dropped", async () => {
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([ID]));
		renderWorkspace();
		const socket = await live();
		const listed = (over: Partial<TerminalSession>) =>
			act(() => {
				lastQueryClient?.setQueryData(sessionsKey, [
					session({ id: ID, name: "deploy", ...over }),
				]);
			});
		// renamed after this tab attached: the socket's own copy still says "build"
		listed({});
		await screen.findByRole("tab", { name: /deploy/ });
		act(() => socket.serverClose(4410, "session ended"));
		listed({ state: "ended" });
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, []);
		});
		await act(() => new Promise((done) => setTimeout(done, 20)));
		expect(screen.getByRole("tab", { name: /deploy/ })).toBeTruthy();
		expect(screen.getByText(/“deploy” ended/)).toBeTruthy();
		expect(screen.queryByText(/“build”/)).toBeNull();
	});

	it("closes the tab of an ended session at once when the owner removes it anywhere", async () => {
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([ID]));
		const router = renderWorkspace();
		const socket = await live();
		act(() => socket.serverClose(4410, "session ended"));
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, [
				session({ id: ID, name: "build", state: "ended" }),
			]);
		});
		await screen.findByText("Session ended");
		// "Remove" or "Clear all ended" in another window or on the phone
		mocks.gone.mockResolvedValue({ why: TERMINAL_GONE.removed });
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, []);
		});
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/sessions"),
		);
		expect(mocks.gone).toHaveBeenCalledWith({ id: ID });
		expect(screen.queryByText("Session ended")).toBeNull();
		// the owner did it: nothing to tell them, and above all not "was ended"
		expect(screen.queryByText(/was ended|no longer in the list/)).toBeNull();
	});

	// Whatever arrives first and however late: a window that shows an ended session the owner removed closes it.
	describe("an ended session the owner removed, in any order", () => {
		const logs = session({ id: OTHER, name: "logs", controller: null });
		const ended = session({ id: ID, name: "build", state: "ended" });
		const push = (list: TerminalSession[]) =>
			act(() => {
				lastQueryClient?.setQueryData(sessionsKey, list);
			});
		/** Another page of this browser, or this window's title bar, takes the tab out of the stored list. */
		const dropTab = () =>
			act(() => {
				updateTerminalWindows((lists) => removeTab(lists, MAIN_WINDOW, ID));
			});
		const settle = () => act(() => new Promise((done) => setTimeout(done, 30)));
		const removed = { why: TERMINAL_GONE.removed };
		function later<T>() {
			let resolve: (value: T) => void = () => {};
			const promise = new Promise<T>((done) => {
				resolve = done;
			});
			return { promise, resolve };
		}
		const at = (router: ReturnType<typeof renderWorkspace>, path: string) =>
			waitFor(() => expect(router.state.location.pathname).toBe(path), {
				timeout: 4000,
			});
		async function shown() {
			localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER, ID]));
			const router = renderWorkspace();
			const socket = await live();
			act(() => socket.serverClose(4410, "session ended"));
			push([logs, ended]);
			await screen.findByText("Session ended");
			return router;
		}

		it("the tab leaves the stored list before neod has answered", async () => {
			const router = await shown();
			const answer = later<{ why: string }>();
			mocks.gone.mockReturnValue(answer.promise);
			push([logs]);
			// the page has seen that the row is gone and has asked; only then does the other page drop the tab
			await waitFor(() => expect(mocks.gone).toHaveBeenCalled());
			dropTab();
			await act(async () => answer.resolve(removed));
			await at(router, `/terminal/${OTHER}`);
		});

		it("the tab leaves the stored list before this page has the new list", async () => {
			const router = await shown();
			mocks.gone.mockResolvedValue(removed);
			dropTab();
			push([logs]);
			await at(router, `/terminal/${OTHER}`);
		});

		it("the question fails once, as over a bad line", async () => {
			const router = await shown();
			mocks.gone
				.mockRejectedValueOnce(new Error("fetch failed"))
				.mockResolvedValue(removed);
			push([logs]);
			await at(router, `/terminal/${OTHER}`);
		});

		/** A list that could not be read: the socket does not wait for it, and the first one comes later. */
		const listFails = () =>
			mocks.list.mockRejectedValue(new Error("fetch failed"));

		it("the list arrives for the first time after the row is gone", async () => {
			listFails();
			mocks.gone.mockResolvedValue(removed);
			const router = renderWorkspace();
			const socket = await socketOf();
			act(() => socket.serverClose(4410, "session ended"));
			push([logs]);
			await at(router, "/terminal/sessions");
		});

		it("the socket had let go before the session ended", async () => {
			localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER, ID]));
			const router = renderWorkspace();
			const socket = await live();
			act(() => socket.serverClose(4408, "detached"));
			push([logs, ended]);
			await settle();
			mocks.gone.mockResolvedValue(removed);
			push([logs]);
			await at(router, `/terminal/${OTHER}`);
		});

		it("the page's own reconnect finds the row gone before any list had it", async () => {
			listFails();
			const router = renderWorkspace();
			const socket = await live();
			act(() => socket.serverClose(1006));
			await waitFor(() => expect(FakeWebSocket.last).not.toBe(socket), {
				timeout: 4000,
			});
			act(() => {
				FakeWebSocket.last.open();
				FakeWebSocket.last.serverClose(4404, TERMINAL_GONE.removed);
			});
			push([logs]);
			await at(router, "/terminal/sessions");
		});

		it("never one that went after its day, also when no list ever had it", async () => {
			listFails();
			const router = renderWorkspace();
			const socket = await socketOf();
			act(() => socket.serverClose(4410, "session ended"));
			push([logs]);
			await waitFor(() => expect(mocks.gone).toHaveBeenCalled());
			await settle();
			expect(router.state.location.pathname).toBe("/");
			expect(screen.getByText("Session ended")).toBeTruthy();
		});

		it("never a running one, also when the list does not hold it", async () => {
			mocks.list.mockResolvedValue([logs]);
			mocks.gone.mockResolvedValue(removed);
			const router = renderWorkspace();
			await live();
			await settle();
			expect(router.state.location.pathname).toBe("/");
			expect(mocks.gone).not.toHaveBeenCalled();
		});
	});

	it("asks nothing about Claude Code over a connection a shell is refused on", async () => {
		mocks.accessMine.mockResolvedValue({
			...mineOn({}),
			shellTransport: false,
		});
		renderWorkspace({}, undefined, true);
		await screen.findByRole("tab", { name: /build/ });
		await act(() => new Promise((done) => setTimeout(done, 50)));
		expect(mocks.claudeProbe).not.toHaveBeenCalled();
	});
});

describe("tabs and toolbar", () => {
	it("lists the open sessions, offers + and opens another tab", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace();
		await live();
		const tabs = await screen.findAllByRole("tab");
		expect(tabs.map((t) => t.textContent)).toEqual(["logs", "build"]);
		expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
		expect(
			within(tabs[1] as HTMLElement)
				.getByRole("img")
				.getAttribute("aria-label"),
		).toBe("Running: controlling here");
		expect(screen.getByRole("button", { name: "New session" })).toBeTruthy();
		await user.click(tabs[0] as HTMLElement);
		expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`);
	});

	it("closing the current tab asks; leaving it running detaches and moves to the next one", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace();
		const socket = await live();
		await user.click(
			await screen.findByRole("button", { name: "Close build" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		expect(socket.frames.map((f) => f.t)).not.toContain("detach");
		await user.click(
			within(dialog).getByRole("button", {
				name: "Leave running in the background",
			}),
		);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(socket.frames.map((f) => f.t)).toContain("detach");
		expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`);
		expect(
			JSON.parse(localStorage.getItem("neo-terminal-tabs") ?? "[]"),
		).toEqual([OTHER]);
	});

	it("kills the session from the tab's close question, then closes the tab", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace();
		await live();
		await user.click(
			await screen.findByRole("button", { name: "Close build" }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Kill session and close",
			}),
		);
		expect(mocks.kill).toHaveBeenCalledWith({ id: ID });
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
		);
		expect(
			JSON.parse(localStorage.getItem("neo-terminal-tabs") ?? "[]"),
		).toEqual([OTHER]);
	});

	it("Cancel keeps the tab and the session", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		const router = renderWorkspace();
		const socket = await live();
		await user.click(
			await screen.findByRole("button", { name: "Close build" }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Cancel",
			}),
		);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(socket.frames.map((f) => f.t)).not.toContain("detach");
		expect(router.state.location.pathname).toBe("/");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.getAllByRole("tab")).toHaveLength(2);
	});

	it("a tab whose session has ended closes without asking", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build" }),
			session({ id: OTHER, name: "logs", state: "ended", controller: null }),
		]);
		renderWorkspace();
		await live();
		await user.click(await screen.findByRole("button", { name: "Close logs" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(mocks.kill).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
	});

	it("does not ask again after a choice: the next close asks again", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER]));
		renderWorkspace();
		await live();
		await user.click(await screen.findByRole("button", { name: "Close logs" }));
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Cancel",
			}),
		);
		await user.click(screen.getByRole("button", { name: "Close logs" }));
		expect(
			await screen.findByRole("dialog", { name: "Close terminal" }),
		).toBeTruthy();
		expect(screen.queryByRole("checkbox")).toBeNull();
	});

	it("changes the font size and saves it", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		await live();
		await user.click(
			await screen.findByRole("button", { name: "Larger text" }),
		);
		expect(screen_.font).toBe(15);
		expect(mocks.settingsSet).toHaveBeenCalledWith({ fontSize: 15 });
	});

	it("auto scheme follows the theme, a named scheme does not", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-theme", "light");
		renderWorkspace();
		await live();
		await waitFor(() => expect(screen_.scheme?.label).toBe("neod light"));
		await user.click(screen.getByRole("button", { name: "Colour scheme" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /Solarized dark/ }),
		);
		expect(mocks.settingsSet).toHaveBeenCalledWith({ scheme: "solarized" });
		await waitFor(() => expect(screen_.scheme?.label).toBe("Solarized dark"));
	});

	it("One Dark Darker is in the colour scheme menu and saved by its id", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		await live();
		await user.click(screen.getByRole("button", { name: "Colour scheme" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /One Dark Darker/ }),
		);
		expect(mocks.settingsSet).toHaveBeenCalledWith({
			scheme: "one-dark-darker",
		});
		await waitFor(() => expect(screen_.scheme?.label).toBe("One Dark Darker"));
		expect(screen_.scheme?.theme.background).toBe("#23272e");
	});

	it("starts with this browser's renderer choice", async () => {
		localStorage.setItem("neo.terminal.renderer", "standard");
		renderWorkspace();
		await live();
		expect(screen_.options?.renderer).toBe("standard");
	});

	it("switches the renderer from the toolbar, for this browser only", async () => {
		const user = userEvent.setup();
		renderWorkspace();
		await live();
		expect(screen_.options?.renderer).toBe("auto");
		await user.click(screen.getByRole("button", { name: "Renderer" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /Standard \(no GPU\)/ }),
		);
		await waitFor(() => expect(screen_.renderers.at(-1)).toBe("standard"));
		expect(localStorage.getItem("neo.terminal.renderer")).toBe("standard");
		// not a shared terminal setting
		expect(mocks.settingsSet).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Renderer" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /Auto \(GPU\)/ }),
		);
		await waitFor(() => expect(screen_.renderers.at(-1)).toBe("auto"));
	});

	it("links to the history of the session", async () => {
		renderWorkspace();
		await live();
		expect(
			screen.getByRole("link", { name: "History" }).getAttribute("href"),
		).toBe(`/terminal/${ID}?history=true`);
	});
});

/** Dispatches a touch event with plain touch points (jsdom has no Touch constructor). */
function touch(type: "touchstart" | "touchmove", x: number, y: number) {
	const stage = document.querySelector(".trm-stage");
	if (!stage) throw new Error("no terminal stage");
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "touches", {
		value: [{ clientX: x, clientY: y }],
	});
	act(() => {
		stage.dispatchEvent(event);
	});
}

function setVisibility(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => state,
	});
	act(() => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
}

describe("a target that is slow or does not answer", () => {
	const push = (answering?: TerminalSession["answering"]) =>
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, [
				session({ id: ID, name: "build", ...(answering ? { answering } : {}) }),
			]);
		});

	it.each([
		["the status line", true],
		["the phone's status line", false],
	])(
		"is tagged in %s, with the sentence for a screen reader, until it answers",
		async (_where, desktop) => {
			mockViewport(desktop);
			renderWorkspace();
			await live();
			// "Connected" is about the way to neod only: it gives way to the tag, which would contradict it
			expect(screen.queryAllByText(/^Connected/)).not.toHaveLength(0);
			push({ state: "slow", seconds: 7 });
			const tag = await screen.findByText("Slow to respond");
			expect(screen.queryAllByText(/^Connected/)).toHaveLength(0);
			const status = tag.closest("output");
			expect(status?.textContent).toContain(
				"This host is responding very slowly. It may be under heavy load. Your sessions are kept.",
			);
			// the seconds change with every look; read out, they would repeat the whole tag each time
			expect(status?.querySelector(".sr-only")?.textContent).not.toMatch(/\d/);

			push({ state: "silent", retrySeconds: 30 });
			expect(await screen.findByText("Not responding · retrying")).toBeTruthy();
			expect(screen.queryByText(/session ended|process exited/i)).toBeNull();

			push();
			await waitFor(() => expect(status?.textContent).toBe(""));
			expect(screen.queryAllByText(/^Connected/)).not.toHaveLength(0);
		},
	);

	it("is called by the machine's name", async () => {
		mocks.targets.mockResolvedValue([HOST_TARGET, vmTarget("available")]);
		mocks.list.mockResolvedValue([
			session({
				id: ID,
				target: "vm-web",
				answering: { state: "silent", retrySeconds: 30 },
			}),
		]);
		renderWorkspace();
		expect(
			await screen.findByText(/vm-web is not responding right now/),
		).toBeTruthy();
	});

	it.each([
		["the status line", true],
		["the phone's status line", false],
	])("names the box that is away instead, in %s", async (_where, desktop) => {
		mockViewport(desktop);
		mocks.targets.mockResolvedValue([
			HOST_TARGET,
			{ ...vmTarget("available"), away: "box-2" },
		]);
		mocks.list.mockResolvedValue([
			session({
				id: ID,
				target: "vm-web",
				answering: { state: "silent", retrySeconds: 30 },
			}),
		]);
		renderWorkspace();
		const tag = await screen.findByText("box-2 is away", {
			selector: "output *",
		});
		const status = tag.closest("output");
		expect(status?.textContent).toBe("box-2 is away. Your sessions are kept.");
	});
});

describe("phone layout", () => {
	it("shows the phone header and key bar, not the tab strip, below 720 px", async () => {
		mockViewport(false);
		renderWorkspace();
		await live();
		expect(screen.queryByRole("tablist")).toBeNull();
		expect(
			screen.getByRole("button", { name: /^Switch session/ }),
		).toBeTruthy();
		expect(screen.getByRole("group", { name: "Terminal keys" })).toBeTruthy();
	});

	const RARER = ["Files", "Attach file", "Clipboard history", "History"];
	const header = () => document.querySelector(".trm-ph") as HTMLElement;

	it("gives the name the room: the rarer actions are in one More menu, Detach stays outside it", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderWorkspace();
		await live();
		expect(
			within(header()).getByRole("button", { name: "Detach" }),
		).toBeTruthy();
		for (const name of RARER)
			expect(within(header()).queryByRole("button", { name }), name).toBeNull();
		const more = within(header()).getByRole("button", { name: "More" });
		expect(more.querySelector("svg")).not.toBeNull();
		await user.click(more);
		const sheet = await screen.findByRole("dialog", { name: "More" });
		for (const name of RARER) {
			const entry = within(sheet).getByRole("button", { name });
			expect(entry.querySelector("svg"), name).not.toBeNull();
		}
		expect(within(sheet).queryByRole("button", { name: "Detach" })).toBeNull();
	});

	it("opens the file picker from the More menu, within the tap", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderWorkspace();
		await live();
		const picker = within(header()).getByTestId("attach-input");
		const opened = vi.fn();
		picker.addEventListener("click", opened);
		await user.click(await fromMore(user, "Attach file"));
		expect(opened).toHaveBeenCalledTimes(1);
	});

	it("says the session's whole name on the button that opens the sheet of open sessions", async () => {
		mockViewport(false);
		const name = "nightly backup of the photo library";
		mocks.list.mockResolvedValue([session({ id: ID, name, named: true })]);
		renderWorkspace();
		await live();
		expect(
			await screen.findByRole("button", { name: `Switch session: ${name}` }),
		).toBeTruthy();
	});

	it("moves Detach into the More menu where the Chat and Terminal switch needs the room", async () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		mockViewport(false);
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		const user = userEvent.setup();
		renderWorkspace();
		await live();
		const view = await screen.findByRole("group", { name: "View" });
		// the two halves are pictures here, named all the same
		for (const name of ["Chat", "Terminal"])
			expect(
				within(view).getByRole("button", { name }).querySelector("svg"),
				name,
			).not.toBeNull();
		expect(
			within(header()).queryByRole("button", { name: "Detach" }),
		).toBeNull();
		await user.click(within(header()).getByRole("button", { name: "More" }));
		const sheet = await screen.findByRole("dialog", { name: "More" });
		expect(within(sheet).getByRole("button", { name: "Detach" })).toBeTruthy();
	});

	it("switches to the desktop layout at 720 px and back", async () => {
		const viewport = mockViewport(false);
		renderWorkspace();
		await live();
		expect(screen.queryByRole("tablist")).toBeNull();
		viewport.setDesktop(true);
		expect(
			await screen.findByRole("tablist", { name: "Open sessions" }),
		).toBeTruthy();
		expect(screen.queryByRole("group", { name: "Terminal keys" })).toBeNull();
		viewport.setDesktop(false);
		await waitFor(() => expect(screen.queryByRole("tablist")).toBeNull());
	});

	it("sends the key bar's bytes when this device controls the session", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderWorkspace();
		const socket = await live();
		await user.click(screen.getByRole("button", { name: "Escape" }));
		await user.click(screen.getByRole("button", { name: "Ctrl" }));
		await user.click(screen.getByRole("button", { name: "Left arrow" }));
		expect(socket.stdin).toEqual(["\x1b", "\x1b[1;5D"]);
	});

	it("applies an armed Ctrl to the next character typed on the soft keyboard, then clears it", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderWorkspace();
		const socket = await live();
		const ctrl = screen.getByRole("button", { name: "Ctrl" });
		await user.click(ctrl);
		act(() => screen_.options?.onInput(new TextEncoder().encode("c")));
		act(() => screen_.options?.onInput(new TextEncoder().encode("c")));
		expect(socket.stdin).toEqual(["\x03", "c"]);
		expect(ctrl.getAttribute("aria-pressed")).toBe("false");
	});

	it("applies an armed Alt as an ESC prefix and leaves pastes alone", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderWorkspace();
		const socket = await live();
		const alt = screen.getByRole("button", { name: "Alt" });
		await user.click(alt);
		act(() => screen_.options?.onInput(new TextEncoder().encode("hello")));
		expect(alt.getAttribute("aria-pressed")).toBe("true");
		act(() => screen_.options?.onInput(new TextEncoder().encode("b")));
		expect(socket.stdin).toEqual(["hello", "\x1bb"]);
		expect(alt.getAttribute("aria-pressed")).toBe("false");
	});

	it("disables the key bar for a mirror", async () => {
		mockViewport(false);
		renderWorkspace();
		await live("mirror");
		expect(
			(screen.getByRole("button", { name: "Escape" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("switches session from the sheet", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		const router = renderWorkspace();
		await live();
		await user.click(screen.getByRole("button", { name: /^Switch session/ }));
		const sheet = await screen.findByRole("dialog", { name: "Sessions" });
		await user.click(within(sheet).getByRole("button", { name: /logs/ }));
		expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`);
	});

	it("opens the history from the header", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		const router = renderWorkspace();
		await live();
		await user.click(await fromMore(user, "History"));
		expect(router.state.location.href).toBe(`/terminal/${ID}?history=true`);
	});

	it("a downward swipe on the terminal opens the history", async () => {
		mockViewport(false);
		const router = renderWorkspace();
		await live();
		touch("touchstart", 100, 100);
		touch("touchmove", 104, 130);
		expect(router.state.location.href).toBe("/");
		touch("touchmove", 104, 220);
		expect(router.state.location.href).toBe(`/terminal/${ID}?history=true`);
	});

	it("a sideways drag does not open the history", async () => {
		mockViewport(false);
		const router = renderWorkspace();
		await live();
		touch("touchstart", 100, 100);
		touch("touchmove", 260, 170);
		expect(router.state.location.href).toBe("/");
	});

	it("reconnects at once when the phone wakes with the socket down", async () => {
		mockViewport(false);
		renderWorkspace();
		const first = await live();
		act(() => first.serverClose(1006));
		setVisibility("hidden");
		setVisibility("visible");
		expect(FakeWebSocket.instances).toHaveLength(2);
		setVisibility("visible");
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("replaces a live socket that was away for a while, and keeps a brief one", async () => {
		mockViewport(false);
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		renderWorkspace();
		await live();
		setVisibility("hidden");
		now.mockReturnValue(4_000);
		setVisibility("visible");
		expect(FakeWebSocket.instances).toHaveLength(1);
		setVisibility("hidden");
		now.mockReturnValue(30_000);
		setVisibility("visible");
		expect(FakeWebSocket.instances).toHaveLength(2);
		now.mockRestore();
	});
});

describe("routes", () => {
	it("4401 re-checks the sign-in and the lock screen covers the terminal", async () => {
		mocks.me
			.mockResolvedValueOnce({ csrfToken: "csrf" })
			.mockResolvedValue(null);
		const router = renderApp(`/terminal/${ID}`);
		const socket = await live();
		act(() => socket.serverClose(4401));
		expect(
			await screen.findByRole("dialog", { name: "Signed out" }),
		).toBeTruthy();
		expect(router.state.location.pathname).toBe(`/terminal/${ID}`);
	});

	it("/terminal opens the session used last", async () => {
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([ID, OTHER]));
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build" }),
			session({ id: OTHER, name: "logs" }),
		]);
		const router = renderApp("/terminal");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
		);
	});

	it("/terminal falls back to the first running session", async () => {
		const router = renderApp("/terminal");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${ID}`),
		);
	});

	it("/terminal without sessions invites to start one", async () => {
		mocks.list.mockResolvedValue([]);
		renderApp("/terminal");
		expect(await screen.findByText("No sessions yet")).toBeTruthy();
		// The invitation, and the Terminal window's own New session entry: both lead to the new-session screen.
		const links = screen.getAllByRole("link", { name: /New session/ });
		expect(links.length).toBeGreaterThan(0);
		for (const link of links)
			expect(link.getAttribute("href")).toBe("/terminal/new");
	});

	it("an id that cannot be a session is not connected to", async () => {
		renderApp("/terminal/..%2Fadmin");
		expect(await screen.findByText("Session not found")).toBeTruthy();
		expect(FakeWebSocket.instances).toHaveLength(0);
	});
});

describe("the Files button", () => {
	const filesButton = () => screen.findByRole("button", { name: "Files" });
	const FILES_HOST = `/files?path=${encodeURIComponent("/home/user")}&session=${ID}`;

	it("opens the Files app at the session's folder, for a session on the host, and keeps no panel of its own", async () => {
		const user = userEvent.setup();
		const router = renderWorkspace();
		await live();
		expect(screen.queryByRole("complementary", { name: "Files" })).toBeNull();
		const button = await filesButton();
		// it is a button that opens an app, not a switch for a panel
		expect(button.getAttribute("aria-pressed")).toBeNull();
		await user.click(button);
		await waitFor(() => expect(router.state.location.href).toBe(FILES_HOST));
		// the terminal is still there and still attached; nothing is drawn beside it
		expect(document.querySelector(".trm-xt")).toBeTruthy();
		expect(screen.queryByRole("complementary", { name: "Files" })).toBeNull();
		expect(localStorage.getItem("neo.terminal.files")).toBeNull();
	});

	it("through the address a session page is loaded at, the button reaches the Files app at the session's folder", async () => {
		const user = userEvent.setup();
		const router = renderApp(`/terminal/${ID}`);
		await live();
		await user.click(await filesButton());
		// the desktop opens it as a window of its own, which adds the window's instance
		await waitFor(() =>
			expect(router.state.location.href).toMatch(
				new RegExp(`^${FILES_HOST.replace("?", "\\?")}&instance=[a-z0-9]+$`),
			),
		);
		const browser = await screen.findByTestId("files-browser");
		expect(browser.getAttribute("data-path")).toBe("/home/user");
		expect(screen.queryByText("Not Found")).toBeNull();
	});

	it("is a window of its own now: no resize handle for a panel is left on the terminal page", async () => {
		localStorage.setItem(
			"neo.terminal.files",
			JSON.stringify({ open: true, width: 400 }),
		);
		renderWorkspace();
		await live();
		await filesButton();
		expect(
			screen.queryByRole("separator", { name: "Resize the files panel" }),
		).toBeNull();
		expect(screen.queryByRole("complementary", { name: "Files" })).toBeNull();
	});

	it("'Open this folder in the terminal' of the Files app types cd into the session, quoted, when this device controls it", async () => {
		renderWorkspace();
		const socket = await live();
		await waitFor(() => expect(terminalCdOf(ID)).toBeDefined());
		act(() => terminalCdOf(ID)?.("/srv/it's $(here)"));
		// Ctrl-E (end of line) and Ctrl-U (kill to the start) first clear a half-typed command line, then the quoted cd
		expect(socket.stdin).toContain("\u0005\u0015cd '/srv/it'\\''s $(here)'\r");
	});

	it.each([
		["a newline", "/srv/a\nrm -rf x"],
		["an escape sequence", "/srv/a\u001b[2Jb"],
		["an interrupt", "/srv/a\u0003b"],
	])(
		"types nothing for a folder with %s, and says so",
		async (_name, folder) => {
			renderWorkspace();
			const socket = await live();
			await waitFor(() => expect(terminalCdOf(ID)).toBeDefined());
			act(() => terminalCdOf(ID)?.(folder));
			expect(socket.stdin).not.toContain("cd ");
			expect(
				await screen.findByText("That folder's name has control characters"),
			).toBeTruthy();
		},
	);

	it("gives the Files app no way to type into a session this device only watches", async () => {
		renderWorkspace();
		await live("mirror");
		await filesButton();
		expect(terminalCdOf(ID)).toBeUndefined();
	});

	it("takes the terminal's hold off the Files app when the terminal closes", async () => {
		renderWorkspace();
		await live();
		await waitFor(() => expect(terminalCdOf(ID)).toBeDefined());
		cleanup();
		expect(terminalCdOf(ID)).toBeUndefined();
	});

	it("never asks about files when the terminal page is left: the Files app keeps its own unsaved text", async () => {
		const router = renderWorkspace();
		await live();
		await filesButton();
		await act(async () => {
			void router.navigate({ to: "/elsewhere" } as never);
		});
		expect(
			screen.queryByRole("dialog", { name: "Discard unsaved changes?" }),
		).toBeNull();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/elsewhere"),
		);
	});

	it("in a desktop window, closing the window is not held back by files", async () => {
		const win: WindowApi = {
			id: "w1",
			key: `terminal:${ID}`,
			focused: true,
			close: vi.fn(),
			setTitle: vi.fn(),
			setBadge: vi.fn(),
			setChromeless: vi.fn(),
			setKeyboardCapture: vi.fn(),
			setCloseGuard: vi.fn(),
			toggleFullscreen: vi.fn(),
		};
		renderWorkspace({}, win);
		await live();
		await filesButton();
		expect(win.setCloseGuard).not.toHaveBeenCalledWith(
			expect.stringContaining("unsaved"),
		);
	});

	describe("for a session in a machine", () => {
		const onMachine = (targets: unknown) => {
			mocks.list.mockResolvedValue([
				session({ id: ID, name: "build", target: "vm-web", cwd: "/home/dev" }),
			]);
			mocks.targets.mockImplementation(async () => {
				if (targets instanceof Error) throw targets;
				return targets;
			});
		};
		const isOff = (button: HTMLElement) =>
			button.getAttribute("aria-disabled") === "true";
		const REMOTE = `/files?target=vm-web&path=${encodeURIComponent("/home/dev")}&session=${ID}`;

		it("is offered when the machine is a usable terminal target, and opens that machine's files at the session's folder, through the session", async () => {
			onMachine([HOST_TARGET, vmTarget("available")]);
			const user = userEvent.setup();
			const router = renderWorkspace();
			await live();
			const button = await filesButton();
			await waitFor(() => expect(isOff(button)).toBe(false));
			await user.hover(button);
			expect((await screen.findByRole("tooltip")).textContent).toBe(
				"Files in the machine vm-web",
			);
			await user.click(button);
			// the machine comes with the session id, which is how the server finds it and knows who controls it
			await waitFor(() => expect(router.state.location.href).toBe(REMOTE));
		});

		it("opens the same remote view for a device that only watches (the Files app decides what a watcher may do)", async () => {
			onMachine([HOST_TARGET, vmTarget("available")]);
			const user = userEvent.setup();
			const router = renderWorkspace();
			await live("mirror");
			const button = await filesButton();
			await waitFor(() => expect(isOff(button)).toBe(false));
			await user.click(button);
			await waitFor(() => expect(router.state.location.href).toBe(REMOTE));
		});

		it.each([
			["stopped", [HOST_TARGET, vmTarget("stopped")], "vm-web is not running"],
			[
				"unreachable",
				[HOST_TARGET, vmTarget("unreachable")],
				"vm-web is not reachable",
			],
			[
				"not set up for terminal access, or terminal.vms off",
				[HOST_TARGET],
				"Terminal access is not set up for vm-web",
			],
		])(
			"stays off with the reason when the machine is %s",
			async (_why, targets, reason) => {
				onMachine(targets);
				const user = userEvent.setup();
				const router = renderWorkspace();
				await live();
				const button = await filesButton();
				await waitFor(() => expect(isOff(button)).toBe(true));
				await user.hover(button);
				expect((await screen.findByRole("tooltip")).textContent).toContain(
					reason,
				);
				// off: a click opens nothing
				await user.click(button);
				expect(router.state.location.href).toBe("/");
			},
		);

		it("stays off, and says so, when the machines cannot be listed (fail closed)", async () => {
			onMachine(new Error("network down"));
			renderWorkspace();
			await live();
			const button = await filesButton();
			await waitFor(() => expect(isOff(button)).toBe(true));
			await userEvent.setup().hover(button);
			expect((await screen.findByRole("tooltip")).textContent).toContain(
				"Could not check whether vm-web is reachable",
			);
		});

		it("is checked before it is offered: off while the list is on its way", async () => {
			mocks.list.mockResolvedValue([
				session({ id: ID, name: "build", target: "vm-web" }),
			]);
			mocks.targets.mockReturnValue(new Promise(() => {}));
			renderWorkspace();
			await live();
			expect(isOff(await filesButton())).toBe(true);
		});

		it("goes off when the machine drops out", async () => {
			onMachine([HOST_TARGET, vmTarget("available")]);
			renderWorkspace();
			await live();
			await waitFor(async () => expect(isOff(await filesButton())).toBe(false));
			const asked = mocks.targets.mock.calls.length;
			// the machine is gone the next time the list is asked
			onMachine([HOST_TARGET, vmTarget("unreachable")]);
			await act(async () => {
				await lastQueryClient?.invalidateQueries({ queryKey: targetsKey });
			});
			await waitFor(() =>
				expect(mocks.targets.mock.calls.length).toBeGreaterThan(asked),
			);
			await waitFor(async () => expect(isOff(await filesButton())).toBe(true));
		});

		it("is no different for a session on the host: it does not wait for the list of targets", async () => {
			// the list is asked for the tab's colour; the button must not hang on its answer
			mocks.targets.mockReturnValue(new Promise(() => {}));
			const user = userEvent.setup();
			const router = renderWorkspace();
			await live();
			const button = await filesButton();
			expect(isOff(button)).toBe(false);
			await user.click(button);
			await waitFor(() => expect(router.state.location.href).toBe(FILES_HOST));
		});

		it("passes axe with the button off", async () => {
			onMachine([HOST_TARGET, vmTarget("stopped")]);
			renderWorkspace();
			await live();
			const button = await filesButton();
			await waitFor(() => expect(isOff(button)).toBe(true));
			expect(
				(await axe(button.closest(".trm-tools") as HTMLElement)).violations,
			).toEqual([]);
		});
	});

	describe("on the phone", () => {
		it("is in the header's More menu and opens the Files app at the session's folder", async () => {
			mockViewport(false);
			const user = userEvent.setup();
			const router = renderWorkspace();
			await live();
			const button = await fromMore(user, "Files");
			expect(button.querySelector("svg")).not.toBeNull();
			await user.click(button);
			await waitFor(() => expect(router.state.location.href).toBe(FILES_HOST));
		});

		it("opens the machine's files for a session on a machine, and is off with the reason when it cannot be reached", async () => {
			mockViewport(false);
			mocks.list.mockResolvedValue([
				session({ id: ID, name: "build", target: "vm-web", cwd: "/home/dev" }),
			]);
			mocks.targets.mockResolvedValue([HOST_TARGET, vmTarget("stopped")]);
			const router = renderWorkspace();
			await live();
			const user = userEvent.setup();
			const button = await fromMore(user, "Files");
			// the reason stands under the entry
			await waitFor(() =>
				expect(
					screen.getByRole("dialog", { name: "More" }).textContent,
				).toContain("vm-web is not running"),
			);
			const entry = within(
				screen.getByRole("dialog", { name: "More" }),
			).getByRole<HTMLButtonElement>("button", { name: "Files" });
			expect(entry.disabled).toBe(true);
			await user.click(button);
			expect(router.state.location.href).toBe("/");
		});
	});
});

describe("clipboard", () => {
	const entry = (id: number, text: string) => ({
		id,
		at: 1_800_000_000_000 + id * 1000,
		bytes: new TextEncoder().encode(text).length,
		text,
	});
	let writeText: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
		// Pending: what the panel shows is what the frames brought, unless a test says otherwise.
		mocks.clipList.mockReturnValue(new Promise(() => {}));
		mocks.clipClear.mockResolvedValue({ ok: true });
	});

	it("the controller's browser puts a new copy on the clipboard and says so", async () => {
		renderWorkspace();
		const socket = await live();
		act(() =>
			socket.serverSend({ t: "clipboard", entry: entry(1, "from claude") }),
		);
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("from claude"));
		expect(await screen.findByText("Copied to your clipboard")).toBeTruthy();
		// The text itself is not put in the toast.
		expect(screen.queryByText(/from claude/)).toBeNull();
	});

	it("when the browser refuses, a toast offers a Copy button that tries again on the click", async () => {
		writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
		renderWorkspace();
		const socket = await live();
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, "later") }));
		expect(await screen.findByText("Copied in the terminal")).toBeTruthy();
		expect(screen.getByText(/did not allow copying by itself/)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Copy" }));
		await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
		expect(writeText).toHaveBeenLastCalledWith("later");
	});

	it("a mirror never writes to the clipboard by itself, it gets the toast", async () => {
		renderWorkspace({ mode: "mirror" });
		const socket = await live("mirror");
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, "theirs") }));
		expect(await screen.findByText("Copied in the terminal")).toBeTruthy();
		expect(writeText).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Copy" }));
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("theirs"));
	});

	it("the history that comes with the hello is kept but copies nothing", async () => {
		renderWorkspace();
		const socket = await live();
		act(() =>
			socket.serverSend({
				t: "clipboard-history",
				history: {
					entries: [entry(1, "old one"), entry(2, "old two")],
					dropped: 0,
				},
			}),
		);
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		expect(await screen.findByText("old two")).toBeTruthy();
		expect(writeText).not.toHaveBeenCalled();
	});

	it("opening the panel refreshes the list from the server", async () => {
		mocks.clipList.mockResolvedValue({
			entries: [entry(7, "missed while away")],
			dropped: 0,
		});
		renderWorkspace();
		await live();
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		expect(await screen.findByText("missed while away")).toBeTruthy();
		expect(mocks.clipList).toHaveBeenCalledWith({ id: ID });
	});

	it("the panel lists newest first and copies an entry on click", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => {
			socket.serverSend({ t: "clipboard", entry: entry(1, "first") });
			socket.serverSend({ t: "clipboard", entry: entry(2, "second") });
		});
		writeText.mockClear();
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		const items = within(dialog).getAllByRole("listitem");
		expect(items.map((li) => li.querySelector("pre")?.textContent)).toEqual([
			"second",
			"first",
		]);
		await userEvent.click(
			within(items[1] as HTMLElement).getByRole("button", { name: /^Copy/ }),
		);
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("first"));
		expect(await within(dialog).findByText("Copied")).toBeTruthy();
	});

	it("shows entries as text, never as markup", async () => {
		renderWorkspace();
		const socket = await live();
		const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, hostile) }));
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(hostile)).toBeTruthy();
		expect(dialog.querySelector("img, script")).toBeNull();
	});

	it("collapses a long entry and expands it on request", async () => {
		renderWorkspace();
		const socket = await live();
		const long = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, long) }));
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		const more = within(dialog).getByRole("button", { name: "Show more" });
		expect(dialog.querySelector("pre.is-collapsed")).not.toBeNull();
		await userEvent.click(more);
		expect(dialog.querySelector("pre.is-collapsed")).toBeNull();
		expect(
			within(dialog).getByRole("button", { name: "Show less" }),
		).toBeTruthy();
	});

	it("Clear history asks the server and empties the list; another device's clear does too", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, "gone") }));
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Clear history" }),
		);
		await waitFor(() =>
			expect(mocks.clipClear).toHaveBeenCalledWith({ id: ID }),
		);
		await waitFor(() => expect(within(dialog).queryByText("gone")).toBeNull());
		expect(within(dialog).getByText(/Nothing copied yet/)).toBeTruthy();

		act(() => socket.serverSend({ t: "clipboard", entry: entry(2, "again") }));
		expect(await within(dialog).findByText("again")).toBeTruthy();
		act(() => socket.serverSend({ t: "clipboard-cleared" }));
		await waitFor(() => expect(within(dialog).queryByText("again")).toBeNull());
	});

	it("a reconnect replaces the list with the server's", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, "stale") }));
		act(() =>
			socket.serverSend({
				t: "clipboard-history",
				history: { entries: [entry(5, "fresh")], dropped: 2 },
			}),
		);
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText("stale")).toBeNull();
		expect(within(dialog).getByText("fresh")).toBeTruthy();
		expect(within(dialog).getByText(/2 copies were skipped/)).toBeTruthy();
	});

	it("the same text copied again later writes the clipboard again and moves the entry to the new time", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, "again") }));
		await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
		act(() =>
			socket.serverSend({
				t: "clipboard",
				entry: { ...entry(1, "again"), at: 1_800_000_500_000 },
			}),
		);
		await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getAllByRole("listitem")).toHaveLength(1);
	});

	it("a copy pushed while the panel's refresh is on its way is not lost", async () => {
		let answer: (value: unknown) => void = () => {};
		mocks.clipList.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		renderWorkspace();
		const socket = await live();
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		act(() => socket.serverSend({ t: "clipboard", entry: entry(2, "pushed") }));
		await act(async () =>
			answer({ entries: [entry(1, "listed")], dropped: 0 }),
		);
		expect(await within(dialog).findByText("listed")).toBeTruthy();
		expect(within(dialog).getByText("pushed")).toBeTruthy();
	});

	it("shows control and invisible characters as symbols, copies the original", async () => {
		renderWorkspace();
		const socket = await live();
		const text = "ls\u001b[2J\u{202e}x";
		act(() => socket.serverSend({ t: "clipboard", entry: entry(1, text) }));
		writeText.mockClear();
		await userEvent.click(screen.getByRole("button", { name: /Clipboard/ }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.querySelector("pre")?.textContent).toBe("ls␛[2J‹U+202E›x");
		expect(
			within(dialog).getByText(/2 control or invisible characters/),
		).toBeTruthy();
		await userEvent.click(
			within(dialog).getByRole("button", { name: /^Copy/ }),
		);
		await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
	});

	it("the desktop drawer is axe clean and works from the keyboard", async () => {
		renderWorkspace();
		const socket = await live();
		act(() =>
			socket.serverSend({ t: "clipboard", entry: entry(1, "by keyboard") }),
		);
		writeText.mockClear();
		const open = screen.getByRole("button", { name: /Clipboard/ });
		open.focus();
		await userEvent.keyboard("{Enter}");
		const dialog = await screen.findByRole("dialog");
		expect((await axe(dialog)).violations).toEqual([]);
		// Tab reaches the entry's Copy button; Enter copies; Escape closes and the focus returns to the toolbar button.
		await userEvent.tab();
		const copy = within(dialog).getByRole("button", { name: /^Copy/ });
		await waitFor(() =>
			expect(dialog.contains(document.activeElement)).toBe(true),
		);
		copy.focus();
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("by keyboard"));
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("is on the phone chrome too, and the panel is axe clean", async () => {
		mockViewport(false);
		renderWorkspace();
		const socket = await live();
		act(() =>
			socket.serverSend({ t: "clipboard", entry: entry(1, "phone copy") }),
		);
		const user = userEvent.setup();
		await user.click(await fromMore(user, "Clipboard history"));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("phone copy")).toBeTruthy();
		expect((await axe(dialog)).violations).toEqual([]);
	});
});

describe("pasting files", () => {
	const STORED =
		"/home/user/.cache/neo/paste/paste-20261107090503-0123456789abcdef.png";
	const file = (name = "image.png", size = 3) =>
		new File([new Uint8Array(size)], name, { type: "image/png" });
	const answer = (path = STORED, name = "image.png") =>
		new Response(JSON.stringify({ ok: true, path, size: 3, name }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	const refusal = (status: number, error: string) =>
		new Response(JSON.stringify({ error }), {
			status,
			headers: { "content-type": "application/json" },
		});
	let fetchMock: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		fetchMock = vi.fn(async () => answer());
		vi.stubGlobal("fetch", fetchMock);
	});

	it("uploads a pasted file with the session and device, then types the path once, with a trailing space and no Enter", async () => {
		renderWorkspace();
		const socket = await live();
		act(() => screen_.options?.onFiles?.([file()]));
		await waitFor(() => expect(screen_.pasted).toEqual([`${STORED} `]));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(
			`/api/terminal/${ID}/paste?device=${DEVICE.id}&name=image.png`,
		);
		expect(init.method).toBe("POST");
		expect((init.headers as Record<string, string>)["content-type"]).toBe(
			"application/octet-stream",
		);
		expect(init.body).toBeInstanceOf(File);
		// Typed through the terminal's own paste (bracketed when the program asked for it); nothing else was sent.
		expect(socket.stdin).toEqual([]);
		expect(screen_.pasted[0]?.endsWith("\r")).toBe(false);
		expect(screen_.pasted[0]?.endsWith("\n")).toBe(false);
	});

	it("shows Uploading while it runs and Pasted as <path> with a Copy path action when done", async () => {
		let finish: (response: Response) => void = () => {};
		fetchMock.mockImplementationOnce(
			() => new Promise<Response>((resolve) => (finish = resolve)),
		);
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file()]));
		expect(await screen.findByText("Uploading image.png…")).toBeTruthy();
		// The terminal is not blocked: nothing waits for the upload but the path itself.
		expect(screen_.pasted).toEqual([]);
		await act(async () => finish(answer()));
		expect(await screen.findByText(`Pasted as ${STORED}`)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Copy path" }));
		expect(writeText).toHaveBeenCalledWith(STORED);
	});

	it("several files: one request each, one paste with the paths in order", async () => {
		fetchMock
			.mockResolvedValueOnce(answer("/h/.cache/neo/paste/paste-1-aa.png"))
			.mockResolvedValueOnce(answer("/h/.cache/neo/paste/paste-2-bb.pdf"));
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file("a.png"), file("b.pdf")]));
		await waitFor(() => expect(screen_.pasted).toHaveLength(1));
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(screen_.pasted[0]).toBe(
			"/h/.cache/neo/paste/paste-1-aa.png /h/.cache/neo/paste/paste-2-bb.pdf ",
		);
	});

	it("a path that a shell would split or expand is quoted", async () => {
		fetchMock.mockResolvedValueOnce(answer("/home/a b/it's $x/.cache/p.png"));
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file()]));
		await waitFor(() =>
			expect(screen_.pasted).toEqual(["'/home/a b/it'\\''s $x/.cache/p.png' "]),
		);
	});

	const note = (...lines: number[]) => ({
		pictures: lines.map((line) => ({
			line,
			file: file(`picture-${line}.png`),
		})),
		leftOut: { kind: 0, limit: 0 },
	});

	it("text with pictures: uploads them and pastes the text with each path on its line", async () => {
		fetchMock
			.mockResolvedValueOnce(answer("/h/a.png"))
			.mockResolvedValueOnce(answer("/h/my b.png"));
		renderWorkspace();
		const socket = await live();
		act(() =>
			screen_.options?.onPictures?.(
				note(1, 3),
				"Look\n[Image: a]\nand\n[Image: b]\n",
			),
		);
		await waitFor(() =>
			expect(screen_.pasted).toEqual(["Look\n/h/a.png\nand\n'/h/my b.png'"]),
		);
		expect(socket.stdin).toEqual([]);
	});

	const paste = (value: ReturnType<typeof note>, text: string) =>
		act(() => screen_.options?.onPictures?.(value, text));

	it("text with pictures: one message for all of them, with the paths to copy", async () => {
		fetchMock
			.mockResolvedValueOnce(answer("/h/a.png"))
			.mockResolvedValueOnce(answer("/h/b.png"));
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
		renderWorkspace();
		await live();
		paste(note(0, 1), "[Image: a]\n[Image: b]");
		expect(await screen.findByText("2 pictures pasted as paths")).toBeTruthy();
		expect(screen.queryByText(/^Pasted as /)).toBeNull();
		expect(screen.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1);
		await userEvent.click(screen.getByRole("button", { name: "Copy paths" }));
		expect(writeText).toHaveBeenCalledWith("/h/a.png /h/b.png");
	});

	it("text with pictures: a failed upload keeps its line, and the one message says why", async () => {
		fetchMock
			.mockResolvedValueOnce(refusal(507, "The disk is full"))
			.mockResolvedValueOnce(answer("/h/b.png"));
		renderWorkspace();
		await live();
		paste(note(0, 1), "[Image: a]\n[Image: b]");
		expect(
			await screen.findByText("1 of 2 pictures pasted as paths"),
		).toBeTruthy();
		expect(screen.getByText("The disk is full.")).toBeTruthy();
		expect(screen_.pasted).toEqual(["[Image: a]\n/h/b.png"]);
	});

	it("text with pictures: the message names why some were not taken", async () => {
		renderWorkspace();
		await live();
		paste({ ...note(0), leftOut: { kind: 1, limit: 2 } }, "[Image: a]");
		expect(
			await screen.findByText("1 of 4 pictures pasted as paths"),
		).toBeTruthy();
		expect(
			screen.getByText(
				"At most 10 pictures and 20 MB per paste. Only PNG, JPEG, GIF and WebP pictures can be pasted.",
			),
		).toBeTruthy();
	});

	it("text with pictures: a picture of another kind is not blamed on the limit", async () => {
		renderWorkspace();
		await live();
		paste({ pictures: [], leftOut: { kind: 1, limit: 0 } }, "[Image: a]");
		expect(await screen.findByText("1 picture was not pasted")).toBeTruthy();
		expect(
			screen.getByText(
				"Only PNG, JPEG, GIF and WebP pictures can be pasted. The text was pasted without it.",
			),
		).toBeTruthy();
		expect(screen_.pasted).toEqual(["[Image: a]"]);
	});

	it("text with pictures: when every upload fails the text is pasted as it is, and said so", async () => {
		fetchMock
			.mockResolvedValueOnce(refusal(507, "The disk is full"))
			.mockResolvedValueOnce(refusal(507, "The disk is full"));
		renderWorkspace();
		await live();
		paste(note(0, 1), "[Image: a]\n[Image: b]");
		expect(await screen.findByText("2 pictures were not pasted")).toBeTruthy();
		expect(
			screen.getByText("The disk is full. The text was pasted without them."),
		).toBeTruthy();
		expect(screen_.pasted).toEqual(["[Image: a]\n[Image: b]"]);
	});

	it("text with pictures: control that moves while they upload is said, and nothing is typed", async () => {
		let finish: (value: Response) => void = () => {};
		fetchMock.mockImplementationOnce(
			() => new Promise<Response>((resolve) => (finish = resolve)),
		);
		renderWorkspace();
		const socket = await live();
		paste(note(0), "[Image: a]");
		act(() =>
			socket.serverSend({ t: "role", role: "mirror", session: session() }),
		);
		await act(async () => finish(refusal(403, "Another device controls it")));
		expect(await screen.findByText("The text was not pasted")).toBeTruthy();
		expect(
			screen.getByText(
				"Control of the session moved. Another device controls it.",
			),
		).toBeTruthy();
		expect(screen_.pasted).toEqual([]);
	});

	it("text with pictures: a device that only watches uploads and pastes nothing", async () => {
		renderWorkspace();
		await live("mirror");
		paste(note(0), "[Image: a]");
		expect(await screen.findByText("The text was not pasted")).toBeTruthy();
		expect(
			screen.getByText(
				"This device only watches the session. Take it over first.",
			),
		).toBeTruthy();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(screen_.pasted).toEqual([]);
	});

	it("text with pictures: a container's shell gets the text alone", async () => {
		mocks.targets.mockResolvedValue([
			HOST_TARGET,
			{ id: "web-1", label: "web-1", kind: "container" },
		]);
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", target: "web-1" }),
		]);
		renderWorkspace();
		await live();
		await waitFor(() =>
			expect(lastQueryClient?.getQueryData(targetsKey)).toBeDefined(),
		);
		// the page is told of it on a timer set before this one
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
		paste(note(0), "[Image: a]");
		expect(await screen.findByText("The pictures were not taken")).toBeTruthy();
		expect(
			screen.getByText(
				"Pictures cannot be uploaded into a container's shell. The text was pasted without them.",
			),
		).toBeTruthy();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(screen_.pasted).toEqual(["[Image: a]"]);
		// and no word about Shift+Insert there
		act(() => screen_.options?.onPlainPictures?.());
		expect(screen.queryByText(/press Shift\+Insert/)).toBeNull();
	});

	const slow = () => {
		let finish: (value: Response) => void = () => {};
		fetchMock.mockImplementationOnce(
			() => new Promise<Response>((resolve) => (finish = resolve)),
		);
		return (value: Response) => act(async () => finish(value));
	};

	it("text with pictures: the message still comes when the one about uploading was dismissed", async () => {
		const finish = slow();
		renderWorkspace();
		await live();
		paste(note(0), "[Image: a]");
		await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		await waitFor(() => expect(screen.queryByText(/^Uploading/)).toBeNull());
		await finish(answer("/h/a.png"));
		expect(await screen.findByText("1 picture pasted as a path")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy path" })).toBeTruthy();
	});

	it("a pasted file: its path is still shown when the message about uploading was dismissed", async () => {
		const finish = slow();
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file()]));
		await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		await waitFor(() => expect(screen.queryByText(/^Uploading/)).toBeNull());
		await finish(answer());
		expect(await screen.findByText(`Pasted as ${STORED}`)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy path" })).toBeTruthy();
	});

	it("text with pictures: a lost connection is named, and the upload's reason is kept", async () => {
		const finish = slow();
		renderWorkspace();
		const socket = await live();
		paste(note(0), "[Image: a]");
		act(() => socket.serverClose(1006));
		await finish(refusal(507, "The disk is full"));
		expect(await screen.findByText("The text was not pasted")).toBeTruthy();
		expect(
			screen.getByText("The connection was lost. The disk is full."),
		).toBeTruthy();
	});

	it.each([
		["a touch device", () => mockViewport(true, { touch: true })],
		[
			"a Mac",
			() => vi.stubGlobal("navigator", { ...navigator, platform: "MacIntel" }),
		],
	])(
		"on %s the pictures of another tab are not said to come by Shift+Insert",
		async (_, set) => {
			set();
			renderWorkspace();
			await live();
			act(() => screen_.options?.onPlainPictures?.());
			expect(
				await screen.findByText("The pictures were not pasted."),
			).toBeTruthy();
			expect(screen.queryByText(/Shift\+Insert/)).toBeNull();
		},
	);

	it("says how to paste the pictures of another tab", async () => {
		renderWorkspace();
		await live();
		act(() => screen_.options?.onPlainPictures?.());
		expect(
			await screen.findByText("To paste the pictures too, press Shift+Insert."),
		).toBeTruthy();
	});

	it("an error toast says why, and nothing is typed", async () => {
		fetchMock.mockResolvedValueOnce(
			refusal(413, "That file is larger than 25 MiB"),
		);
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file()]));
		expect(await screen.findByText("image.png was not pasted")).toBeTruthy();
		expect(screen.getByText("That file is larger than 25 MiB")).toBeTruthy();
		expect(screen_.pasted).toEqual([]);
	});

	it("a network failure is an error toast too", async () => {
		fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file()]));
		expect(await screen.findByText("The connection broke off")).toBeTruthy();
		expect(screen_.pasted).toEqual([]);
	});

	it("when one of two files fails, the other one's path is still typed", async () => {
		fetchMock
			.mockResolvedValueOnce(refusal(500, "disk full"))
			.mockResolvedValueOnce(answer("/h/p2.png"));
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file("a.png"), file("b.png")]));
		await waitFor(() => expect(screen_.pasted).toEqual(["/h/p2.png "]));
		expect(screen.getByText("a.png was not pasted")).toBeTruthy();
	});

	it("a device that only watches uploads nothing", async () => {
		renderWorkspace();
		await live("mirror");
		act(() => screen_.options?.onFiles?.([file()]));
		expect(
			await screen.findByText("Files are not pasted into this session"),
		).toBeTruthy();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(screen_.pasted).toEqual([]);
	});

	it("too many files, an empty file and a file over the limit are refused before any upload", async () => {
		renderWorkspace();
		await live();
		act(() =>
			screen_.options?.onFiles?.(
				Array.from({ length: 9 }, (_, i) => file(`f${i}.png`)),
			),
		);
		expect(await screen.findByText(/At most 8 files at a time/)).toBeTruthy();
		act(() => screen_.options?.onFiles?.([file("empty.png", 0)]));
		expect(await screen.findByText(/empty.png is empty/)).toBeTruthy();
		const big = file("big.png");
		Object.defineProperty(big, "size", { value: 26 * 1024 * 1024 });
		act(() => screen_.options?.onFiles?.([big]));
		expect(
			await screen.findByText(/big.png is larger than 26 MB/),
		).toBeTruthy();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("control that moved away during the upload keeps the path out of the session", async () => {
		let finish: (response: Response) => void = () => {};
		fetchMock.mockImplementationOnce(
			() => new Promise<Response>((resolve) => (finish = resolve)),
		);
		renderWorkspace();
		const socket = await live();
		act(() => screen_.options?.onFiles?.([file()]));
		await screen.findByText("Uploading image.png…");
		act(() =>
			socket.serverSend({ t: "role", role: "mirror", session: session() }),
		);
		await act(async () => finish(answer()));
		expect(
			await screen.findByText(
				"The paths were not typed: control of the session moved",
			),
		).toBeTruthy();
		expect(screen_.pasted).toEqual([]);
	});

	it("the Attach button shows its tooltip on hover and keeps working", async () => {
		renderWorkspace();
		await live();
		const button = screen.getByRole("button", { name: "Attach file" });
		await userEvent.hover(button);
		expect(
			await screen.findByRole("tooltip", {
				name: /Upload files and paste their paths/,
			}),
		).toBeTruthy();
		const picker = screen.getByTestId("attach-input") as HTMLInputElement;
		const click = vi.spyOn(picker, "click").mockImplementation(() => {});
		await userEvent.click(button);
		expect(click).toHaveBeenCalled();
	});

	it("a terminal closed during the upload gets nothing typed and nothing throws", async () => {
		let finish: (response: Response) => void = () => {};
		fetchMock.mockImplementationOnce(
			() => new Promise<Response>((resolve) => (finish = resolve)),
		);
		renderWorkspace();
		await live();
		act(() => screen_.options?.onFiles?.([file()]));
		await screen.findByText("Uploading image.png…");
		cleanup();
		await act(async () => finish(answer()));
		expect(screen_.pasted).toEqual([]);
	});

	it("the Attach button on the toolbar picks files and uploads them", async () => {
		renderWorkspace();
		await live();
		const picker = screen.getByTestId("attach-input");
		await userEvent.upload(picker, [file("one.png"), file("two.png")]);
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen_.pasted).toHaveLength(1));
	});

	it("the Attach button opens the file picker, for several files", async () => {
		renderWorkspace();
		await live();
		const picker = screen.getByTestId("attach-input") as HTMLInputElement;
		const click = vi.spyOn(picker, "click").mockImplementation(() => {});
		await userEvent.click(screen.getByRole("button", { name: "Attach file" }));
		expect(click).toHaveBeenCalled();
		expect(picker.multiple).toBe(true);
	});

	it("is on the phone chrome too", async () => {
		mockViewport(false);
		renderWorkspace();
		await live();
		await userEvent.upload(screen.getByTestId("attach-input"), file());
		await waitFor(() => expect(screen_.pasted).toEqual([`${STORED} `]));
	});

	it("the terminal with the Attach button is axe clean, on the desktop and on the phone", async () => {
		renderWorkspace();
		await live();
		// The toolbar and the phone header (the tab strip has its own, older axe findings).
		const attach = screen.getByRole("button", { name: "Attach file" });
		expect(
			(await axe(attach.closest(".trm-tools") as HTMLElement)).violations,
		).toEqual([]);
		cleanup();
		mockViewport(false);
		renderWorkspace();
		await live();
		const header = document.querySelector(".trm-ph") as HTMLElement;
		expect((await axe(header)).violations).toEqual([]);
		await fromMore(userEvent.setup(), "Attach file");
		expect(
			(await axe(screen.getByRole("dialog", { name: "More" }))).violations,
		).toEqual([]);
	});
});

describe("the Chat/Terminal toggle", () => {
	beforeEach(() => {
		// jsdom has no ResizeObserver, which the chat thread's stick-to-bottom needs.
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	});

	it("shows the toggle only when Claude runs in the session", async () => {
		renderWorkspace();
		await live();
		await waitFor(() => expect(mocks.claudeProbe).toHaveBeenCalled());
		expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();
		cleanup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace();
		await live();
		expect(await screen.findByRole("button", { name: "Chat" })).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Terminal" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(mocks.claudeWatch).not.toHaveBeenCalled();
	});

	it("switching to Chat keeps the terminal mounted and its socket open", async () => {
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace();
		const socket = await live();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		expect(document.querySelector(".trm-xt")).not.toBeNull();
		expect(document.querySelector(".trm-term")?.hasAttribute("hidden")).toBe(
			true,
		);
		expect(socket.closedWith).toBeUndefined();
		await waitFor(() => expect(mocks.claudeWatch).toHaveBeenCalledTimes(1));
		expect(mocks.claudeWatch.mock.calls[0]?.[0]).toEqual({ id: ID });
		// back: the terminal is shown again and the chat subscription is closed
		const unsubscribe = mocks.claudeWatch.mock.results[0]?.value.unsubscribe;
		await user.click(screen.getByRole("button", { name: "Terminal" }));
		expect(document.querySelector(".trm-term")?.hasAttribute("hidden")).toBe(
			false,
		);
		expect(unsubscribe).toHaveBeenCalled();
	});

	it("?view=chat opens the chat view, and the chat subscribes to its approvals", async () => {
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace({ view: "chat" });
		await live();
		await waitFor(() => expect(mocks.claudeWatch).toHaveBeenCalledTimes(1));
		expect(document.querySelector(".trm-term")?.hasAttribute("hidden")).toBe(
			true,
		);
		expect(
			screen.getByRole("button", { name: "Chat" }).getAttribute("aria-pressed"),
		).toBe("true");
		await waitFor(() => expect(mocks.approvalsWatch).toHaveBeenCalledTimes(1));
		expect(mocks.approvalsWatch.mock.calls[0]?.[0]).toEqual({ id: ID });
	});

	it("?view=chat is written down as the choice and leaves the address, other parts stay", async () => {
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace({ view: "chat" });
		await live();
		await waitFor(() =>
			expect(lastRouter?.state.location.search).toEqual({ mode: "x" }),
		);
		expect(lastRouter?.state.location.href).toBe("/?mode=x");
		expect(readViewChoice(ID)).toBe("chat");
		expect(
			screen.getByRole("button", { name: "Chat" }).getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("code does not focus the hidden terminal while the chat is shown, and does in the terminal view", async () => {
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace({ view: "chat" });
		const socket = await live();
		await waitFor(() => expect(mocks.claudeWatch).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(terminalCdOf(ID)).toBeDefined());
		const before = screen_.focuses;
		act(() => terminalCdOf(ID)?.("/srv/it"));
		expect(socket.stdin).toContain("\u0005\u0015cd '/srv/it'\r");
		expect(screen_.focuses).toBe(before);
		await user.click(screen.getByRole("button", { name: "Terminal" }));
		act(() => terminalCdOf(ID)?.("/srv/other"));
		expect(screen_.focuses).toBe(before + 1);
	});

	it("remembers the choice per session", async () => {
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace();
		await live();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		cleanup();
		FakeWebSocket.reset();
		renderWorkspace();
		await live();
		expect(
			(await screen.findByRole("button", { name: "Chat" })).getAttribute(
				"aria-pressed",
			),
		).toBe("true");
		cleanup();
		FakeWebSocket.reset();
		renderWorkspace({ sessionId: OTHER });
		await socketOf();
		expect(
			(await screen.findByRole("button", { name: "Terminal" })).getAttribute(
				"aria-pressed",
			),
		).toBe("true");
	});

	it("goes back to the terminal when Claude Code is gone from the session", async () => {
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace();
		await live();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		mocks.claudeProbe.mockResolvedValue({ present: false, state: "none" });
		await act(() => lastQueryClient?.invalidateQueries() ?? Promise.resolve());
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Chat" })).toBeNull(),
		);
		expect(document.querySelector(".trm-term")?.hasAttribute("hidden")).toBe(
			false,
		);
	});

	it("keeps the chat and its thread while the machine is unreachable, and when the session ends the chat goes", async () => {
		const user = userEvent.setup();
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace();
		await live();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		await waitFor(() => expect(mocks.claudeWatch).toHaveBeenCalledTimes(1));
		const unsubscribe = mocks.claudeWatch.mock.results[0]?.value.unsubscribe;
		// the probe cannot reach the machine: nothing is learned about Claude, the view stays
		mocks.claudeProbe.mockResolvedValue({
			present: false,
			state: "unreachable",
		});
		await act(() => lastQueryClient?.invalidateQueries() ?? Promise.resolve());
		await waitFor(() =>
			expect(mocks.claudeProbe.mock.calls.length).toBeGreaterThan(1),
		);
		expect(screen.getByRole("button", { name: "Chat" })).toBeTruthy();
		expect(document.querySelector(".cv-chat")).not.toBeNull();
		expect(unsubscribe).not.toHaveBeenCalled();
		// the neo session ends: no toggle, no chat subscription, no more probing
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", state: "ended" }),
			session({ id: OTHER, name: "logs", controller: null }),
		]);
		await act(() => lastQueryClient?.invalidateQueries() ?? Promise.resolve());
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Chat" })).toBeNull(),
		);
		expect(unsubscribe).toHaveBeenCalled();
		const probes = mocks.claudeProbe.mock.calls.length;
		await act(() => lastQueryClient?.invalidateQueries() ?? Promise.resolve());
		expect(mocks.claudeProbe.mock.calls.length).toBe(probes);
	});

	it("does not probe a container shell, and probes a machine's session", async () => {
		mocks.targets.mockResolvedValue([
			HOST_TARGET,
			{ id: "web-1", label: "web-1", kind: "container" },
			vmTarget("available"),
		]);
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", target: "web-1" }),
		]);
		renderWorkspace();
		await live();
		await waitFor(() => expect(mocks.targets).toHaveBeenCalled());
		await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
		expect(mocks.claudeProbe).not.toHaveBeenCalled();
		cleanup();
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", target: "vm-web" }),
		]);
		renderWorkspace();
		await live();
		await waitFor(() => expect(mocks.claudeProbe).toHaveBeenCalled());
	});

	it("on the phone Chat takes away the key bar and the status line", async () => {
		const user = userEvent.setup();
		mockViewport(false);
		mocks.claudeProbe.mockResolvedValue({ present: true, state: "idle" });
		renderWorkspace();
		await live();
		expect(screen.getByRole("group", { name: "Terminal keys" })).toBeTruthy();
		expect(document.querySelector(".trm-pstat")).not.toBeNull();
		await user.click(await screen.findByRole("button", { name: "Chat" }));
		expect(screen.queryByRole("group", { name: "Terminal keys" })).toBeNull();
		expect(document.querySelector(".trm-pstat")).toBeNull();
	});
});

describe("the colour of the session on screen", () => {
	const silent = { state: "silent" as const, retrySeconds: 30 };
	const frame = () => document.querySelector<HTMLElement>(".trm-frame");
	const coloured = (answering?: typeof silent) => {
		mocks.targets.mockResolvedValue([{ ...HOST_TARGET, colour: "teal" }]);
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", answering }),
		]);
	};

	it("frames the terminal faintly and marks the status line", async () => {
		coloured();
		renderWorkspace();
		await live();
		await waitFor(() =>
			expect(frame()?.style.getPropertyValue("--c-light")).toBe("#0d9488"),
		);
		expect(frame()?.closest(".trm-stage")).not.toBeNull();
		expect(document.querySelector(".trm-status .bx-dot")).not.toBeNull();
		expect(document.querySelector(".trm-tab[data-colour]")).not.toBeNull();
	});

	it("is not there without a colour", async () => {
		mocks.targets.mockResolvedValue([HOST_TARGET]);
		mocks.list.mockResolvedValue([session({ id: ID, name: "build" })]);
		renderWorkspace();
		await live();
		await waitFor(() => expect(mocks.targets).toHaveBeenCalled());
		expect(frame()).toBeNull();
		expect(document.querySelector("[data-colour], .bx-dot")).toBeNull();
	});

	it("goes round the name in the phone's header, with a triangle while the target is silent", async () => {
		mockViewport(false);
		coloured(silent);
		renderWorkspace();
		await live();
		const switcher = await screen.findByRole("button", {
			name: /^Switch session/,
		});
		await waitFor(() => expect(switcher.getAttribute("data-colour")).toBe(""));
		expect(switcher.style.getPropertyValue("--c-dark")).toBe("#2dd4bf");
		await waitFor(() =>
			expect(switcher.querySelector(".trm-silent")).not.toBeNull(),
		);
		expect(document.querySelector(".trm-pstat .bx-dot")).not.toBeNull();
	});

	it("has no border in the phone's header without a colour, and the triangle all the same", async () => {
		mockViewport(false);
		mocks.targets.mockResolvedValue([HOST_TARGET]);
		mocks.list.mockResolvedValue([
			session({ id: ID, name: "build", answering: silent }),
		]);
		renderWorkspace();
		await live();
		const switcher = await screen.findByRole("button", {
			name: /^Switch session/,
		});
		expect(switcher.hasAttribute("data-colour")).toBe(false);
		await waitFor(() =>
			expect(switcher.querySelector(".trm-silent")).not.toBeNull(),
		);
		expect(switcher.querySelector(".trm-dot")).toBeNull();
		expect(document.querySelector(".trm-pstat-t")).toBeNull();
	});
});

describe("a computer that does not answer", () => {
	const silent = { state: "silent", retrySeconds: 30 } as const;
	const onVm = (over: Partial<TerminalSession> = {}) => [
		session({ id: ID, name: "build", target: "vm-web", ...over }),
		session({ id: OTHER, name: "logs", controller: null }),
	];
	const listNow = (sessions: TerminalSession[]) =>
		act(() => {
			lastQueryClient?.setQueryData(sessionsKey, sessions);
		});
	const card = () =>
		screen.findByRole("alertdialog", { name: "vm-web does not answer" });
	const press = (name: string) =>
		userEvent.setup().click(screen.getByRole("button", { name }));

	beforeEach(() => {
		localStorage.setItem("neo-terminal-tabs", JSON.stringify([OTHER, ID]));
		mocks.targets.mockResolvedValue([HOST_TARGET, vmTarget("available")]);
		mocks.list.mockResolvedValue(onVm({ answering: silent }));
		mocks.remove.mockResolvedValue({ ok: true });
	});

	async function open() {
		const router = renderWorkspace();
		const socket = await socketOf();
		act(() => {
			socket.open();
			socket.serverSend(
				hello("controller", { session: session({ target: "vm-web" }) }),
			);
		});
		return { router, socket };
	}

	/** As `open`, and then the line to the computer breaks. */
	async function openBroken() {
		const opened = await open();
		act(() => opened.socket.serverSend({ t: "lost" }));
		return opened;
	}
	const line = () => screen.findByText("Waiting for vm-web…");

	/** Connected first, and only then the list has the computer as silent. */
	async function openThenSilent() {
		mocks.list.mockResolvedValue(onVm());
		const opened = await open();
		await screen.findByText(/^Connected/);
		listNow(onVm({ answering: silent }));
		return opened;
	}

	it("puts no card over a terminal that is still connected, only the line with Close session", async () => {
		await openThenSilent();
		await line();
		expect(screen.queryByRole("alertdialog")).toBeNull();
		expect(screen.getByRole("button", { name: "Close session" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Wait for it" })).toBeNull();
	});

	// neod says hello as soon as it has started ssh: that is no word from the computer
	it("keeps the card over the hello of a reconnect", async () => {
		const { socket } = await openThenSilent();
		await line();
		act(() => socket.serverSend({ t: "lost" }));
		await card();
		vi.useFakeTimers();
		act(() => {
			socket.readyState = 3;
			socket.onclose?.({ code: 1011, reason: "" } as { code: number });
		});
		act(() => vi.advanceTimersByTime(1000));
		const again = FakeWebSocket.last;
		expect(again).not.toBe(socket);
		act(() => {
			again.open();
			again.serverSend(hello());
		});
		expect(
			screen.getByRole("alertdialog", { name: "vm-web does not answer" }),
		).toBeTruthy();
		expect(screen.queryByText("Waiting for vm-web…")).toBeNull();
	});

	it("keeps the card after the hello of a session opened on a silent computer", async () => {
		await open();
		expect(await card()).toBeTruthy();
		expect(screen.queryByText("Waiting for vm-web…")).toBeNull();
		listNow(onVm());
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
	});

	it("shows the card at once when the line to it is broken too", async () => {
		await openBroken();
		const shown = await card();
		expect(shown.textContent).toContain(
			"It may be asleep or switched off. The session continues if it comes back.",
		);
		expect(
			within(shown)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Close session", "Wait for it"]);
	});

	it("Wait for it leaves a line at the top; the answer takes it away", async () => {
		const { socket } = await openBroken();
		await card();
		await press("Wait for it");
		expect(screen.queryByRole("alertdialog")).toBeNull();
		expect(screen.getByText("Waiting for vm-web…")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Close session" })).toBeTruthy();
		act(() => socket.serverSend(hello()));
		listNow(onVm());
		await waitFor(() =>
			expect(screen.queryByText("Waiting for vm-web…")).toBeNull(),
		);
		expect(screen.queryByRole("alertdialog")).toBeNull();
		// it is back and connected: the next silence is the line, until the line to it breaks
		listNow(onVm({ answering: silent }));
		expect(await line()).toBeTruthy();
		expect(screen.queryByRole("alertdialog")).toBeNull();
		act(() => socket.serverSend({ t: "lost" }));
		expect(await card()).toBeTruthy();
	});

	it("Close session takes it off the list and closes the tab, without a second question", async () => {
		const { router } = await openBroken();
		await card();
		await press("Close session");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
		);
		expect(mocks.remove).toHaveBeenCalledWith({ id: ID, forget: true });
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(Object.values(readTerminalWindows()).flat()).toEqual([OTHER]);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("back with the session gone: says so, with a new session there or Close", async () => {
		await openBroken();
		await card();
		listNow(onVm({ state: "ended" }));
		const gone = await screen.findByRole("alertdialog", {
			name: "vm-web is back, but this session ended meanwhile",
		});
		expect(
			within(gone)
				.getByRole("link", { name: "New session here" })
				.getAttribute("href"),
		).toContain("/terminal/new");
		expect(within(gone).getByRole("button", { name: "Close" })).toBeTruthy();
	});

	it("a broken line that does not come back at once shows the card; one that does, nothing", async () => {
		mocks.list.mockResolvedValue(onVm());
		const { socket } = await open();
		await screen.findByText(/^Connected/);
		vi.useFakeTimers();
		act(() => socket.serverSend({ t: "lost" }));
		act(() => vi.advanceTimersByTime(2999));
		expect(screen.queryByRole("alertdialog")).toBeNull();
		act(() => socket.serverSend(hello()));
		act(() => vi.advanceTimersByTime(5000));
		expect(screen.queryByRole("alertdialog")).toBeNull();
		act(() => socket.serverSend({ t: "lost" }));
		act(() => vi.advanceTimersByTime(3000));
		expect(
			screen.getByRole("alertdialog", { name: "vm-web does not answer" }),
		).toBeTruthy();
	});

	const footer = (dialog: HTMLElement) =>
		[...dialog.querySelectorAll(".dlg-f button")].map((b) => b.textContent);
	const unreachable = () =>
		new TRPCClientError("vm-web did not answer", {
			result: {
				error: {
					message: "vm-web did not answer",
					code: -32603,
					data: { neoCode: "UNAVAILABLE" },
				},
			},
		});
	const silentButtons = [
		"Cancel",
		"Leave running in the background",
		"Close session",
	];

	it("the close question of a silent computer has three buttons; Close session closes the tab without a kill", async () => {
		const { router } = await openThenSilent();
		await line();
		await press("Close build");
		const dialog = await screen.findByRole("dialog");
		expect(footer(dialog)).toEqual(silentButtons);
		expect(dialog.textContent).toContain(
			"vm-web does not answer. Closing takes the session off neod's list; it may still run there.",
		);
		expect(dialog.textContent).toContain("Leaving it running keeps it");
		expect(dialog.textContent).not.toContain("tmux");
		await userEvent
			.setup()
			.click(within(dialog).getByRole("button", { name: "Close session" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
		);
		expect(mocks.remove).toHaveBeenCalledWith({ id: ID, forget: true });
		expect(mocks.kill).not.toHaveBeenCalled();
	});

	it("changes to those buttons, the reason above, when the kill did not reach the computer", async () => {
		mocks.list.mockResolvedValue(onVm());
		await open();
		await screen.findByText(/^Connected/);
		mocks.kill.mockRejectedValue(unreachable());
		await press("Close build");
		expect(footer(await screen.findByRole("dialog"))).toEqual([
			"Cancel",
			"Leave running in the background",
			"Kill session and close",
		]);
		await press("Kill session and close");
		expect((await screen.findByRole("alert")).textContent).toBe(
			"vm-web did not answer",
		);
		const changed = screen.getByRole("dialog");
		expect(footer(changed)).toEqual(silentButtons);
		expect(changed.textContent?.indexOf("vm-web did not answer")).toBeLessThan(
			changed.textContent?.indexOf("vm-web does not answer.") ?? -1,
		);
	});

	it("Leave running closes the tab while the kill hangs; the result is a toast", async () => {
		mocks.list.mockResolvedValue(onVm());
		const { router } = await open();
		await screen.findByText(/^Connected/);
		let fail: (error: Error) => void = () => {};
		mocks.kill.mockReturnValue(
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
		);
		await press("Close build");
		await press("Kill session and close");
		await press("Leave running in the background");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
		);
		await act(async () => fail(new Error("still no answer")));
		expect(await screen.findByText("“build” was not killed")).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("Close session while the kill hangs: no toast says later that it was not killed", async () => {
		mocks.list.mockResolvedValue(onVm());
		const { router } = await open();
		await screen.findByText(/^Connected/);
		let fail: (error: Error) => void = () => {};
		mocks.kill.mockReturnValue(
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
		);
		await press("Close build");
		await press("Kill session and close");
		listNow(onVm({ answering: silent }));
		// the dialog changes its buttons; what is behind it cannot be reached meanwhile
		await userEvent
			.setup()
			.click(await screen.findByRole("button", { name: "Close session" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${OTHER}`),
		);
		await act(async () => fail(new Error("still no answer")));
		expect(screen.queryByText("“build” was not killed")).toBeNull();
	});
});
