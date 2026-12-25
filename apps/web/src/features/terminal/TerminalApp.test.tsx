import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { DEVICE, FakeWebSocket, hello, PHONE, session } from "./test-socket";

/**
 * The Terminal inside the native shell (a window on a desktop, full screen on a phone): the chrome around its pages. What
 * the pages do on their own is tested next to them.
 */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	targets: vi.fn(),
	settingsGet: vi.fn(),
	settingsSet: vi.fn(),
	clipList: vi.fn(),
	kill: vi.fn(),
	create: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		terminal: {
			sessions: {
				list: { query: mocks.list },
				watch: { subscribe: mocks.watch },
				kill: { mutate: mocks.kill },
				create: { mutate: mocks.create },
			},
			settings: {
				get: { query: mocks.settingsGet },
				set: { mutate: mocks.settingsSet },
			},
			clipboard: { list: { query: mocks.clipList } },
			targets: { list: { query: mocks.targets } },
		},
	},
}));

// The shell does not mount the confirm provider (the auth gate above it does).
vi.mock("@/features/auth/ConfirmDialog", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/auth/ConfirmDialog")>()),
	useConfirm: () => ({
		requestConfirm: () => Promise.resolve(),
	}),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("./xterm", async (importOriginal) => ({
	...(await importOriginal<typeof import("./xterm")>()),
	createXterm: () => ({
		write: () => {},
		paste: () => {},
		reset: () => {},
		size: () => ({ cols: 100, rows: 30 }),
		focus: () => {},
		setFont: () => {},
		setScheme: () => {},
		setRenderer: () => {},
		setReadOnly: () => {},
		dispose: () => {},
	}),
}));

const BUILD = "abcde12345";
const LOGS = "fghij67890";
const DEPLOY = "klmno13579";

const FEATURES = ["home", "terminal", "settings"] as const;

beforeEach(() => {
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
	localStorage.setItem("neo-device-id", DEVICE.id);
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.list.mockResolvedValue([
		session({ id: BUILD, name: "build", lastActivityAt: 3 }),
		session({
			id: LOGS,
			name: "logs",
			lastActivityAt: 2,
			controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
			mirrors: [{ device: DEVICE, attachedAt: 1, lastSeenAt: 2 }],
		}),
		session({
			id: DEPLOY,
			name: "deploy",
			target: "web01",
			lastActivityAt: 1,
			controller: null,
		}),
	]);
	mocks.watch.mockReturnValue({ unsubscribe: vi.fn() });
	mocks.targets.mockResolvedValue([
		{ id: "host", label: "This host", kind: "host" },
		{ id: "web01", label: "web01", kind: "vm", state: "available" },
	]);
	mocks.settingsGet.mockResolvedValue({
		templates: [],
		autoDetach: false,
		autoDetachMin: 30,
		scrollbackLines: 5000,
		scheme: "auto",
		fontSize: 14,
		bell: false,
	});
	mocks.clipList.mockResolvedValue({ entries: [], dropped: 0 });
	mocks.kill.mockResolvedValue({ ok: true });
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian",
		timeZone: "UTC",
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

/** The one Terminal frame (the window's content); its title bar is the window's. */
async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="terminal"]',
		);
		if (frames.length === 0) throw new Error("no Terminal frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}

const windowAround = (frame: HTMLElement) =>
	frame.closest<HTMLElement>(".wm-win") as HTMLElement;

const titleBarTabs = (frame: HTMLElement) =>
	within(
		windowAround(frame).querySelector(".wm-titlebar") as HTMLElement,
	).queryAllByRole("tab");

describe("the Terminal in a desktop window", () => {
	it("has a sidebar with the start screen and the sessions grouped by machine", async () => {
		renderNative("/terminal/sessions", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const sidebar = within(frame).getByRole("navigation", {
			name: "Terminal sections",
		});
		expect(
			within(sidebar)
				.getByRole("link", { name: /^Start/ })
				.getAttribute("href"),
		).toBe("/terminal/sessions");
		expect(
			within(sidebar).queryByRole("link", { name: "New session" }),
		).toBeNull();
		// Grouped by target: the host first, then the machine.
		const titles = await within(sidebar).findAllByText(/^(This host|web01)$/);
		expect(titles.map((t) => t.textContent)).toEqual(["This host", "web01"]);
		expect(
			await within(sidebar).findByRole("link", { name: /^build/ }),
		).toBeTruthy();
		expect(within(sidebar).getByRole("link", { name: /^deploy/ })).toBeTruthy();
	});

	it("opens a session from the sidebar as a tab; a second session is a second tab of the same window", async () => {
		const user = userEvent.setup();
		renderNative("/terminal/sessions", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const sidebar = within(frame).getByRole("navigation", {
			name: "Terminal sections",
		});
		await user.click(
			await within(sidebar).findByRole("link", { name: /^build/ }),
		);
		await waitFor(() =>
			expect(titleBarTabs(frame).map((t) => t.textContent)).toEqual(["build"]),
		);
		await user.click(
			await within(sidebar).findByRole("link", { name: /^logs/ }),
		);
		await waitFor(() =>
			expect(titleBarTabs(frame).map((t) => t.textContent)).toEqual([
				"build",
				"logs",
			]),
		);
		// Still the one window, and the title bar's own title stays out of the way of the tabs.
		await frameOf();
		expect(document.querySelectorAll(".wm-win")).toHaveLength(1);
		expect(
			titleBarTabs(frame).map((t) => t.getAttribute("aria-selected")),
		).toEqual(["false", "true"]);
	});

	it("History is offered in the sidebar only while a session is open", async () => {
		const user = userEvent.setup();
		renderNative(`/terminal/${BUILD}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const sidebar = within(frame).getByRole("navigation", {
			name: "Terminal sections",
		});
		const history = await within(sidebar).findByRole("button", {
			name: /History/,
		});
		expect(history.textContent).toContain("build");
		await user.click(history);
		// The history opens over the canvas of the same session, in the same window.
		expect(
			await within(frame).findByRole("region", { name: "History" }),
		).toBeTruthy();
		// Closing it shows the session again, still in the same window.
		await user.click(
			within(frame).getByRole("button", { name: "Close history" }),
		);
		await waitFor(() =>
			expect(
				within(frame).queryByRole("region", { name: "History" }),
			).toBeNull(),
		);
		expect(titleBarTabs(frame).map((t) => t.textContent)).toEqual(["build"]);
	});

	it("has no History item on the welcome screen, where no session is open", async () => {
		renderNative("/terminal/sessions", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const sidebar = within(frame).getByRole("navigation", {
			name: "Terminal sections",
		});
		await within(sidebar).findByRole("link", { name: /^build/ });
		expect(
			within(sidebar).queryByRole("button", { name: /History/ }),
		).toBeNull();
	});

	it("opens the new-session form over the welcome screen, prefilled from the address, and the new session becomes a tab of the same window", async () => {
		const user = userEvent.setup();
		mocks.create.mockResolvedValue(
			session({ id: "newsess123", name: "newsess123", target: "web01" }),
		);
		renderNative(
			"/terminal/new?target=web01&cwd=%2Fsrv%2Fapp&command=docker%20compose%20logs",
			{ device: "desktop", features: FEATURES },
		);
		const frame = await frameOf();
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		expect(
			(within(dialog).getByLabelText(/^Start directory/) as HTMLInputElement)
				.value,
		).toBe("/srv/app");
		expect(
			(within(dialog).getByLabelText(/^Start command/) as HTMLInputElement)
				.value,
		).toBe("docker compose logs");
		await waitFor(() =>
			expect(
				(
					within(dialog).getByRole("radio", {
						name: /web01/,
					}) as HTMLInputElement
				).checked,
			).toBe(true),
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Create session" }),
		);
		expect(mocks.create).toHaveBeenCalledWith({
			target: "web01",
			cwd: "/srv/app",
			command: "docker compose logs",
			// the automatic name of a session nobody named
			name: "web01",
			named: false,
		});
		await waitFor(() =>
			expect(titleBarTabs(frame).map((t) => t.textContent)).toEqual([
				"newsess123",
			]),
		);
		expect(document.querySelectorAll(".wm-win")).toHaveLength(1);
	});

	it("Cancel on the new-session form goes back to the welcome screen", async () => {
		const user = userEvent.setup();
		renderNative("/terminal/new", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: "New terminal session" }),
			).toBeNull(),
		);
		expect(
			await within(frame).findByRole("region", { name: "Start" }),
		).toBeTruthy();
	});
});

describe("the Terminal on the phone", () => {
	it("opens the new-session form as a bottom sheet over the sessions", async () => {
		renderNative("/terminal/new", { device: "phone", features: FEATURES });
		const dialog = await screen.findByRole("dialog", {
			name: "New terminal session",
		});
		expect(dialog.getAttribute("data-phone")).toBe("sheet");
	});

	/** Whether the phone's dock is out of the way (an immersive screen) or in place. */
	const dockAway = () =>
		document.querySelector(".nx-dock")?.getAttribute("data-away") ?? null;

	/** The socket the open session made, once it has said hello. */
	async function liveSocket() {
		await waitFor(() =>
			expect(FakeWebSocket.instances.length).toBeGreaterThan(0),
		);
		const socket = FakeWebSocket.last;
		act(() => {
			socket.open();
			socket.serverSend(
				hello("controller", {
					sessionId: BUILD,
					session: session({ id: BUILD, name: "build" }),
				}),
			);
		});
		return socket;
	}

	it("starts at the grouped sessions, with the dock", async () => {
		renderNative("/terminal/sessions", { device: "phone", features: FEATURES });
		expect(
			await screen.findByRole("region", { name: "This host" }),
		).toBeTruthy();
		// The root shows the large title and the navigation bar's New session; the dock is in place.
		expect(
			screen.getByRole("heading", { level: 1, name: "Terminal" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "New session on this host" }),
		).toBeTruthy();
		expect(screen.getByRole("link", { name: "Choose where…" })).toBeTruthy();
		expect(dockAway()).toBeNull();
	});

	it("a session is immersive: the dock and the navigation bar go away, and Back shows the sessions and the dock again", async () => {
		const user = userEvent.setup();
		renderNative(`/terminal/${BUILD}`, { device: "phone", features: FEATURES });
		await waitFor(() => expect(dockAway()).toBe("immersive"));
		expect(document.querySelector(".nx-nav")).toBeNull();
		// The header has the way back up, to the sessions.
		const back = await screen.findByRole("button", { name: /^Back to/ });
		expect(back.querySelector("svg")).not.toBeNull();
		await user.click(back);
		expect(await screen.findByRole("region", { name: "Start" })).toBeTruthy();
		await waitFor(() => expect(dockAway()).toBeNull());
		expect(document.querySelector(".nx-nav")).not.toBeNull();
	});

	it("shows the header with the session switcher and the key bar", async () => {
		renderNative(`/terminal/${BUILD}`, { device: "phone", features: FEATURES });
		await liveSocket();
		expect(
			await screen.findByRole("button", { name: /^Switch session/ }),
		).toBeTruthy();
		expect(screen.getByRole("group", { name: "Terminal keys" })).toBeTruthy();
		expect(screen.queryByRole("tablist")).toBeNull();
	});

	it("reconnects when the app comes back to the front with its socket gone", async () => {
		renderNative(`/terminal/${BUILD}`, { device: "phone", features: FEATURES });
		const first = await liveSocket();
		act(() => first.serverClose(1006));
		const visibility = (state: "visible" | "hidden") => {
			Object.defineProperty(document, "visibilityState", {
				configurable: true,
				get: () => state,
			});
			act(() => {
				document.dispatchEvent(new Event("visibilitychange"));
			});
		};
		visibility("hidden");
		visibility("visible");
		expect(FakeWebSocket.instances).toHaveLength(2);
	});
});
