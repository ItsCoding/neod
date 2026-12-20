import { defaultDesktopPrefs, type ServiceApp } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGo } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { appsFor } from "@/features/desktop/builtin-apps";
import { clearServicePaths } from "@/features/desktop/service-path";
import { useShellOpenService } from "@/lib/open-service";
import { ThemeProvider } from "@/lib/theme";
import type { FeatureId } from "@/lib/trpc";
import { useWindowVisible } from "@/lib/window";
import { mockViewport } from "@/test/media";
import PhoneShell from "./PhoneShell";
import { RECENTS_KEY } from "./recents";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	services: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		desktop: { services: { list: { query: mocks.services } } },
	},
}));

// The pages are tested where they live; here they stand in for "an app with a link to another app".
vi.mock("@/features/home/HomePage", () => ({
	HomePage: () => {
		const go = useGo();
		const open = useShellOpenService();
		const visible = useWindowVisible();
		return (
			<div>
				<p>overview is {visible ? "visible" : "hidden"}</p>
				<a href="/machines">link to machines</a>
				<button type="button" onClick={() => go("/machines/web01/hardware")}>
					go to web01
				</button>
				<button type="button" onClick={() => open?.("aaaaaaaaaaaa")}>
					open wiki
				</button>
			</div>
		);
	},
}));
vi.mock("@/features/machines/MachinesPage", () => ({
	MachinesPage: () => <p>machines list</p>,
}));
vi.mock("@/features/machines/detail/MachineDetailPage", () => ({
	MachineDetailPage: ({ name, tab }: { name: string; tab: string }) => (
		<p>
			machine {name} {tab}
		</p>
	),
	resolveTab: (tab: string) => tab,
}));
vi.mock("@/features/desktop/WebView", () => ({
	WebView: ({ service }: { service: ServiceApp }) => (
		<div data-testid="webview">{service.label}</div>
	),
}));
vi.mock("@/features/desktop/BrowserApp", () => ({
	default: () => <p>the browser</p>,
}));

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

const FEATURES: FeatureId[] = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"desktop",
	"desktop.services",
	"gateway",
];

type ShellOptions = {
	initialOpen?: string | null;
	features?: FeatureId[];
	services?: readonly ServiceApp[];
	startApp?: "home" | "last";
	prefsKnown?: boolean;
	onLocationChange?: (href: string) => void;
};

function shellElement(queryClient: QueryClient, options: ShellOptions) {
	const features = options.features ?? FEATURES;
	return (
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<PhoneShell
						apps={appsFor(features)}
						initialOpen={options.initialOpen ?? null}
						services={options.services ?? [WIKI]}
						serverPrefs={
							options.startApp
								? { ...defaultDesktopPrefs(), startApp: options.startApp }
								: undefined
						}
						prefsKnown={options.prefsKnown}
						onLocationChange={options.onLocationChange}
					/>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>
	);
}

function renderShell(options: ShellOptions = {}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const view = render(shellElement(queryClient, options));
	return {
		...view,
		rerenderWith: (next: ShellOptions) =>
			view.rerender(shellElement(queryClient, next)),
	};
}

const frame = (app: string) =>
	document.querySelector<HTMLElement>(`[data-app-frame="${app}"]`);

beforeEach(() => {
	localStorage.clear();
	clearServicePaths();
	mocks.features.mockReset().mockResolvedValue(FEATURES);
	mocks.services.mockReset().mockResolvedValue([WIKI]);
	mockViewport(false);
});
afterEach(() => localStorage.clear());

describe("PhoneShell: one stack per app", () => {
	it("renders the front app in an app frame", async () => {
		renderShell({ initialOpen: "/machines" });
		expect(await screen.findByText("machines list")).toBeTruthy();
		expect(frame("machines")).not.toBeNull();
		expect(screen.getByTestId("phone-shell")).toBeTruthy();
	});

	it("starts at the Overview when nothing asks for another app", async () => {
		renderShell();
		expect(await screen.findByText("overview is visible")).toBeTruthy();
		expect(frame("home")).not.toBeNull();
	});

	it("with Open at start on the last app, starts at the app used last", async () => {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(["builtin:machines"]));
		renderShell({ startApp: "last" });
		expect(await screen.findByText("machines list")).toBeTruthy();
	});

	it("with Open at start on the Overview (the default), starts there although another app was used last", async () => {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(["builtin:machines"]));
		renderShell({ startApp: "home" });
		expect(await screen.findByText("overview is visible")).toBeTruthy();
		expect(frame("machines")).toBeNull();
	});

	it("Open at start on the last app with nothing used yet starts at the Overview", async () => {
		renderShell({ startApp: "last" });
		expect(await screen.findByText("overview is visible")).toBeTruthy();
	});

	it("waits for the server's preferences before it chooses the start app", async () => {
		const view = renderShell({ prefsKnown: false });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(screen.queryByText("overview is visible")).toBeNull();
		view.rerenderWith({ prefsKnown: true });
		expect(await screen.findByText("overview is visible")).toBeTruthy();
	});

	it("tells where the app in front is, at the start and after each move, for the address bar", async () => {
		const user = userEvent.setup();
		const onLocationChange = vi.fn();
		renderShell({ onLocationChange });
		await screen.findByText("overview is visible");
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
		await user.click(
			await screen.findByRole("button", { name: "go to web01" }),
		);
		await screen.findByText("machine web01 hardware");
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith(
				"/machines/web01/hardware",
			),
		);
	});

	it("a deep link is what the address bar says, not the app the shell would have started on", async () => {
		const onLocationChange = vi.fn();
		renderShell({
			initialOpen: "/machines/web01/hardware",
			onLocationChange,
		});
		await screen.findByText("machine web01 hardware");
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith(
				"/machines/web01/hardware",
			),
		);
		expect(onLocationChange).not.toHaveBeenCalledWith("/home");
	});

	it("says nothing about a web app (it has no page address) and keeps the last page address", async () => {
		const user = userEvent.setup();
		const onLocationChange = vi.fn();
		renderShell({ onLocationChange });
		await user.click(await screen.findByRole("button", { name: "open wiki" }));
		await screen.findByTestId("webview");
		expect(onLocationChange.mock.calls.map((c) => c[0])).toEqual(["/home"]);
	});

	it("a deep link to a screen opens its app at that screen", async () => {
		renderShell({ initialOpen: "/machines/web01/hardware" });
		expect(await screen.findByText("machine web01 hardware")).toBeTruthy();
	});

	it("a deep link that is not a page, or of an app the host lacks, is ignored", async () => {
		renderShell({ initialOpen: "https://evil.example/", features: ["home"] });
		expect(await screen.findByText("overview is visible")).toBeTruthy();
	});

	it("a link to another app brings that app forward at that screen; the first app keeps its place", async () => {
		const user = userEvent.setup();
		renderShell({ initialOpen: "/home" });
		await user.click(await screen.findByText("link to machines"));
		expect(await screen.findByText("machines list")).toBeTruthy();
		// Overview is still mounted behind it, hidden.
		const overview = document.querySelector<HTMLElement>(
			'[data-phone-app="home"]',
		);
		expect(overview?.hidden).toBe(true);
		expect(
			within(overview as HTMLElement).getByText(/overview is/),
		).toBeTruthy();
	});

	it("a menu outside the page router (go) reaches the owning app", async () => {
		const user = userEvent.setup();
		renderShell({ initialOpen: "/home" });
		await user.click(await screen.findByText("go to web01"));
		expect(await screen.findByText("machine web01 hardware")).toBeTruthy();
	});

	it("an app that is not in front is not visible to its page (streams pause)", async () => {
		const user = userEvent.setup();
		renderShell({ initialOpen: "/home" });
		await user.click(await screen.findByText("link to machines"));
		await screen.findByText("machines list");
		await waitFor(() =>
			expect(screen.getByText("overview is hidden")).toBeTruthy(),
		);
	});

	it("a web app opens as an app of its own with the WebView; back returns to where it came from", async () => {
		const user = userEvent.setup();
		renderShell({ initialOpen: "/home" });
		await user.click(await screen.findByText("open wiki"));
		expect(await screen.findByTestId("webview")).toBeTruthy();
		expect(frame("svc:aaaaaaaaaaaa")).not.toBeNull();
		await user.click(screen.getByRole("button", { name: "Back" }));
		await waitFor(() =>
			expect(screen.getByText("overview is visible")).toBeTruthy(),
		);
	});

	// A framed app that is detached and re-attached reloads (page state, scroll and typed text are lost), so bringing an app forward
	// must never move its element in the document. jsdom does not reload iframes, so the test watches the moves themselves.
	it("bringing an app forward again never moves the app's element (a framed app would reload)", async () => {
		const user = userEvent.setup();
		renderShell({ initialOpen: "/home" });
		await user.click(await screen.findByText("open wiki"));
		await screen.findByTestId("webview");
		const wiki = document.querySelector<HTMLElement>(
			'[data-phone-app="svc:aaaaaaaaaaaa"]',
		);
		expect(wiki).not.toBeNull();
		const moved: string[] = [];
		const note = (records: MutationRecord[]) => {
			for (const record of records) {
				for (const node of [...record.addedNodes, ...record.removedNodes]) {
					if (node instanceof HTMLElement && node.dataset.phoneApp)
						moved.push(node.dataset.phoneApp);
				}
			}
		};
		const watch = new MutationObserver(note);
		const root = document.querySelector(".nx-phone-apps") as HTMLElement;
		watch.observe(root, { childList: true });
		// Back to the Overview, then the web app again: the order of recency flips twice.
		await user.click(screen.getByRole("button", { name: "Back" }));
		await waitFor(() =>
			expect(screen.getByText("overview is visible")).toBeTruthy(),
		);
		await user.click(screen.getByText("open wiki"));
		await waitFor(() =>
			expect(
				document
					.querySelector('[data-phone-app="svc:aaaaaaaaaaaa"]')
					?.hasAttribute("hidden"),
			).toBe(false),
		);
		note(watch.takeRecords());
		watch.disconnect();
		expect(moved).toEqual([]);
		expect(document.querySelector('[data-phone-app="svc:aaaaaaaaaaaa"]')).toBe(
			wiki,
		);
		// The order of the hosts in the document stays the order they were first mounted in.
		expect(
			[...root.querySelectorAll<HTMLElement>("[data-phone-app]")].map(
				(el) => el.dataset.phoneApp,
			),
		).toEqual(["home", "svc:aaaaaaaaaaaa"]);
	});

	it("?open=svc:<routeId> opens the web app", async () => {
		renderShell({ initialOpen: "svc:aaaaaaaaaaaa" });
		expect(await screen.findByTestId("webview")).toBeTruthy();
	});

	it("?open=svc:<routeId> of an app that is gone says so and starts the Overview", async () => {
		renderShell({ initialOpen: "svc:bbbbbbbbbbbb", services: [] });
		expect(await screen.findByText("That app is not available")).toBeTruthy();
		expect(await screen.findByText("overview is visible")).toBeTruthy();
	});
});
