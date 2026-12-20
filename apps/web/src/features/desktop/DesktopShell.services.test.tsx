import type { ServiceApp } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { OpenServiceProvider, useOpenService } from "@/lib/open-service";
import { ThemeProvider } from "@/lib/theme";
import { appsFor } from "./builtin-apps";
import { DesktopShell } from "./DesktopShell";
import { resetFrames } from "./frames";
import { launchService, serviceKey, serviceRefOf } from "./open-service";
import { testController } from "./test-utils";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	open: vi.fn(),
	probe: vi.fn(),
	gateway: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		network: { gateway: { status: { query: mocks.gateway } } },
		desktop: {
			services: {
				list: { query: mocks.list },
				open: { mutate: mocks.open },
				probe: { mutate: mocks.probe },
			},
		},
	},
}));

const svc = (over: Partial<ServiceApp> = {}): ServiceApp => ({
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
const WIKI = svc();
const UNPROBED = svc({
	routeId: "cccccccccccc",
	label: "bank",
	title: "Bank",
	origin: "https://bank.lab.example.test",
	owner: { kind: "stack", name: "bank" },
	frame: "unknown",
});
const apps = appsFor(["desktop", "desktop.services"]);

function OpenerButton() {
	const open = useOpenService();
	return (
		<button type="button" onClick={() => open?.("aaaaaaaaaaaa")}>
			probe-open
		</button>
	);
}

/** Reports what `useOpenService` gives it on every render. */
function SeenProbe({ onSeen }: { onSeen: (open: unknown) => void }) {
	onSeen(useOpenService());
	return null;
}

function renderShell(
	props: Partial<Parameters<typeof DesktopShell>[0]> = {},
	extra?: React.ReactNode,
	configure?: (controller: ReturnType<typeof testController>) => void,
) {
	const controller = testController();
	configure?.(controller);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<DesktopShell
						apps={apps}
						services={[WIKI, UNPROBED]}
						{...props}
						controller={controller}
					>
						{extra}
					</DesktopShell>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
	return controller;
}
const windows = (c: ReturnType<typeof testController>) =>
	Object.values(c.store.getState().windows);

beforeEach(() => {
	resetFrames();
	mocks.features
		.mockReset()
		.mockResolvedValue(["desktop", "desktop.services", "gateway"]);
	mocks.list.mockReset().mockResolvedValue([WIKI, UNPROBED]);
	mocks.open
		.mockReset()
		.mockImplementation(async ({ routeId }: { routeId: string }) => ({
			url: `https://${routeId === "cccccccccccc" ? "bank" : "wiki"}.lab.example.test/.well-known/neo-desktop/enter?t=x&next=%2F`,
			expiresAt: 1,
		}));
	mocks.probe.mockReset().mockResolvedValue({});
	mocks.gateway
		.mockReset()
		.mockResolvedValue({ names: { base: "example.test", sub: "lab" } });
	vi.spyOn(window, "open").mockReturnValue(null);
});

describe("serviceRefOf", () => {
	it("takes svc: and a 12 character route id, nothing else", () => {
		expect(serviceRefOf("svc:aaaaaaaaaaaa")).toBe("aaaaaaaaaaaa");
		for (const bad of [
			"svc:",
			"svc:short",
			"svc:AAAAAAAAAAAA",
			"svc:aaaaaaaaaaaaa",
			"svc:aaaaaaaaaaaa/../x",
			"svc:aaaaaaaaaaaa ",
			"/machines",
			"javascript:alert(1)",
			"",
		])
			expect(serviceRefOf(bad), bad).toBeNull();
	});
});

describe("service windows in the shell", () => {
	it("the launcher lists the services and opens one in a window of its key", async () => {
		const controller = renderShell();
		fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Services")).toBeTruthy();
		fireEvent.click(within(dialog).getByText("Wiki"));
		const [win] = windows(controller);
		expect(win).toMatchObject({
			app: "service",
			key: serviceKey("aaaaaaaaaaaa"),
			svc: "aaaaaaaaaaaa",
			title: "Wiki",
		});
		expect(screen.getByRole("region", { name: "Wiki" })).toBeTruthy();
		// a second start focuses the same window
		act(() => void launchService(controller, apps, WIKI));
		expect(windows(controller)).toHaveLength(1);
	});

	it("an app the probe could not decide on still opens in a window, never in a tab (FA)", async () => {
		const controller = renderShell();
		fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText("Opens in a tab")).toBeNull();
		fireEvent.click(within(dialog).getByText("Bank"));
		await vi.waitFor(() => expect(windows(controller)).toHaveLength(1));
		expect(windows(controller)[0]).toMatchObject({
			app: "service",
			key: serviceKey("cccccccccccc"),
			svc: "cccccccccccc",
		});
		expect(window.open).not.toHaveBeenCalled();
	});

	it("the Dock gives each web app window its own icon: Keep in Dock and Quit, but no second window or 'Web apps' entry (native UI B1.3)", async () => {
		const controller = renderShell();
		act(() => void launchService(controller, apps, WIKI));
		act(() => void launchService(controller, apps, UNPROBED));
		expect(screen.queryByRole("button", { name: "Web apps" })).toBeNull();
		const dock = within(screen.getByRole("toolbar", { name: "Dock" }));
		expect(dock.getByRole("button", { name: "Bank" })).toBeTruthy();
		fireEvent.contextMenu(dock.getByRole("button", { name: "Wiki" }));
		const menu = await screen.findByRole("menu");
		// the app's title as the heading, and its one window listed under it
		expect(within(menu).getAllByText("Wiki")).toHaveLength(2);
		expect(within(menu).getByText("Keep in Dock")).toBeTruthy();
		expect(within(menu).getByText("Quit")).toBeTruthy();
		expect(within(menu).queryByText("New window")).toBeNull();
	});

	it("the launcher does not list the service app itself, but lists the Browser", async () => {
		renderShell();
		fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText("Web apps")).toBeNull();
		expect(within(dialog).getByText("Browser")).toBeTruthy();
	});

	it("a deep link opens the service, resolving it when the list is not there yet", async () => {
		const resolveService = vi.fn().mockResolvedValue(WIKI);
		const controller = renderShell({
			services: undefined,
			resolveService,
			initialOpen: "svc:aaaaaaaaaaaa",
		});
		await vi.waitFor(() => expect(windows(controller)).toHaveLength(1));
		expect(resolveService).toHaveBeenCalledWith("aaaaaaaaaaaa");
		expect(windows(controller)[0]?.key).toBe("svc:aaaaaaaaaaaa");
	});

	it("a deep link to a route that does not exist opens nothing and says so", async () => {
		const resolveService = vi.fn().mockResolvedValue(undefined);
		const controller = renderShell({
			services: undefined,
			resolveService,
			initialOpen: "svc:zzzzzzzzzzzz",
		});
		await screen.findByText("That app is not available");
		expect(windows(controller)).toHaveLength(0);
	});

	it("a malformed svc: link is ignored like any other value that is not a page", async () => {
		const resolveService = vi.fn();
		const controller = renderShell({
			resolveService,
			initialOpen: "svc:../../etc",
		});
		await act(async () => {});
		expect(resolveService).not.toHaveBeenCalled();
		expect(windows(controller)).toHaveLength(0);
	});

	it("components in windows can open a service through useOpenService", async () => {
		const controller = renderShell({}, <OpenerButton />);
		fireEvent.click(screen.getByRole("button", { name: "probe-open" }));
		expect(windows(controller)[0]?.key).toBe("svc:aaaaaaaaaaaa");
	});

	it("a start page tile of the Browser opens the app's own window, twice focuses it, and adds no Browser tab (native UI B1.2)", async () => {
		const controller = renderShell();
		fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
		const dialog = await screen.findByRole("dialog");
		fireEvent.click(within(dialog).getByText("Browser"));
		const browser = await screen.findByRole("region", { name: "Browser" });
		const tile = await within(browser).findByRole("button", { name: /Wiki/ });
		fireEvent.click(tile);
		const keys = () => windows(controller).map((w) => w.key);
		expect(keys()).toEqual(["browser", "svc:aaaaaaaaaaaa"]);
		fireEvent.click(tile);
		expect(keys()).toEqual(["browser", "svc:aaaaaaaaaaaa"]);
		expect(within(browser).getAllByRole("tab")).toHaveLength(1);
		// the app runs in its own window, and nothing of it is framed inside the Browser
		expect(screen.getByRole("region", { name: "Wiki" })).toBeTruthy();
		expect(browser.querySelector("iframe")).toBeNull();
	});

	it("without the services feature the apps do not exist and a saved service window is dropped", () => {
		const only = appsFor(["desktop"]);
		expect(only.some((a) => a.id === "service" || a.id === "browser")).toBe(
			false,
		);
		const controller = testController();
		expect(launchService(controller, only, WIKI)).toBeNull();
		expect(windows(controller)).toHaveLength(0);
	});
});

describe("useOpenService outside the desktop", () => {
	it("is null while the desktop is unavailable and uses the shell's opener when given", () => {
		const seen: unknown[] = [];
		const queryClient = new QueryClient();
		const opener = vi.fn();
		render(
			<QueryClientProvider client={queryClient}>
				<OpenServiceProvider value={opener}>
					<SeenProbe onSeen={(open) => seen.push(open)} />
				</OpenServiceProvider>
			</QueryClientProvider>,
		);
		expect(seen.at(-1)).toBe(opener);
	});
});

describe("the desktop: an app set to open in a Browser tab (milestone AI)", () => {
	const tabbed = (c: ReturnType<typeof testController>) =>
		c.prefs.set({
			...c.prefs.get(),
			overrides: { "svc:aaaaaaaaaaaa": { openIn: "tab" } },
		});
	let openSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		openSpy = vi.spyOn(window, "open").mockReturnValue(null);
	});

	it("a deep link opens a tab with the ticket, not a window", async () => {
		const controller = renderShell(
			{ initialOpen: "svc:aaaaaaaaaaaa" },
			undefined,
			tabbed,
		);
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledOnce());
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: "aaaaaaaaaaaa",
			next: "/",
		});
		expect(openSpy.mock.calls[0]?.[0]).toContain(
			"https://wiki.lab.example.test/.well-known/neo-desktop/enter",
		);
		expect(openSpy.mock.calls[0]?.[2]).toBe("noopener,noreferrer");
		expect(windows(controller)).toHaveLength(0);
		expect(document.querySelectorAll("iframe")).toHaveLength(0);
	});

	it("the launcher starts it in a tab; another app still gets a window", async () => {
		const controller = renderShell({}, undefined, tabbed);
		fireEvent.keyDown(document, { key: "k", ctrlKey: true });
		const input = await screen.findByRole("combobox", { name: /Search apps/ });
		fireEvent.change(input, { target: { value: "Wiki" } });
		fireEvent.keyDown(input, { key: "Enter" });
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledOnce());
		expect(windows(controller)).toHaveLength(0);

		fireEvent.keyDown(document, { key: "k", ctrlKey: true });
		const again = await screen.findByRole("combobox", { name: /Search apps/ });
		fireEvent.change(again, { target: { value: "Bank" } });
		fireEvent.keyDown(again, { key: "Enter" });
		await vi.waitFor(() => expect(windows(controller)).toHaveLength(1));
		expect(openSpy).toHaveBeenCalledOnce();
	});

	it("a refused ticket opens no tab and says what the server said", async () => {
		mocks.open.mockRejectedValue(
			new Error("Desktop apps need the gateway: lock the panel to it"),
		);
		const controller = renderShell(
			{ initialOpen: "svc:aaaaaaaaaaaa" },
			undefined,
			tabbed,
		);
		expect(
			await screen.findByText(/Desktop apps need the gateway: lock the panel/),
		).toBeTruthy();
		expect(openSpy).not.toHaveBeenCalled();
		expect(windows(controller)).toHaveLength(0);
	});
});
