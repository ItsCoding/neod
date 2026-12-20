import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useImperativeHandle } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	DEBIAN,
	detailOf,
	HAOS,
	WIN11,
} from "@/features/machines/test-fixtures";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { type WindowApi, WindowContext } from "@/lib/window";
import { mockViewport } from "@/test/media";
import { ConsoleTab } from "./ConsoleTab";

const mocks = vi.hoisted(() => ({
	power: vi.fn(),
	typeText: vi.fn(),
	sendKeys: vi.fn(),
	sendCtrlAltDel: vi.fn(),
	fullscreen: vi.fn(),
	setScale: vi.fn(),
	retry: vi.fn(),
	focus: vi.fn(),
	hostInfo: vi.fn(),
	push: vi.fn(),
}));

/** What the stand-in screen reports. */
const stand = vi.hoisted(() => ({ state: "live" }));

// Where the tab goes (a window's own router in the shell): the tests look at the address, not at a router.
const nav = vi.hoisted(() => ({ go: vi.fn() }));
vi.mock("@/components/shell/nav", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/components/shell/nav")>()),
	useGo: () => nav.go,
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: { power: { mutate: mocks.power } },
		host: { info: { query: mocks.hostInfo } },
	},
}));

// The screen itself is covered by ConsoleView.test.tsx; here it is a stand-in that hands the toolbar its controls.
vi.mock("@/features/machines/console/ConsoleView", () => ({
	ConsoleView: ({
		controls,
		onState,
	}: {
		controls: React.Ref<unknown>;
		onState: (state: string) => void;
	}) => {
		useImperativeHandle(controls, () => ({
			typeText: mocks.typeText,
			sendKeys: mocks.sendKeys,
			sendCtrlAltDel: mocks.sendCtrlAltDel,
			fullscreen: mocks.fullscreen,
			setScale: mocks.setScale,
			retry: mocks.retry,
			focus: mocks.focus,
			clipboard: { supported: true, push: mocks.push, onText: () => () => {} },
		}));
		useEffect(() => onState(stand.state), [onState]);
		return <div data-testid="screen" />;
	},
}));

/** What the native shell gives the tab: `host` is the app frame; `layout: "window"` is the full-window screen. */
type Shell = { host?: AppHost; layout?: "page" | "window" };

function renderTab(
	machine: ReturnType<typeof detailOf>,
	inWindow?: { window: WindowApi; fullscreen?: boolean; captured?: boolean },
	shell: Shell = {},
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const tab = <ConsoleTab m={machine} layout={shell.layout} />;
	return render(
		<AppHostContext.Provider value={shell.host ?? null}>
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					{inWindow ? (
						<WindowContext.Provider value={{ visible: true, ...inWindow }}>
							{tab}
						</WindowContext.Provider>
					) : (
						tab
					)}
				</ToastProvider>
			</QueryClientProvider>
		</AppHostContext.Provider>,
	);
}

/** The app frame of a window of the native shell, or of the phone's app; `back` is what Exit calls. */
const appHost = (kind: "window" | "phone", back = vi.fn()): AppHost => ({
	kind,
	app: "machines",
	wide: kind === "window",
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back,
});

const fakeWindow = (key = "machines"): WindowApi => ({
	id: "w1",
	key,
	focused: true,
	close: vi.fn(),
	setTitle: vi.fn(),
	setBadge: vi.fn(),
	setChromeless: vi.fn(),
	setKeyboardCapture: vi.fn(),
	setCloseGuard: vi.fn(),
	toggleFullscreen: vi.fn(),
});

const secure = (on: boolean) =>
	Object.defineProperty(window, "isSecureContext", {
		value: on,
		configurable: true,
	});

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	nav.go.mockReset();
	stand.state = "live";
	mocks.power.mockResolvedValue({ ok: true });
	mocks.typeText.mockResolvedValue({ sent: 3, unsupported: [] });
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo",
		os: "Debian",
		timeZone: "UTC",
	});
	mockViewport(true);
	secure(true);
});

describe("Console tab in a desktop window", () => {
	const openScreenMenu = async () => {
		await userEvent.click(
			screen.getByRole("button", { name: "Screen options" }),
		);
		return screen.findByRole("menu");
	};
	const root = () => document.querySelector(".mch-console") as HTMLElement;

	it("offers Fill window first and Full screen second, not the plain Fullscreen button", async () => {
		const win = fakeWindow();
		renderTab(detailOf(DEBIAN), { window: win });
		expect(screen.queryByRole("button", { name: "Fullscreen" })).toBeNull();
		expect(screen.getByRole("button", { name: "Fill window" })).toBeTruthy();
		const menu = await openScreenMenu();
		await userEvent.click(within(menu).getByText("Full screen"));
		expect(win.toggleFullscreen).toHaveBeenCalledOnce();
		// The console's own browser full screen is not used in a window.
		expect(mocks.fullscreen).not.toHaveBeenCalled();
	});

	it("Fill window opens the machine's full-window screen in the same window; the tab itself does not fill", async () => {
		const win = fakeWindow();
		renderTab(detailOf(DEBIAN), { window: win }, { host: appHost("window") });
		await userEvent.click(screen.getByRole("button", { name: "Fill window" }));
		expect(nav.go).toHaveBeenCalledExactlyOnceWith(
			"/machines/dev-debian-01/screen",
		);
		expect(root().classList.contains("is-fill")).toBe(false);
		// The title bar is hidden by the screen (immersive), not by the tab.
		expect(win.setChromeless).not.toHaveBeenCalledWith(true);
	});

	it("has no button for a window of its own any more: the screen fills the window instead", () => {
		renderTab(
			detailOf(DEBIAN),
			{ window: fakeWindow() },
			{ host: appHost("window") },
		);
		expect(
			screen.queryByRole("button", { name: "Open in own window" }),
		).toBeNull();
	});

	it("on the full-window screen the console fills the body, and Exit goes back up", async () => {
		const back = vi.fn();
		renderTab(
			detailOf(DEBIAN),
			{ window: fakeWindow() },
			{ host: appHost("window", back), layout: "window" },
		);
		expect(root().classList.contains("is-fill")).toBe(true);
		await userEvent.click(screen.getByRole("button", { name: "Exit fill" }));
		expect(back).toHaveBeenCalledOnce();
		expect(nav.go).not.toHaveBeenCalled();
	});

	it("Esc leaves the screen while the keyboard is not captured, and goes to the guest while it is", async () => {
		const back = vi.fn();
		const shell = { host: appHost("window", back), layout: "window" as const };
		const win = fakeWindow();
		const first = renderTab(detailOf(DEBIAN), { window: win }, shell);
		fireEvent.keyDown(document.body, { key: "Escape" });
		await waitFor(() => expect(back).toHaveBeenCalledOnce());
		first.unmount();

		// Captured: Esc is not taken.
		back.mockClear();
		renderTab(detailOf(DEBIAN), { window: win, captured: true }, shell);
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(back).not.toHaveBeenCalled();
	});

	it("an open dialog keeps Esc for itself", async () => {
		const back = vi.fn();
		renderTab(
			detailOf(DEBIAN),
			{ window: fakeWindow() },
			{ host: appHost("window", back), layout: "window" },
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Paste text into the guest" }),
		);
		await screen.findByRole("dialog");
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(back).not.toHaveBeenCalled();
	});

	it("Capture keyboard toggles the capture; the toolbar says how to release it", async () => {
		const win = fakeWindow();
		const { unmount } = renderTab(detailOf(DEBIAN), { window: win });
		const menu = await openScreenMenu();
		await userEvent.click(within(menu).getByText("Capture keyboard"));
		expect(win.setKeyboardCapture).toHaveBeenCalledWith(true);
		unmount();
		renderTab(detailOf(DEBIAN), { window: win, captured: true });
		expect(
			screen.getByText("Keyboard captured, press Ctrl+Alt to release"),
		).toBeTruthy();
	});

	it("browser full screen captures the keyboard and hides the title bar, and gives both back", () => {
		const win = fakeWindow();
		const { rerender } = renderTab(detailOf(DEBIAN), { window: win });
		expect(win.setKeyboardCapture).not.toHaveBeenCalled();
		const queryClient = new QueryClient();
		rerender(
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<WindowContext.Provider
						value={{ window: win, visible: true, fullscreen: true }}
					>
						<ConsoleTab m={detailOf(DEBIAN)} />
					</WindowContext.Provider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(win.setKeyboardCapture).toHaveBeenCalledWith(true);
		expect(win.setChromeless).toHaveBeenLastCalledWith(true);
		rerender(
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<WindowContext.Provider value={{ window: win, visible: true }}>
						<ConsoleTab m={detailOf(DEBIAN)} />
					</WindowContext.Provider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(win.setKeyboardCapture).toHaveBeenLastCalledWith(false);
		expect(win.setChromeless).toHaveBeenLastCalledWith(false);
	});

	it("full screen takes Keyboard Lock where the browser has it and lets go again", async () => {
		const lock = vi.fn().mockResolvedValue(undefined);
		const unlock = vi.fn();
		Object.defineProperty(navigator, "keyboard", {
			value: { lock, unlock },
			configurable: true,
		});
		try {
			const win = fakeWindow();
			const view = renderTab(detailOf(DEBIAN), {
				window: win,
				fullscreen: true,
			});
			await waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
			view.unmount();
			expect(unlock).toHaveBeenCalled();
		} finally {
			Reflect.deleteProperty(navigator, "keyboard");
		}
	});

	it("the classic view keeps its single Fullscreen button", () => {
		renderTab(detailOf(DEBIAN));
		expect(screen.getByRole("button", { name: "Fullscreen" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Fill window" })).toBeNull();
	});
});

describe("Console tab on the phone in the native shell", () => {
	beforeEach(() => mockViewport(false));

	it("Full screen opens the machine's full-screen console in the same app", async () => {
		renderTab(detailOf(DEBIAN), undefined, { host: appHost("phone") });
		expect(screen.queryByRole("button", { name: "Fullscreen" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Full screen" }));
		expect(nav.go).toHaveBeenCalledExactlyOnceWith(
			"/machines/dev-debian-01/screen",
		);
		// The browser's own full screen is not used.
		expect(mocks.fullscreen).not.toHaveBeenCalled();
	});

	it("on the full-screen console Exit goes back up, and the helper keys are one tap away", async () => {
		const back = vi.fn();
		renderTab(detailOf(DEBIAN), undefined, {
			host: appHost("phone", back),
			layout: "window",
		});
		await userEvent.click(
			screen.getByRole("button", { name: "Show helper keys" }),
		);
		expect(screen.getByRole("toolbar", { name: "Helper keys" })).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Exit full screen" }),
		);
		expect(back).toHaveBeenCalledOnce();
	});

	/** The page goes to the background, `seconds` pass, and it comes back. */
	function backgroundFor(seconds: number) {
		const now = vi.spyOn(Date, "now");
		const start = 1_700_000_000_000;
		now.mockReturnValue(start);
		const visibility = vi.spyOn(document, "visibilityState", "get");
		visibility.mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		now.mockReturnValue(start + seconds * 1000);
		visibility.mockReturnValue("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		now.mockRestore();
		visibility.mockRestore();
	}

	it("connects again when the app comes back after half a minute in the background (G2-2 A1 M-a)", async () => {
		renderTab(detailOf(DEBIAN), undefined, { host: appHost("phone") });
		await screen.findByText("Connected");
		expect(mocks.retry).not.toHaveBeenCalled();
		backgroundFor(31);
		expect(mocks.retry).toHaveBeenCalledOnce();
	});

	it("keeps a working console on a short trip to another app (G2-2 A1 M-a)", async () => {
		renderTab(detailOf(DEBIAN), undefined, { host: appHost("phone") });
		await screen.findByText("Connected");
		backgroundFor(5);
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("a connection that was lost connects again at once when the app comes back (G2-2 A1 M-a)", async () => {
		stand.state = "error";
		renderTab(detailOf(DEBIAN), undefined, { host: appHost("phone") });
		await screen.findByText("Disconnected");
		backgroundFor(2);
		expect(mocks.retry).toHaveBeenCalledOnce();
	});

	it("does not touch a connection that was refused or signed out when the app comes back", async () => {
		stand.state = "forbidden";
		renderTab(detailOf(DEBIAN), undefined, { host: appHost("phone") });
		await waitFor(() => expect(screen.getByText("Refused")).toBeTruthy());
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("outside the native shell nothing reconnects on its own", async () => {
		renderTab(detailOf(DEBIAN));
		await screen.findByText("Connected");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("leaves a console that was paused on purpose alone when the app comes back (G2 A1 I-1)", async () => {
		stand.state = "paused";
		renderTab(detailOf(DEBIAN), undefined, { host: appHost("phone") });
		await screen.findByText("Disconnected");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("does not reconnect while the app is not in front (G2 A1 I-1)", async () => {
		renderTab(detailOf(DEBIAN), undefined, {
			host: { ...appHost("phone"), visible: false },
		});
		await screen.findByText("Connected");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.retry).not.toHaveBeenCalled();
	});
});

describe("Console tab in a desktop window when the browser tab comes back", () => {
	it("a live console keeps its connection (G2 A1 I-1)", async () => {
		renderTab(
			detailOf(DEBIAN),
			{ window: fakeWindow() },
			{ host: appHost("window") },
		);
		await screen.findByText("Connected");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("a console paused because its window is minimized stays paused (G2 A1 I-1)", async () => {
		stand.state = "paused";
		renderTab(
			detailOf(DEBIAN),
			{ window: { ...fakeWindow(), visible: false } as WindowApi },
			{ host: { ...appHost("window"), visible: false } },
		);
		await screen.findByText("Disconnected");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("a console that lost its connection is not retried behind the user's back either (G2 A1 I-1)", async () => {
		stand.state = "error";
		renderTab(
			detailOf(DEBIAN),
			{ window: fakeWindow() },
			{ host: appHost("window") },
		);
		await screen.findByText("Disconnected");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.retry).not.toHaveBeenCalled();
	});
});

describe("Console tab", () => {
	it("stopped machine shows Start, not the console", async () => {
		renderTab(detailOf(HAOS));
		expect(screen.queryByTestId("screen")).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Start machine" }),
		);
		expect(mocks.power).toHaveBeenCalledWith(
			expect.objectContaining({ name: "haos", action: "start" }),
		);
	});

	it("a running machine shows the screen and the toolbar", async () => {
		renderTab(detailOf(DEBIAN));
		expect(screen.getByTestId("screen")).toBeTruthy();
		expect(await screen.findByText("Connected")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
		expect(mocks.fullscreen).toHaveBeenCalledOnce();
		await userEvent.click(screen.getByRole("button", { name: "1:1" }));
		expect(mocks.setScale).toHaveBeenCalledWith(false);
	});

	it("paste sends typed keys with the chosen layout", async () => {
		renderTab({ ...detailOf(DEBIAN), keymap: "de" });
		await userEvent.click(
			screen.getByRole("button", { name: "Paste text into the guest" }),
		);
		const dialog = await screen.findByRole("dialog");
		// The layout defaults to the machine's keymap.
		expect(
			(within(dialog).getByLabelText("Keyboard layout") as HTMLSelectElement)
				.value,
		).toBe("de");
		await userEvent.type(within(dialog).getByLabelText("Text"), "ls -l");
		await userEvent.selectOptions(
			within(dialog).getByLabelText("Keyboard layout"),
			"fr",
		);
		await userEvent.click(
			within(dialog).getByLabelText("Press Enter afterwards"),
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Send to guest" }),
		);
		expect(mocks.typeText).toHaveBeenCalledWith("ls -l\n", "fr");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("keeps the paste dialog open and names characters the layout cannot type", async () => {
		mocks.typeText.mockResolvedValue({ sent: 2, unsupported: ["€"] });
		renderTab(detailOf(DEBIAN));
		await userEvent.click(
			screen.getByRole("button", { name: "Paste text into the guest" }),
		);
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(within(dialog).getByLabelText("Text"), "a€");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Send to guest" }),
		);
		expect(
			await within(dialog).findByText(/cannot be typed with this layout/),
		).toBeTruthy();
	});

	it("the clipboard banner appears without a secure context", () => {
		secure(false);
		renderTab(detailOf(DEBIAN));
		expect(
			screen.getByText(
				"Clipboard sharing needs HTTPS or localhost; typed paste works everywhere.",
			),
		).toBeTruthy();
	});

	it("no clipboard banner and a Paste clipboard button in a secure context", async () => {
		secure(true);
		Object.defineProperty(navigator, "clipboard", {
			value: {
				readText: vi.fn().mockResolvedValue("from clipboard"),
				writeText: vi.fn(),
			},
			configurable: true,
		});
		renderTab(detailOf(DEBIAN));
		expect(screen.queryByText(/Clipboard sharing needs HTTPS/)).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Paste text into the guest" }),
		);
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Paste clipboard" }),
		);
		await waitFor(() =>
			expect(
				(within(dialog).getByLabelText("Text") as HTMLTextAreaElement).value,
			).toBe("from clipboard"),
		);
	});

	describe("send clipboard to the machine", () => {
		const readText = vi.fn();
		const SEND = "Send clipboard to the machine";
		beforeEach(() => {
			readText.mockReset().mockResolvedValue("from the browser");
			Object.defineProperty(navigator, "clipboard", {
				value: { readText, writeText: vi.fn() },
				configurable: true,
			});
		});

		it("reads the clipboard on click only and hands the text to the console", async () => {
			renderTab(detailOf(DEBIAN));
			const button = screen.getByRole("button", { name: SEND });
			// nothing is read while the console is just shown or focused
			await screen.findByText("Connected");
			fireEvent.focus(button);
			fireEvent.focus(screen.getByTestId("screen"));
			expect(readText).not.toHaveBeenCalled();
			await userEvent.click(button);
			expect(readText).toHaveBeenCalledOnce();
			await waitFor(() =>
				expect(mocks.push).toHaveBeenCalledWith("from the browser"),
			);
			expect(
				await screen.findByText(/Clipboard sent to dev-debian-01/),
			).toBeTruthy();
		});

		it("says so when the browser refuses to let the page read the clipboard", async () => {
			readText.mockRejectedValue(new DOMException("no", "NotAllowedError"));
			renderTab(detailOf(DEBIAN));
			await userEvent.click(screen.getByRole("button", { name: SEND }));
			expect(
				await screen.findByText(
					"The browser did not allow reading the clipboard; use Paste text instead",
				),
			).toBeTruthy();
			expect(mocks.push).not.toHaveBeenCalled();
		});

		it("refuses text over 1 MiB without sending it", async () => {
			readText.mockResolvedValue("x".repeat(1024 * 1024 + 1));
			renderTab(detailOf(DEBIAN));
			await userEvent.click(screen.getByRole("button", { name: SEND }));
			expect(await screen.findByText(/larger than 1 MB/)).toBeTruthy();
			expect(mocks.push).not.toHaveBeenCalled();
		});

		it("is hidden on an insecure origin", () => {
			secure(false);
			renderTab(detailOf(DEBIAN));
			expect(screen.queryByRole("button", { name: SEND })).toBeNull();
			expect(readText).not.toHaveBeenCalled();
		});

		it("is hidden when the machine has no clipboard channel", () => {
			renderTab({ ...detailOf(DEBIAN), clipboard: false });
			expect(screen.queryByRole("button", { name: SEND })).toBeNull();
		});

		it("follows the running machine while a change waits for a restart", () => {
			const { unmount } = renderTab({
				...detailOf(DEBIAN),
				clipboard: true,
				pendingRestart: ["clipboard"],
			});
			expect(screen.queryByRole("button", { name: SEND })).toBeNull();
			unmount();
			// turned off but still running with the channel: it works until the restart
			renderTab({
				...detailOf(DEBIAN),
				clipboard: false,
				pendingRestart: ["clipboard"],
			});
			expect(screen.getByRole("button", { name: SEND })).toBeTruthy();
		});

		it("is in the phone menu too", async () => {
			mockViewport(false);
			renderTab(detailOf(DEBIAN));
			await userEvent.click(
				screen.getByRole("button", { name: "More console actions" }),
			);
			await userEvent.click(await screen.findByRole("button", { name: SEND }));
			await waitFor(() => expect(mocks.push).toHaveBeenCalledOnce());
		});
	});

	it("Ctrl+Alt+Del asks first on Linux and sends at once on Windows", async () => {
		const { unmount } = renderTab(detailOf(DEBIAN));
		await userEvent.click(
			screen.getByRole("button", { name: /Ctrl\+Alt\+Del/ }),
		);
		expect(mocks.sendCtrlAltDel).not.toHaveBeenCalled();
		await userEvent.click(
			await screen.findByRole("button", { name: "Send and restart" }),
		);
		expect(mocks.sendCtrlAltDel).toHaveBeenCalledOnce();
		unmount();
		mocks.sendCtrlAltDel.mockClear();
		renderTab(detailOf(WIN11));
		await userEvent.click(
			screen.getByRole("button", { name: /Ctrl\+Alt\+Del/ }),
		);
		expect(mocks.sendCtrlAltDel).toHaveBeenCalledOnce();
	});

	it("the keys menu sends a key", async () => {
		renderTab(detailOf(DEBIAN));
		await userEvent.click(screen.getByRole("button", { name: "Keys" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Esc" }));
		expect(mocks.sendKeys).toHaveBeenCalledWith([
			expect.objectContaining({ code: "Escape" }),
		]);
	});

	it("the phone helper keys send Ctrl as a sticky modifier", async () => {
		mockViewport(false);
		renderTab(detailOf(DEBIAN));
		await userEvent.click(
			screen.getByRole("button", { name: "Show helper keys" }),
		);
		const bar = screen.getByRole("toolbar", { name: "Helper keys" });
		await userEvent.click(within(bar).getByRole("button", { name: "Ctrl" }));
		await userEvent.click(within(bar).getByRole("button", { name: "/" }));
		expect(mocks.sendKeys).toHaveBeenCalledWith([
			expect.objectContaining({ code: "ControlLeft", down: true }),
			expect.objectContaining({ keysym: 0x2f }),
			expect.objectContaining({ code: "ControlLeft", down: false }),
		]);
		await userEvent.click(within(bar).getByRole("button", { name: "Esc" }));
		expect(mocks.sendKeys).toHaveBeenLastCalledWith([
			expect.objectContaining({ code: "Escape" }),
		]);
	});

	it("has no accessibility violations", async () => {
		const { container } = renderTab(detailOf(DEBIAN));
		await screen.findByText("Connected");
		const results = await axe(container);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});
