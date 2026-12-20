import {
	type AppRef,
	type DesktopPrefs,
	defaultDesktopPrefs,
	PHONE_DOCK_MAX_SLOTS,
	type ServiceApp,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	ScreenTitleBar,
} from "@/features/native/ScreenChrome";
import { OpenServiceProvider } from "@/lib/open-service";
import { type WindowApi, WindowContext } from "@/lib/window";
import BrowserApp, { MAX_TABS } from "./BrowserApp";
import { clearBrowserTabRequests, requestBrowserTab } from "./browser-launch";
import { DesktopProvider } from "./context";
import { claimFrame, MAX_SERVICE_FRAMES, resetFrames } from "./frames";
import { desktopPrefsKey } from "./prefs-api";
import { testController } from "./test-utils";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	status: vi.fn(),
	open: vi.fn(),
	probe: vi.fn(),
	sources: vi.fn(),
	prefs: vi.fn(),
	prefsSet: vi.fn(),
	create: vi.fn(),
	totp: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		network: { gateway: { status: { query: mocks.status } } },
		totp: { status: { query: mocks.totp } },
		desktop: {
			services: {
				list: { query: mocks.list },
				open: { mutate: mocks.open },
				probe: { mutate: mocks.probe },
			},
			sources: { list: { query: mocks.sources } },
			prefs: { get: { query: mocks.prefs }, set: { mutate: mocks.prefsSet } },
			apps: { create: { mutate: mocks.create } },
		},
	},
}));

const PANEL = "https://neo.lab.example.test";
const svc = (over: Partial<ServiceApp>): ServiceApp => ({
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "Wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
	...over,
});
const WIKI = svc({});
const NAS = svc({
	routeId: "bbbbbbbbbbbb",
	label: "nas",
	title: "NAS",
	origin: "https://nas.lab.example.test",
	owner: { kind: "machine", name: "nas" },
	auth: "none",
});

function renderBrowser() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<BrowserApp panelOrigin={PANEL} />
		</QueryClientProvider>,
	);
}
const frames = () => document.querySelectorAll("iframe");
const bar = () => screen.getByRole("textbox", { name: "Address" });

async function go(address: string) {
	fireEvent.change(bar(), { target: { value: address } });
	fireEvent.submit(bar().closest("form") as HTMLFormElement);
	await act(async () => {});
}

let openSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	resetFrames();
	clearBrowserTabRequests();
	mocks.features
		.mockReset()
		.mockResolvedValue(["desktop", "desktop.services", "gateway"]);
	mocks.list.mockReset().mockResolvedValue([WIKI, NAS]);
	mocks.status.mockReset().mockResolvedValue({
		names: { base: "example.test", sub: "lab" },
	});
	mocks.open.mockReset().mockResolvedValue({
		url: "https://wiki.lab.example.test/.well-known/neo-desktop/enter?t=x&next=%2F",
		expiresAt: 1,
	});
	mocks.probe.mockReset().mockResolvedValue({});
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
	mocks.sources
		.mockReset()
		.mockResolvedValue({ publicNames: [], direct: [], candidates: [] });
	openSpy = vi.spyOn(window, "open").mockReturnValue(null);
});

describe("Browser app", () => {
	it("starts on a page with the apps of the gateway and a note about external addresses", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		expect(screen.getByRole("button", { name: /NAS/ })).toBeTruthy();
		expect(screen.getByText(/open in a new browser/i)).toBeTruthy();
		expect(frames()).toHaveLength(0);
	});

	it("an app card opens it in the tab, framed, and the bar shows the address neod loaded", async () => {
		renderBrowser();
		fireEvent.click(await screen.findByRole("button", { name: /NAS/ }));
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		expect(frames()[0]?.getAttribute("src")).toBe(
			"https://nas.lab.example.test/",
		);
		expect((bar() as HTMLInputElement).value).toBe(
			"https://nas.lab.example.test",
		);
		expect(screen.getByRole("tab", { name: "NAS" })).toBeTruthy();
	});

	it("a neod address typed into the bar is framed with its path and a ticket", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test/docs/a?x=1#top");
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: "aaaaaaaaaaaa",
			next: "/docs/a?x=1#top",
		});
		expect(openSpy).not.toHaveBeenCalled();
	});

	it("an external address opens a real tab with no handle on neod, says so, and is never framed", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://example.com/page?q=1");
		expect(openSpy).toHaveBeenCalledWith(
			"https://example.com/page?q=1",
			"_blank",
			"noopener,noreferrer",
		);
		expect(frames()).toHaveLength(0);
		expect(screen.getByText("example.com opened in a new tab")).toBeTruthy();
		expect(
			screen.getByText(/Every other address opens in a browser tab/),
		).toBeTruthy();
	});

	it("a device on the LAN opens in a tab too, explained, never framed", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("http://192.168.1.50:8123");
		expect(openSpy).toHaveBeenCalledWith(
			"http://192.168.1.50:8123/",
			"_blank",
			"noopener,noreferrer",
		);
		expect(frames()).toHaveLength(0);
		expect(screen.getByText(/device on your network/)).toBeTruthy();
	});

	it("hostile addresses open nothing and frame nothing", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		const cases: [string, RegExp][] = [
			["javascript:alert(1)", /Only http and https/],
			["data:text/html,<script>alert(1)</script>", /Only http and https/],
			["file:///etc/passwd", /Only http and https/],
			["blob:https://wiki.lab.example.test/abc", /Only http and https/],
			["https://wiki.lab.example.test@evil.test/", /user name or password/],
			["http://127.0.0.1:8080", /this device or a special network/],
			["http://169.254.169.254/latest", /special network/],
			["http://127.0.0.1.nip.io", /point at an IP address/],
			["http://[::1]/", /IPv6/],
			["https://ghost.lab.example.test", /No app has that name/],
			["http://wiki.lab.example.test", /https/],
			["https://wiki.lab.example.test:8443", /no port/],
			["https://wiki.lab.example.test//evil.test", /path/],
		];
		for (const [address, message] of cases) {
			await go(address);
			expect(screen.getByText(message), address).toBeTruthy();
			expect(frames(), address).toHaveLength(0);
		}
		expect(openSpy).not.toHaveBeenCalled();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("neod itself is never opened in the Browser", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		for (const address of [PANEL, "neo.lab.example.test/home"]) {
			await go(address);
			expect(frames(), address).toHaveLength(0);
		}
		expect(screen.getByText("That is neod itself")).toBeTruthy();
		expect(openSpy).not.toHaveBeenCalled();
	});

	it("tabs: new, switch, close; every tab keeps its own page, and the last one resets", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		fireEvent.click(
			screen.getAllByRole("button", { name: /Wiki/ })[0] as HTMLElement,
		);
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		fireEvent.click(screen.getByRole("button", { name: "New tab" }));
		expect(screen.getAllByRole("tab")).toHaveLength(2);
		expect((bar() as HTMLInputElement).value).toBe("");
		// the first tab's frame stays alive while the second is shown
		expect(frames()).toHaveLength(1);
		await go("https://example.com");
		fireEvent.click(screen.getByRole("tab", { name: "Wiki" }));
		expect((bar() as HTMLInputElement).value).toBe(
			"https://wiki.lab.example.test",
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Close tab example.com" }),
		);
		expect(screen.getAllByRole("tab")).toHaveLength(1);
		fireEvent.click(screen.getByRole("button", { name: "Close tab Wiki" }));
		expect(screen.getAllByRole("tab")).toHaveLength(1);
		expect(screen.getByRole("tab", { name: "New tab" })).toBeTruthy();
		expect(frames()).toHaveLength(0);
	});

	it("at most eight tabs", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		const add = screen.getByRole("button", { name: "New tab" });
		for (let i = 0; i < MAX_TABS + 2; i++) fireEvent.click(add);
		expect(screen.getAllByRole("tab")).toHaveLength(MAX_TABS);
		expect((add as HTMLButtonElement).disabled).toBe(true);
	});

	it("Home goes back to the start page and Reload fetches a fresh ticket", async () => {
		renderBrowser();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test");
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		await act(async () => {});
		fireEvent.click(screen.getByRole("button", { name: "Reload" }));
		await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledTimes(2));
		fireEvent.click(screen.getByRole("button", { name: "Home" }));
		expect(frames()).toHaveLength(0);
		expect(
			within(document.querySelector(".br-start") as HTMLElement).getByText(
				"Apps",
			),
		).toBeTruthy();
	});

	it("without a gateway nothing is a neod address and external still works", async () => {
		mocks.list.mockResolvedValue([]);
		mocks.status.mockResolvedValue({ names: null });
		renderBrowser();
		await screen.findByText(/No app is published/);
		await go("https://wiki.lab.example.test");
		expect(openSpy).toHaveBeenCalledWith(
			"https://wiki.lab.example.test/",
			"_blank",
			"noopener,noreferrer",
		);
		expect(frames()).toHaveLength(0);
	});
});

describe("Browser app: apps the owner set to open in a Browser tab (milestone AI)", () => {
	function renderTabbed(overrides: Record<string, { openIn: "tab" }>) {
		const controller = testController();
		controller.prefs.set({ ...controller.prefs.get(), overrides });
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		return render(
			<QueryClientProvider client={queryClient}>
				<DesktopProvider controller={controller}>
					<BrowserApp panelOrigin={PANEL} />
				</DesktopProvider>
			</QueryClientProvider>,
		);
	}

	it("a card opens a real tab with the ticket and creates no frame", async () => {
		renderTabbed({ "svc:aaaaaaaaaaaa": { openIn: "tab" } });
		fireEvent.click(await screen.findByRole("button", { name: /Wiki/ }));
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledOnce());
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: "aaaaaaaaaaaa",
			next: "/",
		});
		expect(openSpy.mock.calls[0]?.[0]).toContain(
			"/.well-known/neo-desktop/enter",
		);
		expect(openSpy.mock.calls[0]?.[2]).toBe("noopener,noreferrer");
		expect(frames()).toHaveLength(0);
		expect(screen.getByText("Wiki opened in a browser tab")).toBeTruthy();
	});

	it("a typed neod address of such an app opens a tab with its path, not a frame", async () => {
		renderTabbed({ "svc:aaaaaaaaaaaa": { openIn: "tab" } });
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test/docs/a");
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledOnce());
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: "aaaaaaaaaaaa",
			next: "/docs/a",
		});
		expect(frames()).toHaveLength(0);
	});

	it("an app open to everyone opens at its address without a ticket; the others are still framed", async () => {
		renderTabbed({ "svc:bbbbbbbbbbbb": { openIn: "tab" } });
		fireEvent.click(await screen.findByRole("button", { name: /NAS/ }));
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledOnce());
		expect(openSpy.mock.calls[0]?.[0]).toBe("https://nas.lab.example.test/");
		expect(mocks.open).not.toHaveBeenCalled();
		// another app of the list is framed as before
		fireEvent.click(screen.getByRole("button", { name: "Home" }));
		fireEvent.click(await screen.findByRole("button", { name: /Wiki/ }));
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
	});

	it("a refused ticket shows the server's message in the tab and opens nothing", async () => {
		mocks.open.mockRejectedValue(
			new Error("Desktop apps need the gateway: lock the panel to it"),
		);
		renderTabbed({ "svc:aaaaaaaaaaaa": { openIn: "tab" } });
		fireEvent.click(await screen.findByRole("button", { name: /Wiki/ }));
		expect(
			await screen.findByText(/Desktop apps need the gateway: lock the panel/),
		).toBeTruthy();
		expect(openSpy).not.toHaveBeenCalled();
		expect(frames()).toHaveLength(0);
	});

	it("'Open again' does not hide a refusal: the server's message replaces the page", async () => {
		renderTabbed({ "svc:aaaaaaaaaaaa": { openIn: "tab" } });
		fireEvent.click(await screen.findByRole("button", { name: /Wiki/ }));
		fireEvent.click(await screen.findByRole("button", { name: "Open again" }));
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
		// the gateway lock goes away between the two clicks
		mocks.open.mockRejectedValue(
			new Error("Desktop apps need the gateway: lock the panel to it"),
		);
		fireEvent.click(screen.getByRole("button", { name: "Open again" }));
		expect(
			await screen.findByText(/Desktop apps need the gateway: lock the panel/),
		).toBeTruthy();
		expect(openSpy).toHaveBeenCalledTimes(2);
	});
});

/** A Browser window the way `WindowFrame` runs it: its screen chrome draws the title bar, `useWindow` is set. */
function renderInWindow(
	openService?: (routeId: string) => void,
	key = "browser",
) {
	const controller = testController();
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const api = { id: "w1", key } as unknown as WindowApi;
	const page = (
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<DesktopProvider controller={controller}>
						<WindowContext.Provider value={{ window: api, visible: true }}>
							<ScreenChromeProvider>
								<div data-testid="bar">
									<ScreenTitleBar titleId="t" fallback="Browser" />
								</div>
								<BrowserApp panelOrigin={PANEL} />
							</ScreenChromeProvider>
						</WindowContext.Provider>
					</DesktopProvider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>
	);
	return render(
		openService ? (
			<OpenServiceProvider value={openService}>{page}</OpenServiceProvider>
		) : (
			page
		),
	);
}
const titleBar = () => within(screen.getByTestId("bar"));

describe("Browser app in a window (native UI B1.1)", () => {
	it("the tab strip, New tab and Add app are in the title bar, not in the page", async () => {
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		expect(titleBar().getByRole("tablist", { name: "Tabs" })).toBeTruthy();
		expect(titleBar().getByRole("tab", { name: "New tab" })).toBeTruthy();
		expect(titleBar().getByRole("button", { name: "New tab" })).toBeTruthy();
		expect(
			await titleBar().findByRole("button", { name: "Add app" }),
		).toBeTruthy();
		const page = document.querySelector(".br") as HTMLElement;
		expect(within(page).queryByRole("tablist")).toBeNull();
		// the window's page is an app of its own: the Browser
		expect(page.closest('[data-app-frame="browser"]')).not.toBeNull();
	});

	it("Add app and New tab do not share an icon in the title bar", async () => {
		renderInWindow();
		const addApp = await titleBar().findByRole("button", { name: "Add app" });
		const newTab = titleBar().getByRole("button", { name: "New tab" });
		expect(addApp.querySelector("svg")?.outerHTML).toBeTruthy();
		expect(addApp.querySelector("svg")?.outerHTML).not.toBe(
			newTab.querySelector("svg")?.outerHTML,
		);
	});

	it("the title bar's New tab adds a tab, at most eight, and Close tab closes one", async () => {
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		const add = () => titleBar().getByRole("button", { name: "New tab" });
		for (let i = 0; i < MAX_TABS + 2; i++) fireEvent.click(add());
		expect(titleBar().getAllByRole("tab")).toHaveLength(MAX_TABS);
		expect((add() as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(
			titleBar().getAllByRole("button", { name: /Close tab/ })[0] as Element,
		);
		expect(titleBar().getAllByRole("tab")).toHaveLength(MAX_TABS - 1);
	});

	it("a start page tile opens the app's own window and adds no Browser tab or frame", async () => {
		const openService = vi.fn();
		renderInWindow(openService);
		fireEvent.click(await screen.findByRole("button", { name: /Wiki/ }));
		expect(openService).toHaveBeenCalledWith("aaaaaaaaaaaa");
		expect(titleBar().getAllByRole("tab")).toHaveLength(1);
		expect(titleBar().getByRole("tab", { name: "New tab" })).toBeTruthy();
		expect(frames()).toHaveLength(0);
	});

	it("a page opened in the first tab after a second launch keeps both tabs", async () => {
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		act(() => requestBrowserTab());
		expect(titleBar().getAllByRole("tab")).toHaveLength(2);
		fireEvent.click(titleBar().getAllByRole("tab")[0] as Element);
		await go("https://wiki.lab.example.test/docs");
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		expect(titleBar().getAllByRole("tab")).toHaveLength(2);
		expect(titleBar().getAllByRole("tab")[0]?.textContent).toBe("Wiki");
		expect(titleBar().getAllByRole("tab")[1]?.textContent).toBe("New tab");
	});

	it("a launch of the Browser that is open adds a tab with an empty address, up to eight", async () => {
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://example.com");
		act(() => requestBrowserTab());
		expect(titleBar().getAllByRole("tab")).toHaveLength(2);
		expect((bar() as HTMLInputElement).value).toBe("");
		for (let i = 0; i < MAX_TABS + 2; i++) act(() => requestBrowserTab());
		expect(titleBar().getAllByRole("tab")).toHaveLength(MAX_TABS);
	});

	it("two launches that waited for the window to mount add two tabs", async () => {
		requestBrowserTab();
		requestBrowserTab();
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		expect(titleBar().getAllByRole("tab")).toHaveLength(3);
	});

	it("a window of an old layout (key browser:2) does not take the launch of the Browser", async () => {
		renderInWindow(undefined, "browser:2");
		await screen.findByRole("button", { name: /Wiki/ });
		act(() => requestBrowserTab());
		expect(titleBar().getAllByRole("tab")).toHaveLength(1);
	});

	it("a typed neod address still frames in a tab; a typed website opens a real tab with its note", async () => {
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test/docs");
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		expect(titleBar().getByRole("tab", { name: "Wiki" })).toBeTruthy();
		fireEvent.click(titleBar().getByRole("button", { name: "New tab" }));
		await go("https://example.com/");
		expect(screen.getByText("example.com opened in a new tab")).toBeTruthy();
		expect(frames()).toHaveLength(1);
	});

	it("Add app in the title bar opens the Add app dialog inside the Browser, and Cancel closes it", async () => {
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		fireEvent.click(await titleBar().findByRole("button", { name: "Add app" }));
		const dialog = await screen.findByRole("dialog", { name: /Add app/ });
		expect(within(dialog).getByLabelText("Name")).toBeTruthy();
		expect(within(dialog).getByLabelText("Address")).toBeTruthy();
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("without the desktop feature there is no Add app", async () => {
		mocks.features.mockResolvedValue(["desktop.services", "gateway"]);
		renderInWindow();
		await vi.waitFor(() => expect(mocks.features).toHaveBeenCalled());
		await act(async () => {});
		expect(titleBar().queryByRole("button", { name: "Add app" })).toBeNull();
	});

	it("the ninth frame of the desktop shows 'Too many apps are open'", async () => {
		for (let i = 0; i < MAX_SERVICE_FRAMES; i++) claimFrame(Symbol("held"));
		renderInWindow();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test");
		expect(await screen.findByText("Too many apps are open")).toBeTruthy();
		expect(frames()).toHaveLength(0);
	});
});

/** The Browser the way the phone shell hosts it (`ComponentApp`): an app host of kind "phone", no window. */
function renderOnPhone(
	openService?: (routeId: string) => void,
	/** The server preferences as the shell has loaded them (the query cache of the phone). */
	cached?: DesktopPrefs,
) {
	const setImmersive = vi.fn();
	const host: AppHost = {
		kind: "phone",
		app: "browser",
		wide: false,
		visible: true,
		setImmersive,
		setBadge: vi.fn(),
		back: vi.fn(),
	};
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	if (cached) queryClient.setQueryData(desktopPrefsKey, cached);
	const page = (
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<AppHostContext.Provider value={host}>
						<BrowserApp panelOrigin={PANEL} />
					</AppHostContext.Provider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>
	);
	const view = render(
		openService ? (
			<OpenServiceProvider value={openService}>{page}</OpenServiceProvider>
		) : (
			page
		),
	);
	return { ...view, setImmersive };
}
const topBar = () => within(document.querySelector(".nx-nav") as HTMLElement);

describe("Browser app on the phone (native UI B1.4)", () => {
	beforeEach(() => {
		mocks.prefs.mockReset().mockResolvedValue(defaultDesktopPrefs());
	});

	it("the start page has the navigation bar with Add app and Tabs, no inline tab strip, and keeps the dock", async () => {
		const { setImmersive } = renderOnPhone();
		await screen.findByRole("button", { name: /Wiki/ });
		expect(topBar().getByText("New tab")).toBeTruthy();
		expect(
			await topBar().findByRole("button", { name: "Add app" }),
		).toBeTruthy();
		expect(topBar().getByRole("button", { name: "Tabs" })).toBeTruthy();
		expect(document.querySelector(".br > .br-tabs")).toBeNull();
		expect(setImmersive).not.toHaveBeenCalledWith(true);
	});

	it("an open page is immersive with a top bar (back, the tab's title); Back returns to the start page", async () => {
		const { setImmersive } = renderOnPhone();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test/docs");
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		expect(setImmersive).toHaveBeenCalledWith(true);
		expect(topBar().getByText("Wiki")).toBeTruthy();
		fireEvent.click(topBar().getByRole("button", { name: "Back to Apps" }));
		expect(frames()).toHaveLength(0);
		expect(setImmersive).toHaveBeenLastCalledWith(false);
		expect(topBar().getByText("New tab")).toBeTruthy();
	});

	it("the tab sheet lists the tabs, switches between them, opens a new one and closes one", async () => {
		renderOnPhone();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test");
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		fireEvent.click(topBar().getByRole("button", { name: "Tabs" }));
		const sheet = await screen.findByRole("dialog", { name: "Tabs" });
		expect(within(sheet).getAllByRole("tab")).toHaveLength(1);
		fireEvent.click(within(sheet).getByRole("button", { name: "New tab" }));
		await vi.waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Tabs" })).toBeNull(),
		);
		// the new tab is the start page: the first tab's frame stays alive behind it
		expect(topBar().getByText("New tab")).toBeTruthy();
		expect(frames()).toHaveLength(1);
		fireEvent.click(topBar().getByRole("button", { name: "Tabs" }));
		const again = await screen.findByRole("dialog", { name: "Tabs" });
		expect(within(again).getAllByRole("tab")).toHaveLength(2);
		fireEvent.click(within(again).getByRole("tab", { name: "Wiki" }));
		await vi.waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Tabs" })).toBeNull(),
		);
		expect(topBar().getByText("Wiki")).toBeTruthy();
		fireEvent.click(topBar().getByRole("button", { name: "Tabs" }));
		const last = await screen.findByRole("dialog", { name: "Tabs" });
		fireEvent.click(
			within(last).getByRole("button", { name: "Close tab New tab" }),
		);
		expect(within(last).getAllByRole("tab")).toHaveLength(1);
	});

	it("the sheet's New tab stops at eight tabs", async () => {
		renderOnPhone();
		await screen.findByRole("button", { name: /Wiki/ });
		for (let i = 0; i < MAX_TABS - 1; i++) {
			fireEvent.click(topBar().getByRole("button", { name: "Tabs" }));
			const sheet = await screen.findByRole("dialog", { name: "Tabs" });
			fireEvent.click(within(sheet).getByRole("button", { name: "New tab" }));
			await vi.waitFor(() =>
				expect(screen.queryByRole("dialog", { name: "Tabs" })).toBeNull(),
			);
		}
		fireEvent.click(topBar().getByRole("button", { name: "Tabs" }));
		const sheet = await screen.findByRole("dialog", { name: "Tabs" });
		expect(within(sheet).getAllByRole("tab")).toHaveLength(MAX_TABS);
		expect(
			(
				within(sheet).getByRole("button", {
					name: "New tab",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("Add app is a sheet over the Browser", async () => {
		renderOnPhone();
		await screen.findByRole("button", { name: /Wiki/ });
		fireEvent.click(await topBar().findByRole("button", { name: "Add app" }));
		const dialog = await screen.findByRole("dialog", { name: /Add app/ });
		expect(dialog.getAttribute("data-phone")).toBe("sheet");
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	/** Add app in the sheet: a name and an address, "Pin to the Dock" left on, saved. */
	async function addAppPinned() {
		fireEvent.click(await topBar().findByRole("button", { name: "Add app" }));
		const dialog = await screen.findByRole("dialog", { name: /Add app/ });
		fireEvent.change(within(dialog).getByLabelText("Name"), {
			target: { value: "Docs" },
		});
		fireEvent.change(within(dialog).getByLabelText("Address"), {
			target: { value: "https://example.org/" },
		});
		fireEvent.click(within(dialog).getByRole("button", { name: "Add app" }));
	}
	const SAVED_APP = {
		id: "dddddddddddd",
		title: "Docs",
		url: "https://example.org/",
		icon: { kind: "builtin", name: "globe" },
		route: null,
		createdAt: 1,
		updatedAt: 1,
	};
	const pinsOf = (n: number): AppRef[] =>
		Array.from(
			{ length: n },
			(_, i) => `app:${String(i).padStart(12, "0")}`,
		) as AppRef[];
	const withPins = (pins: AppRef[]): DesktopPrefs => ({
		...defaultDesktopPrefs(),
		phoneDock: { ...defaultDesktopPrefs().phoneDock, pins },
	});

	it("Pin to the Dock adds the new app to the phone dock's pins", async () => {
		mocks.create.mockResolvedValue(SAVED_APP);
		mocks.prefs.mockResolvedValue(withPins([]));
		mocks.prefsSet.mockImplementation(async (next: DesktopPrefs) => next);
		renderOnPhone();
		await addAppPinned();
		await vi.waitFor(
			() =>
				expect(mocks.prefsSet).toHaveBeenCalledWith(
					expect.objectContaining({
						phoneDock: expect.objectContaining({
							pins: ["app:dddddddddddd"],
						}),
					}),
				),
			{ timeout: 3000 },
		);
	});

	it("Pin to the Dock says so when the phone dock has no free slot, and the app is still added", async () => {
		mocks.create.mockResolvedValue(SAVED_APP);
		mocks.prefs.mockResolvedValue(withPins(pinsOf(PHONE_DOCK_MAX_SLOTS - 1)));
		renderOnPhone();
		await addAppPinned();
		expect(await screen.findByText(/dock is full/i)).toBeTruthy();
		expect(mocks.create).toHaveBeenCalledOnce();
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 400));
		});
		expect(mocks.prefsSet).not.toHaveBeenCalled();
	});

	it("an app the owner set to open in a tab, typed into the address bar, opens a real tab and makes no frame", async () => {
		const prefs = defaultDesktopPrefs();
		renderOnPhone(undefined, {
			...prefs,
			overrides: { "svc:aaaaaaaaaaaa": { openIn: "tab" } },
		});
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test/docs");
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledOnce());
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: "aaaaaaaaaaaa",
			next: "/docs",
		});
		expect(frames()).toHaveLength(0);
	});

	it("without the server's preferences in the cache the same address is framed", async () => {
		renderOnPhone();
		await screen.findByRole("button", { name: /Wiki/ });
		await go("https://wiki.lab.example.test/docs");
		await vi.waitFor(() => expect(frames()).toHaveLength(1));
		expect(openSpy).not.toHaveBeenCalled();
	});

	it("a start page tile opens the app as an app of its own, not as a tab", async () => {
		const openService = vi.fn();
		renderOnPhone(openService);
		fireEvent.click(await screen.findByRole("button", { name: /Wiki/ }));
		expect(openService).toHaveBeenCalledWith("aaaaaaaaaaaa");
		expect(frames()).toHaveLength(0);
	});
});
