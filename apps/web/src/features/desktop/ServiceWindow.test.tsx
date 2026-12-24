import type { ServiceApp } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { AppHostContext } from "@/features/native/app-host";
import { type WindowApi, WindowContext } from "@/lib/window";
import { resetFrames } from "./frames";
import ServiceWindow from "./ServiceWindow";
import { clearServicePaths, setServicePath } from "./service-path";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	open: vi.fn(),
	probe: vi.fn(),
	lease: vi.fn(),
	closed: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		vscode: {
			windowLease: { mutate: mocks.lease },
			windowClosed: { mutate: mocks.closed },
		},
		desktop: {
			services: {
				list: { query: mocks.list },
				open: { mutate: mocks.open },
				probe: { mutate: mocks.probe },
			},
		},
	},
}));

const PANEL = "https://neo.lab.example.test";
const WIKI: ServiceApp = {
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "Wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
};
const ticket = (t: string) => ({
	url: `https://wiki.lab.example.test/.well-known/neo-desktop/enter?t=${t}&next=%2F`,
	expiresAt: 1,
});

const windowApi = (over: Partial<WindowApi> = {}): WindowApi => ({
	id: "w1",
	key: "svc:aaaaaaaaaaaa",
	focused: true,
	close: vi.fn(),
	setTitle: vi.fn(),
	setBadge: vi.fn(),
	setChromeless: vi.fn(),
	setKeyboardCapture: vi.fn(),
	setCloseGuard: vi.fn(),
	toggleFullscreen: vi.fn(),
	registerCloseGuard: vi.fn(() => () => {}),
	...over,
});

function renderWindow(visible = true, api = windowApi(), svc = WIKI.routeId) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const ui = (visibleNow: boolean) => (
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<WindowContext.Provider value={{ window: api, visible: visibleNow }}>
					<ServiceWindow
						id="w1"
						app="service"
						href={null}
						svc={svc}
						panelOrigin={PANEL}
					/>
				</WindowContext.Provider>
			</ToastProvider>
		</QueryClientProvider>
	);
	const view = render(ui(visible));
	return { ...view, api, setVisible: (v: boolean) => view.rerender(ui(v)) };
}

beforeEach(() => {
	localStorage.clear();
	clearServicePaths();
	resetFrames();
	mocks.features
		.mockReset()
		.mockResolvedValue(["desktop", "desktop.services", "gateway"]);
	mocks.list.mockReset().mockResolvedValue([WIKI]);
	mocks.open.mockReset().mockResolvedValue(ticket("t1"));
	mocks.probe.mockReset().mockResolvedValue({});
	mocks.lease.mockReset().mockResolvedValue({ running: true });
	mocks.closed.mockReset().mockResolvedValue({ stopped: true, others: 0 });
	vi.spyOn(window, "open").mockReturnValue(null);
});

describe("ServiceWindow", () => {
	it("shows the app's real host in a read-only strip above its frame and names the window after the app", async () => {
		const { api } = renderWindow();
		const frame = await screen.findByTitle("Wiki");
		expect(screen.getByLabelText("Address of the app").textContent).toBe(
			"wiki.lab.example.test",
		);
		expect(screen.getByText("Desktop only")).toBeTruthy();
		expect(frame.getAttribute("src")).toContain(
			"/.well-known/neo-desktop/enter",
		);
		expect(api.setTitle).toHaveBeenCalledWith("Wiki");
	});

	it("runs inside an app frame named after the route, holding the address strip and the page (native UI B1.2)", async () => {
		renderWindow();
		await screen.findByTitle("Wiki");
		const frame = document.querySelector('[data-app-frame="svc:aaaaaaaaaaaa"]');
		expect(frame).not.toBeNull();
		expect(frame?.contains(screen.getByLabelText("Address of the app"))).toBe(
			true,
		);
		expect(frame?.contains(document.querySelector("iframe"))).toBe(true);
	});

	it("a window whose route is gone has the frame too", async () => {
		renderWindow(true, windowApi(), "zzzzzzzzzzzz");
		await screen.findByText("This app is gone");
		expect(
			document.querySelector('[data-app-frame="svc:zzzzzzzzzzzz"]'),
		).not.toBeNull();
	});

	it("an open app has no Desktop only tag", async () => {
		mocks.list.mockResolvedValue([{ ...WIKI, auth: "none" }]);
		renderWindow();
		await screen.findByTitle("Wiki");
		expect(screen.queryByText("Desktop only")).toBeNull();
	});

	it("an app behind neod's sign-in is tagged so, not as open and not as desktop only", async () => {
		mocks.list.mockResolvedValue([{ ...WIKI, auth: "login" }]);
		renderWindow();
		await screen.findByTitle("Wiki");
		expect(screen.getByText("Sign-in")).toBeTruthy();
		expect(screen.queryByText("Desktop only")).toBeNull();
	});

	it("Reload fetches a new ticket and Open in new tab opens a real tab with another one", async () => {
		renderWindow();
		await screen.findByTitle("Wiki");
		mocks.open.mockResolvedValueOnce(ticket("t2"));
		fireEvent.click(screen.getByRole("button", { name: "Reload" }));
		await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledTimes(2));
		mocks.open.mockResolvedValueOnce(ticket("t3"));
		fireEvent.click(screen.getByRole("button", { name: "Open in new tab" }));
		await vi.waitFor(() => expect(window.open).toHaveBeenCalled());
		expect(window.open).toHaveBeenCalledWith(
			ticket("t3").url,
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("asks the app for the path it was opened at (Open in VS Code: the session's folder), in the frame and in a new tab", async () => {
		setServicePath(WIKI.routeId, "/?folder=%2Fhome%2Fuser%2Fsrc");
		renderWindow();
		await screen.findByTitle("Wiki");
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: WIKI.routeId,
			next: "/?folder=%2Fhome%2Fuser%2Fsrc",
		});
		mocks.open.mockResolvedValueOnce(ticket("t4"));
		fireEvent.click(screen.getByRole("button", { name: "Open in new tab" }));
		await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledTimes(2));
		expect(mocks.open).toHaveBeenLastCalledWith({
			routeId: WIKI.routeId,
			next: "/?folder=%2Fhome%2Fuser%2Fsrc",
		});
	});

	it("the VS Code app sends this browser's device with its ticket request (the server gives it to the controller of a session only); other apps send none", async () => {
		mocks.list.mockResolvedValue([
			{
				...WIKI,
				owner: { kind: "vscode", name: "VS Code (This host)" },
			},
		]);
		renderWindow();
		await screen.findByTitle("Wiki");
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: WIKI.routeId,
			next: "/",
			device: expect.stringMatching(/^[0-9a-f-]{36}$/),
		});
	});

	it("an ordinary app's ticket request has no device", async () => {
		renderWindow();
		await screen.findByTitle("Wiki");
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: WIKI.routeId,
			next: "/",
		});
	});

	it("a route that is gone says so and closes its window on request", async () => {
		const { api } = renderWindow(true, windowApi(), "zzzzzzzzzzzz");
		await screen.findByText("This app is gone");
		expect(document.querySelector("iframe")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Close window" }));
		expect(api.close).toHaveBeenCalled();
	});

	it("unload when minimized: off by default, remembered per app, and the frame is dropped while hidden", async () => {
		const { setVisible } = renderWindow();
		await screen.findByTitle("Wiki");
		setVisible(false);
		await act(async () => {});
		// stays loaded by default
		expect(document.querySelector("iframe")).not.toBeNull();

		fireEvent.click(
			screen.getByRole("button", { name: "Unload when minimized" }),
		);
		expect(localStorage.getItem("neo-desktop-unload:aaaaaaaaaaaa")).toBe("1");
		await act(async () => {});
		expect(document.querySelector("iframe")).toBeNull();
		setVisible(true);
		await screen.findByTitle("Wiki");
		expect(mocks.open).toHaveBeenCalledTimes(2);
	});

	it("starts unloaded-on-minimize when the choice was saved", async () => {
		localStorage.setItem("neo-desktop-unload:aaaaaaaaaaaa", "1");
		renderWindow(false);
		await screen.findByLabelText("Address of the app");
		await act(async () => {});
		expect(document.querySelector("iframe")).toBeNull();
		expect(
			screen
				.getByRole("button", { name: "Unload when minimized" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	});
});

describe("ServiceWindow as a full-screen app on the phone (native UI B1.4)", () => {
	function renderPhoneApp(front: boolean) {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const ui = (inFront: boolean) => (
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<AppHostContext.Provider
						value={{
							kind: "phone",
							app: "svc:aaaaaaaaaaaa",
							wide: false,
							visible: inFront,
							setImmersive: vi.fn(),
							setBadge: vi.fn(),
							back: vi.fn(),
						}}
					>
						<ServiceWindow
							id="p1"
							app="service"
							href={null}
							svc={WIKI.routeId}
							panelOrigin={PANEL}
						/>
					</AppHostContext.Provider>
				</ToastProvider>
			</QueryClientProvider>
		);
		const view = render(ui(front));
		return { ...view, setFront: (v: boolean) => view.rerender(ui(v)) };
	}

	it("keeps the access tag, Reload and Open in new tab in its strip, and adds no second app frame to the phone's", async () => {
		renderPhoneApp(true);
		await screen.findByTitle("Wiki");
		expect(screen.getByText("Desktop only")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Open in new tab" }),
		).toBeTruthy();
		expect(document.querySelector("[data-app-frame]")).toBeNull();
	});

	it("unload when minimized drops the frame while the app is not in front and loads it again when it is", async () => {
		const { setFront } = renderPhoneApp(true);
		await screen.findByTitle("Wiki");
		fireEvent.click(
			screen.getByRole("button", { name: "Unload when minimized" }),
		);
		expect(document.querySelector("iframe")).not.toBeNull();
		setFront(false);
		await act(async () => {});
		expect(document.querySelector("iframe")).toBeNull();
		setFront(true);
		await screen.findByTitle("Wiki");
		expect(mocks.open).toHaveBeenCalledTimes(2);
	});

	it("without the unload choice the app stays loaded in the background", async () => {
		const { setFront } = renderPhoneApp(true);
		await screen.findByTitle("Wiki");
		setFront(false);
		await act(async () => {});
		expect(document.querySelector("iframe")).not.toBeNull();
	});
});

describe("ServiceWindow, the VS Code app (lease and close question)", () => {
	const CODE: ServiceApp = {
		...WIKI,
		title: "VS Code (This host)",
		owner: { kind: "vscode", name: "VS Code (This host)" },
	};

	/** A VS Code window whose editor loaded; returns the window API and the close guard the page registered. */
	async function loadedWindow() {
		mocks.list.mockResolvedValue([CODE]);
		const guards: Array<() => Promise<boolean>> = [];
		const view = renderWindow(
			true,
			windowApi({
				registerCloseGuard: (g) => {
					guards.push(g);
					return () => {
						guards.splice(guards.indexOf(g), 1);
					};
				},
			}),
		);
		fireEvent.load(await screen.findByTitle("VS Code (This host)"));
		await vi.waitFor(() => expect(mocks.lease).toHaveBeenCalledTimes(1));
		const guard = () => (guards[guards.length - 1] as () => Promise<boolean>)();
		return { ...view, guard, guards };
	}

	/** The window id the lease was taken with. */
	const leasedId = () =>
		(mocks.lease.mock.calls[0] as [{ windowId: string }])[0].windowId;

	/** Runs the guard (a close request) and waits for the question. */
	async function ask(guard: () => Promise<boolean>) {
		let answer: Promise<boolean> | undefined;
		act(() => {
			answer = guard();
		});
		await screen.findByText("Close VS Code?");
		return { answer: answer as Promise<boolean> };
	}

	it("takes a lease once the editor loaded, and the lease names this window", async () => {
		await loadedWindow();
		expect(mocks.lease).toHaveBeenCalledWith({
			routeId: CODE.routeId,
			windowId: expect.stringMatching(/^[0-9a-f-]{36}$/),
		});
	});

	it("renews the lease every minute while the window exists", async () => {
		const spy = vi.spyOn(globalThis, "setInterval");
		await loadedWindow();
		const beat = spy.mock.calls.find((c) => c[1] === 60_000)?.[0] as
			| (() => void)
			| undefined;
		expect(beat).toBeTypeOf("function");
		beat?.();
		expect(mocks.lease).toHaveBeenCalledTimes(2);
		expect(mocks.lease.mock.calls[1]).toEqual(mocks.lease.mock.calls[0]);
	});

	it("stops renewing and asks nothing once the server reports it is not running", async () => {
		mocks.lease.mockResolvedValue({ running: false });
		const set = vi.spyOn(globalThis, "setInterval");
		const clear = vi.spyOn(globalThis, "clearInterval");
		const { guards } = await loadedWindow();
		const index = set.mock.calls.findLastIndex((c) => c[1] === 60_000);
		const timer = set.mock.results[index]?.value;
		await vi.waitFor(() => expect(clear).toHaveBeenCalledWith(timer));
		expect(guards).toHaveLength(0);
		// No close request to the server for a window that never had a running server under it.
		expect(mocks.closed).not.toHaveBeenCalled();
	});

	it("takes the lease again when the editor loads again", async () => {
		mocks.lease.mockResolvedValueOnce({ running: false });
		const { guards } = await loadedWindow();
		await vi.waitFor(() => expect(guards).toHaveLength(0));
		mocks.lease.mockResolvedValue({ running: true });
		fireEvent.load(screen.getByTitle("VS Code (This host)"));
		await vi.waitFor(() => expect(mocks.lease).toHaveBeenCalledTimes(2));
	});

	it("releases the lease with a keepalive request when the page goes away, and takes it again on a restore from the cache", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));
		vi.stubGlobal("fetch", fetchMock);
		try {
			await loadedWindow();
			window.dispatchEvent(new Event("pagehide"));
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
			expect(url).toBe("/trpc/vscode.windowClosed");
			expect(init.method).toBe("POST");
			expect(init.keepalive).toBe(true);
			expect(JSON.parse(String(init.body))).toEqual({
				routeId: CODE.routeId,
				windowId: leasedId(),
				stop: false,
			});
			window.dispatchEvent(
				Object.assign(new Event("pageshow"), { persisted: true }),
			);
			expect(mocks.lease).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("holds no lease and asks nothing before the editor loaded", async () => {
		mocks.list.mockResolvedValue([CODE]);
		const { api } = renderWindow();
		await screen.findByTitle("VS Code (This host)");
		expect(mocks.lease).not.toHaveBeenCalled();
		expect(api.registerCloseGuard).not.toHaveBeenCalled();
	});

	it("other apps take no lease and register no guard", async () => {
		const { api } = renderWindow();
		fireEvent.load(await screen.findByTitle("Wiki"));
		await act(async () => {});
		expect(mocks.lease).not.toHaveBeenCalled();
		expect(api.registerCloseGuard).not.toHaveBeenCalled();
		expect(screen.queryByText("Close VS Code?")).toBeNull();
	});

	it("asks with the machine named and three choices before the window closes", async () => {
		const { guard } = await loadedWindow();
		void ask(guard);
		await screen.findByText("Close VS Code?");
		expect(
			screen.getByText(
				/stops the VS Code server on This host unless another neod window is using it. Browser tabs are not counted/,
			),
		).toBeTruthy();
		expect(
			screen.getByText(/terminals and tasks running inside it end/),
		).toBeTruthy();
		for (const name of ["Cancel", "Just close the window", "Stop and close"])
			expect(screen.getByRole("button", { name })).toBeTruthy();
		expect(mocks.closed).not.toHaveBeenCalled();
	});

	it("Stop and close tells the server to stop, then lets the window close", async () => {
		const { guard } = await loadedWindow();
		const { answer } = await ask(guard);
		fireEvent.click(screen.getByRole("button", { name: "Stop and close" }));
		await expect(answer).resolves.toBe(true);
		expect(mocks.closed).toHaveBeenCalledWith({
			routeId: CODE.routeId,
			windowId: leasedId(),
			stop: true,
		});
		expect(screen.queryByText("Close VS Code?")).toBeNull();
	});

	it("Just close the window leaves the server running", async () => {
		const { guard } = await loadedWindow();
		const { answer } = await ask(guard);
		fireEvent.click(
			screen.getByRole("button", { name: "Just close the window" }),
		);
		await expect(answer).resolves.toBe(true);
		expect(mocks.closed).toHaveBeenCalledWith({
			routeId: CODE.routeId,
			windowId: leasedId(),
			stop: false,
		});
	});

	it("Cancel and Escape keep the window and tell the server nothing", async () => {
		const { guard } = await loadedWindow();
		const { answer: first } = await ask(guard);
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await expect(first).resolves.toBe(false);
		const { answer: second } = await ask(guard);
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		await expect(second).resolves.toBe(false);
		expect(mocks.closed).not.toHaveBeenCalled();
	});

	it("a second close request while the question is open keeps the window", async () => {
		const { guard } = await loadedWindow();
		void ask(guard);
		await screen.findByText("Close VS Code?");
		await expect(guard()).resolves.toBe(false);
		expect(screen.getAllByText("Close VS Code?")).toHaveLength(1);
	});

	it("says so when another window still uses the server", async () => {
		mocks.closed.mockResolvedValue({ stopped: false, others: 1 });
		const { guard } = await loadedWindow();
		const { answer } = await ask(guard);
		fireEvent.click(screen.getByRole("button", { name: "Stop and close" }));
		await expect(answer).resolves.toBe(true);
		await screen.findByText("VS Code is still running on This host");
	});

	it("closes anyway, with a notice, when the server cannot be told", async () => {
		mocks.closed.mockRejectedValue(new Error("down"));
		const { guard } = await loadedWindow();
		const { answer } = await ask(guard);
		fireEvent.click(screen.getByRole("button", { name: "Stop and close" }));
		await expect(answer).resolves.toBe(true);
		await screen.findByText("The VS Code server could not be stopped");
	});

	it("a window that goes away without the question ends its lease and leaves the server running", async () => {
		const { unmount } = await loadedWindow();
		unmount();
		expect(mocks.closed).toHaveBeenCalledWith({
			routeId: CODE.routeId,
			windowId: leasedId(),
			stop: false,
		});
	});

	it("after the question was answered the unmount does not send a second close", async () => {
		const { guard, unmount } = await loadedWindow();
		const { answer } = await ask(guard);
		fireEvent.click(screen.getByRole("button", { name: "Stop and close" }));
		await answer;
		unmount();
		expect(mocks.closed).toHaveBeenCalledTimes(1);
	});
});
