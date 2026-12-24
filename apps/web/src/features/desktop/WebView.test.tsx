import type { ServiceApp } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import { servicesKey } from "@/features/services/queries";
import { MAX_SERVICE_FRAMES, resetFrames } from "./frames";
import { HIDDEN_UNLOAD_MS, WebView, type WebViewProps } from "./WebView";
import { FRAME_ALLOW, FRAME_SANDBOX, WATCHDOG_MS } from "./webview-model";

const mocks = vi.hoisted(() => ({
	open: vi.fn(),
	probe: vi.fn(),
	action: vi.fn(),
	wait: vi.fn(),
}));
vi.mock("@/features/docker/wait-for-job", () => ({
	waitForJob: mocks.wait,
	jobDidNotSucceed: (job: { state?: string } | null) =>
		job !== null && job.state !== "succeeded",
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: { action: { mutate: mocks.action } },
		desktop: {
			services: {
				open: { mutate: mocks.open },
				probe: { mutate: mocks.probe },
			},
		},
	},
}));

const PANEL = "https://neo.lab.example.test";
const SERVICE: ServiceApp = {
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "Wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
};
const ticketUrl = (t: string, origin = SERVICE.origin) =>
	`${origin}/.well-known/neo-desktop/enter?t=${t}&next=%2F`;

function view(
	props: Partial<WebViewProps> = {},
	go: (href: string) => void = () => {},
) {
	const queryClient = new QueryClient();
	const ui = (p: Partial<WebViewProps>) => (
		<GoOverrideContext.Provider value={go}>
			<QueryClientProvider client={queryClient}>
				<WebView service={SERVICE} panelOrigin={PANEL} {...p} />
			</QueryClientProvider>
		</GoOverrideContext.Provider>
	);
	const result = render(ui(props));
	return {
		...result,
		queryClient,
		rerenderWith: (p: Partial<WebViewProps>) => result.rerender(ui(p)),
		frame: () => result.container.querySelector("iframe"),
	};
}

/** A message the way the 401 page of the listener posts it. */
function authSignal(
	frame: HTMLIFrameElement | null,
	over: Partial<MessageEventInit> = {},
) {
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: { type: "neo-svc-auth" },
				origin: SERVICE.origin,
				source: frame?.contentWindow ?? null,
				...over,
			}),
		);
	});
}

const flush = () => act(async () => {});

/** The frame, once the effects of its render have run (the watchdog timer starts in one). */
async function framed() {
	const el = await screen.findByTitle("Wiki");
	await flush();
	return el;
}

beforeEach(() => {
	resetFrames();
	mocks.open.mockReset().mockResolvedValue({
		url: ticketUrl("t1"),
		expiresAt: Date.now() + 30_000,
	});
	mocks.probe.mockReset().mockResolvedValue({});
	mocks.action.mockReset().mockResolvedValue({ jobId: "j1" });
	mocks.wait.mockReset().mockResolvedValue({ state: "succeeded" });
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout"],
		shouldAdvanceTime: true,
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("WebView: an app behind neod's sign-in", () => {
	it("is framed with a ticket, and a dead grant fetches a new one", async () => {
		const { frame } = view({ service: { ...SERVICE, auth: "login" } });
		const el = await framed();
		expect(el.getAttribute("src")).toBe(ticketUrl("t1"));
		fireEvent.load(el);
		mocks.open.mockResolvedValueOnce({ url: ticketUrl("t2"), expiresAt: 1 });
		authSignal(frame());
		act(() => {
			vi.advanceTimersByTime(0);
		});
		await flush();
		expect((await framed()).getAttribute("src")).toBe(ticketUrl("t2"));
	});
});

describe("WebView: the frame and the ticket", () => {
	it("asks for a ticket and frames the app with the exact attributes", async () => {
		const { frame } = view({ path: "/docs?x=1" });
		const el = await framed();
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: SERVICE.routeId,
			next: "/docs?x=1",
		});
		expect(el).toBe(frame());
		expect(el.getAttribute("src")).toBe(ticketUrl("t1"));
		expect(el.getAttribute("sandbox")).toBe(FRAME_SANDBOX);
		expect(el.getAttribute("sandbox")).not.toContain("top-navigation");
		expect(el.getAttribute("allow")).toBe(FRAME_ALLOW);
		expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(el.getAttribute("loading")).toBe("eager");
	});

	it("an open app needs no ticket: its own address is framed", async () => {
		view({ service: { ...SERVICE, auth: "none" }, path: "/a" });
		const el = await framed();
		expect(mocks.open).not.toHaveBeenCalled();
		expect(el.getAttribute("src")).toBe("https://wiki.lab.example.test/a");
	});

	it("a ticket URL for another origin or path is never framed", async () => {
		for (const url of [
			ticketUrl("t", "https://evil.test"),
			"https://wiki.lab.example.test/other?t=1",
			"javascript:alert(1)",
			"not a url",
		]) {
			mocks.open.mockResolvedValueOnce({ url, expiresAt: 1 });
			const { frame, unmount } = view();
			await screen.findByText("This app could not be opened");
			expect(frame()).toBeNull();
			unmount();
		}
	});

	it("a path that is not a path of the app is refused before any ticket is spent", async () => {
		view({ path: "//evil.test" });
		await screen.findByText("This app could not be opened");
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("shows the server's reason and offers the network settings when the gateway is the problem", async () => {
		mocks.open.mockRejectedValueOnce(
			new Error("Desktop apps need the gateway: lock the panel to it"),
		);
		view();
		await screen.findByText(/Desktop apps need the gateway/);
		expect(screen.getByText("Network settings")).toBeTruthy();
		expect(screen.queryByTitle("Wiki")).toBeNull();
	});

	it("Try again asks for a new ticket", async () => {
		mocks.open.mockRejectedValueOnce(new Error("boom"));
		view();
		await screen.findByText("boom");
		fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(2);
	});

	it("a new reload key reloads the frame with a fresh ticket", async () => {
		const { rerenderWith } = view({ reloadKey: 0 });
		await framed();
		mocks.open.mockResolvedValueOnce({ url: ticketUrl("t2"), expiresAt: 1 });
		rerenderWith({ reloadKey: 1 });
		await flush();
		expect(mocks.open).toHaveBeenCalledTimes(2);
		expect((await framed()).getAttribute("src")).toBe(ticketUrl("t2"));
	});

	it("unloading removes the frame; showing it again asks for a new ticket", async () => {
		const { rerenderWith, frame } = view();
		await framed();
		rerenderWith({ unloaded: true });
		await flush();
		expect(frame()).toBeNull();
		rerenderWith({ unloaded: false });
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(2);
	});
});

describe("WebView: a hidden page", () => {
	let visibility: "visible" | "hidden" = "visible";
	const setVisibility = (next: "visible" | "hidden") => {
		visibility = next;
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
	};
	beforeEach(() => {
		visibility = "visible";
		vi.spyOn(document, "visibilityState", "get").mockImplementation(
			() => visibility,
		);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps the frame for a quick look at another tab", async () => {
		const { frame } = view();
		await framed();
		vi.useFakeTimers();
		setVisibility("hidden");
		act(() => {
			vi.advanceTimersByTime(HIDDEN_UNLOAD_MS - 1000);
		});
		setVisibility("visible");
		act(() => {
			vi.advanceTimersByTime(HIDDEN_UNLOAD_MS * 2);
		});
		expect(frame()).not.toBeNull();
		expect(mocks.open).toHaveBeenCalledTimes(1);
	});

	it("never unloads the frame of VS Code, a custom app or a machine's app", async () => {
		const owners: ServiceApp["owner"][] = [
			{ kind: "vscode", name: "dev" },
			{ kind: "app", name: "wiki" },
			{ kind: "machine", name: "web01" },
		];
		for (const owner of owners) {
			const { frame, unmount } = view({ service: { ...SERVICE, owner } });
			await framed();
			vi.useFakeTimers();
			setVisibility("hidden");
			act(() => {
				vi.advanceTimersByTime(HIDDEN_UNLOAD_MS * 4);
			});
			expect(frame()).not.toBeNull();
			setVisibility("visible");
			vi.useRealTimers();
			unmount();
			resetFrames();
		}
	});

	it("unloads the frame after the delay and reloads it with a new ticket as soon as the page is visible", async () => {
		const { frame } = view();
		await framed();
		vi.useFakeTimers();
		setVisibility("hidden");
		act(() => {
			vi.advanceTimersByTime(HIDDEN_UNLOAD_MS - 1);
		});
		expect(frame()).not.toBeNull();
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(frame()).toBeNull();
		setVisibility("visible");
		vi.useRealTimers();
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(2);
	});
});

describe("WebView: states that are not a frame", () => {
	it("never frames the panel's own origin or host", async () => {
		const { frame } = view({
			service: { ...SERVICE, origin: PANEL },
		});
		await screen.findByText("neod will not frame this address");
		expect(frame()).toBeNull();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("never frames an address of another site (the grant cookie would never arrive)", async () => {
		const { frame } = view({ panelOrigin: "http://127.0.0.1:8080" });
		await screen.findByText("Open neod at its own name to use apps in windows");
		expect(frame()).toBeNull();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("never frames plain http", async () => {
		const { frame } = view({
			service: { ...SERVICE, origin: "http://wiki.lab.example.test" },
		});
		await screen.findByText("neod will not frame this address");
		expect(frame()).toBeNull();
	});

	it("every internal app is framed, whatever the probe saw (the gateway sets the framing policy, FA)", async () => {
		for (const frame of ["ok", "unknown"] as const) {
			const { frame: el, unmount } = view({
				service: { ...SERVICE, frame },
			});
			await framed();
			expect(el()).not.toBeNull();
			expect(screen.queryByText(/cannot be shown inside neo/)).toBeNull();
			unmount();
		}
	});

	it("probes an app whose framing nobody asked about, once", async () => {
		view({
			service: { ...SERVICE, routeId: "bbbbbbbbbbbb", frame: "unknown" },
		});
		await framed();
		expect(mocks.probe).toHaveBeenCalledWith({ routeId: "bbbbbbbbbbbb" });
		view({
			service: { ...SERVICE, routeId: "bbbbbbbbbbbb", frame: "unknown" },
		});
		await flush();
		expect(mocks.probe).toHaveBeenCalledTimes(1);
	});

	it("does not probe before the ticket is in hand (a slow probe would hold the batched ticket request up)", async () => {
		let release: (value: unknown) => void = () => {};
		mocks.open.mockReturnValueOnce(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		view({
			service: { ...SERVICE, routeId: "dddddddddddd", frame: "unknown" },
		});
		await flush();
		expect(mocks.probe).not.toHaveBeenCalled();
		release({ url: ticketUrl("t9"), expiresAt: 1 });
		await framed();
		expect(mocks.probe).toHaveBeenCalledWith({ routeId: "dddddddddddd" });
	});

	it("opens a real tab with a fresh ticket from the card, without a handle on the panel", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		view({ panelOrigin: "http://127.0.0.1:8080" });
		fireEvent.click(
			await screen.findByRole("button", { name: /Open in new tab/ }),
		);
		await flush();
		expect(open).toHaveBeenCalledWith(
			ticketUrl("t1"),
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("an open app's tab goes to its plain address", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		view({
			service: { ...SERVICE, auth: "none" },
			panelOrigin: "http://127.0.0.1:8080",
			path: "/x",
		});
		fireEvent.click(
			await screen.findByRole("button", { name: /Open in new tab/ }),
		);
		await flush();
		expect(open).toHaveBeenCalledWith(
			"https://wiki.lab.example.test/x",
			"_blank",
			"noopener,noreferrer",
		);
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("at most 8 frames live at once; closing one frees the slot", async () => {
		const views = [];
		for (let i = 0; i < MAX_SERVICE_FRAMES; i++) views.push(view());
		await flush();
		for (const v of views) expect(v.frame()).not.toBeNull();
		const ninth = view();
		await ninth.findByText("Too many apps are open");
		expect(ninth.frame()).toBeNull();
		views[0]?.unmount();
		fireEvent.click(ninth.getByRole("button", { name: /Try again/ }));
		await flush();
		expect(ninth.frame()).not.toBeNull();
	});
});

describe("WebView: the load watchdog", () => {
	it("no load in 15 s: the app did not answer from this network, with the tab and retry", async () => {
		const { frame } = view();
		await framed();
		act(() => {
			vi.advanceTimersByTime(WATCHDOG_MS - 2_000);
		});
		expect(screen.queryByText(/did not answer from this network/)).toBeNull();
		act(() => {
			vi.advanceTimersByTime(2_500);
		});
		expect(
			screen.getByText("This app did not answer from this network"),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /Open in new tab/ }),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: /Try again/ })).toBeTruthy();
		// the frame is kept (hidden): a late answer shows the app after all
		expect(frame()?.hasAttribute("hidden")).toBe(true);
	});

	it("a load before the deadline cancels it", async () => {
		const { frame } = view();
		await framed();
		const el = frame();
		if (!el) throw new Error("no frame");
		fireEvent.load(el);
		act(() => {
			vi.advanceTimersByTime(WATCHDOG_MS * 2);
		});
		expect(screen.queryByText(/did not answer/)).toBeNull();
		expect(el.hasAttribute("hidden")).toBe(false);
	});

	it("a late load clears the note", async () => {
		const { frame } = view();
		await framed();
		act(() => {
			vi.advanceTimersByTime(WATCHDOG_MS);
		});
		const el = frame();
		if (!el) throw new Error("no frame");
		fireEvent.load(el);
		expect(screen.queryByText(/did not answer/)).toBeNull();
		expect(el.hasAttribute("hidden")).toBe(false);
	});
});

describe("WebView: the dead-grant signal", () => {
	it("from the frame's own window and origin it fetches a new ticket and reloads", async () => {
		const { frame } = view();
		const el = await framed();
		fireEvent.load(el);
		mocks.open.mockResolvedValueOnce({ url: ticketUrl("t2"), expiresAt: 1 });
		authSignal(frame());
		act(() => {
			vi.advanceTimersByTime(0);
		});
		await flush();
		expect(mocks.open).toHaveBeenCalledTimes(2);
		expect((await framed()).getAttribute("src")).toBe(ticketUrl("t2"));
	});

	it("is ignored from anywhere else", async () => {
		const { frame } = view();
		const el = await framed();
		fireEvent.load(el);
		authSignal(frame(), { origin: "https://evil.test" });
		authSignal(frame(), { source: window });
		authSignal(frame(), { source: null });
		authSignal(frame(), { data: { type: "other" } });
		authSignal(frame(), { data: { type: "neo-svc-auth", token: "x" } });
		authSignal(frame(), { data: "neo-svc-auth" });
		act(() => {
			vi.advanceTimersByTime(10_000);
		});
		await flush();
		expect(mocks.open).toHaveBeenCalledTimes(1);
	});

	it("an open app has no grant, so the signal does nothing", async () => {
		const { frame } = view({ service: { ...SERVICE, auth: "none" } });
		await framed();
		authSignal(frame());
		act(() => {
			vi.advanceTimersByTime(10_000);
		});
		await flush();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("a grant that keeps being refused stops after three tickets and says so", async () => {
		const { frame } = view();
		await framed();
		for (let i = 0; i < 3; i++) {
			authSignal(frame());
			act(() => {
				vi.advanceTimersByTime(5_000);
			});
			await flush();
		}
		// the first load plus three re-tickets
		expect(mocks.open).toHaveBeenCalledTimes(4);
		authSignal(frame());
		await flush();
		await screen.findByText("neod could not sign you in to this app");
		expect(frame()).toBeNull();
		act(() => {
			vi.advanceTimersByTime(60_000);
		});
		await flush();
		expect(mocks.open).toHaveBeenCalledTimes(4);
		// Try again forgets the count
		fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(5);
	});

	it("closing the view cancels a pending re-ticket", async () => {
		const { frame, unmount } = view();
		await framed();
		authSignal(frame());
		unmount();
		act(() => {
			vi.advanceTimersByTime(10_000);
		});
		await flush();
		expect(mocks.open).toHaveBeenCalledTimes(1);
	});
});

describe("WebView: the app's stack is not running", () => {
	const STOPPED: ServiceApp = {
		...SERVICE,
		title: "Wiki",
		label: "Wiki",
		owner: { kind: "stack", name: "gluetun" },
		ownerState: "stopped",
	};
	const click = (name: RegExp) =>
		fireEvent.click(screen.getByRole("button", { name }));
	/** The list of apps as the server would answer after the stack is up. */
	const listing = (state: ServiceApp["ownerState"]) => [
		{ ...STOPPED, ownerState: state },
	];

	/** What `desktop.services.list` answers from now on (the list is read again after Start and Try again). */
	let served: ServiceApp[] = [];
	const serve = (client: QueryClient, apps: ServiceApp[]) => {
		// the page's own query (the apps list) exists with the stale answer; the next read gets the new one
		served = apps;
		if (client.getQueryData(servicesKey)) return;
		client.setQueryDefaults(servicesKey, { queryFn: async () => served });
		client.setQueryData(servicesKey, listing("stopped"));
	};

	it("says the stack is stopped, with its actions, and asks for no ticket and makes no frame", async () => {
		const { frame } = view({ service: STOPPED });
		await flush();
		expect(screen.getByText("Wiki is not running")).toBeTruthy();
		expect(screen.getByText("Its stack gluetun is stopped.")).toBeTruthy();
		expect(screen.getByRole("button", { name: /Start stack/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: /Open stack/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: /Try again/ })).toBeTruthy();
		expect(mocks.open).not.toHaveBeenCalled();
		expect(frame()).toBeNull();
	});

	it("names the service when only it is down", async () => {
		view({
			service: { ...STOPPED, ownerState: "partial", ownerService: "vpn" },
		});
		await flush();
		expect(screen.getByText("Its service vpn is not running.")).toBeTruthy();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("names the app by its title and its own name when they differ", async () => {
		view({ service: { ...STOPPED, label: "jdownloader" } });
		await flush();
		expect(screen.getByText("Wiki · jdownloader is not running")).toBeTruthy();
	});

	it("a running stack opens as before", async () => {
		view({ service: { ...STOPPED, ownerState: "running" } });
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(1);
		expect(screen.queryByText(/is not running/)).toBeNull();
	});

	it.each([null, undefined])(
		"a stack whose state the server could not tell (%s) opens as before",
		async (ownerState) => {
			view({ service: { ...STOPPED, ownerState } });
			await framed();
			expect(mocks.open).toHaveBeenCalledTimes(1);
			expect(screen.queryByText(/is not running/)).toBeNull();
		},
	);

	it("another app in the same view starts fresh: a start of the first one does not carry over", async () => {
		const { queryClient, rerenderWith } = view({ service: STOPPED });
		await flush();
		serve(queryClient, listing("running"));
		click(/Start stack/);
		await flush();
		await flush();
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(1);
		rerenderWith({
			service: { ...STOPPED, routeId: "bbbbbbbbbbbb", label: "other" },
		});
		await flush();
		expect(screen.getByText("Wiki · other is not running")).toBeTruthy();
		expect(screen.getByRole("button", { name: /Start stack/ })).toBeTruthy();
		expect(mocks.open).toHaveBeenCalledTimes(1);
	});

	it("a machine's app never gets the note", async () => {
		view({
			service: {
				...STOPPED,
				owner: { kind: "machine", name: "box" },
				title: "Wiki",
			},
		});
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(1);
	});

	it("Open stack goes to the stack's page", async () => {
		const go = vi.fn();
		view({ service: STOPPED }, go);
		await flush();
		click(/Open stack/);
		expect(go).toHaveBeenCalledWith("/docker/gluetun");
	});

	it("Start stack starts it with the up action, follows the job, then loads the frame", async () => {
		const { queryClient, frame } = view({ service: STOPPED });
		await flush();
		serve(queryClient, listing("running"));
		click(/Start stack/);
		await flush();
		await flush();
		expect(mocks.action).toHaveBeenCalledWith(
			expect.objectContaining({ name: "gluetun", action: "up" }),
		);
		expect(mocks.wait).toHaveBeenCalledWith("j1");
		await framed();
		expect(frame()).not.toBeNull();
		expect(mocks.open).toHaveBeenCalledTimes(1);
	});

	it("Start stack goes by name, whatever a list read before says of it", async () => {
		const { queryClient } = view({ service: STOPPED });
		queryClient.setQueryData(
			["stacks", "list"],
			[{ name: "gluetun", id: "gluetun00001" }],
		);
		await flush();
		click(/Start stack/);
		await flush();
		expect(mocks.action).toHaveBeenCalledTimes(1);
		expect(mocks.action.mock.calls[0]?.[0]).toMatchObject({
			name: "gluetun",
			action: "up",
		});
		expect(mocks.action.mock.calls[0]?.[0]).not.toHaveProperty("id");
	});

	it("shows Starting while the job runs", async () => {
		mocks.wait.mockReturnValue(new Promise(() => {}));
		view({ service: STOPPED });
		await flush();
		click(/Start stack/);
		await flush();
		expect(screen.getByText("Starting gluetun…")).toBeTruthy();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("a refused start shows the refusal sentence as it is and keeps the note", async () => {
		mocks.action.mockRejectedValue(
			new Error("Docker is view only from Tailscale. Changes need your LAN."),
		);
		const { frame } = view({ service: STOPPED });
		await flush();
		click(/Start stack/);
		await flush();
		expect(
			screen.getByText(
				"Docker is view only from Tailscale. Changes need your LAN.",
			),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: /Start stack/ })).toBeTruthy();
		expect(mocks.open).not.toHaveBeenCalled();
		expect(frame()).toBeNull();
	});

	it("a failed job says why", async () => {
		mocks.wait.mockResolvedValue({ state: "failed", message: "port in use" });
		view({ service: STOPPED });
		await flush();
		click(/Start stack/);
		await flush();
		expect(screen.getByText("port in use")).toBeTruthy();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("Try again reads the list again and opens the app when the stack runs now", async () => {
		const { queryClient } = view({ service: STOPPED });
		await flush();
		serve(queryClient, listing("stopped"));
		click(/Try again/);
		await flush();
		expect(mocks.open).not.toHaveBeenCalled();
		// it says it looked
		expect(screen.getByText(/Still not running/)).toBeTruthy();
		serve(queryClient, listing("running"));
		click(/Try again/);
		await framed();
		expect(mocks.open).toHaveBeenCalledTimes(1);
	});

	it("the unreachable text does not blame the network when the stack state is not known to run", async () => {
		view({ service: { ...SERVICE, ownerState: null } });
		await framed();
		act(() => {
			vi.advanceTimersByTime(WATCHDOG_MS + 500);
		});
		expect(screen.getByText(/may be stopped or still starting/)).toBeTruthy();
	});

	it("a machine's or custom app keeps the network-first sentence", async () => {
		view({
			service: { ...SERVICE, owner: { kind: "machine", name: "box" } },
		});
		await framed();
		act(() => {
			vi.advanceTimersByTime(WATCHDOG_MS + 500);
		});
		expect(
			screen.getByText(/Over the published panel they will not/),
		).toBeTruthy();
	});
});
