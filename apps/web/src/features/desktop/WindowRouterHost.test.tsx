import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { DEBIAN, detailOf } from "@/features/machines/test-fixtures";
import { APP_NAVS } from "@/features/native/app-navs";
import { ThemeProvider } from "@/lib/theme";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { appsFor } from "./builtin-apps";
import { DesktopProvider, OpenHrefProvider } from "./context";
import { openHref } from "./open-href";
import { testController } from "./test-utils";
import { WindowFrame } from "./WindowFrame";
import { WindowRouterHost } from "./WindowRouterHost";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	features: vi.fn(),
	watch: vi.fn(),
	capacity: vi.fn(),
	stats: vi.fn(),
	logs: vi.fn(),
	hostInfo: vi.fn(),
	isoList: vi.fn(),
	terminalStatus: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			get: { query: mocks.get },
			watch: { subscribe: mocks.watch },
			capacity: { query: mocks.capacity },
			stats: { query: mocks.stats },
			statsLive: { subscribe: () => ({ unsubscribe: () => {} }) },
			logs: { query: mocks.logs },
			terminal: { status: { query: mocks.terminalStatus } },
		},
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		iso: { list: { query: mocks.isoList } },
	},
}));

// Stand-ins for the two Settings pages the old addresses below lead to.
vi.mock("@/features/settings/SecurityKeysPage", () => ({
	SignInPage: () => <p>sign-in page</p>,
}));
vi.mock("@/features/settings/KeysPage", () => ({
	KeysPage: () => <p>keys page</p>,
}));

vi.mock("@/features/machines/detail/ConsoleTab", () => ({
	ConsoleTab: () => <p>console here</p>,
}));

// `/terminal` redirects (a REPLACE) to the session used last, the way the real landing page does (here: of window `w1`).
vi.mock("@/features/terminal/TerminalPage", async () => {
	const { Navigate } = await import("@tanstack/react-router");
	return {
		TerminalPage: ({ sessionId }: { sessionId?: string }) =>
			sessionId ? (
				<p>session {sessionId}</p>
			) : (
				<Navigate
					to="/terminal/last"
					search={{ instance: "w1" } as never}
					replace
				/>
			),
	};
});

// The Overview page stands in for "a page with links nobody handles", to see the link catcher at work.
vi.mock("@/features/home/HomePage", () => ({
	HomePage: () => (
		<div>
			<a href="/docker">plain link to docker</a>
			<a href="/docker" target="_blank" rel="noreferrer">
				link in a new tab
			</a>
			<a href="/download/file.iso" download>
				download link
			</a>
			<a href="https://elsewhere.example/page">link away</a>
		</div>
	),
}));

beforeEach(() => {
	mocks.terminalStatus
		.mockReset()
		.mockResolvedValue({ enrolled: false, user: null, tmux: null });
	mocks.get.mockReset().mockResolvedValue(detailOf(DEBIAN));
	mocks.features
		.mockReset()
		.mockResolvedValue(["home", "machines", "terminal", "docker"]);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.capacity.mockReset().mockResolvedValue({
		threads: 12,
		memoryMiB: 32768,
		pool: { availableBytes: 519 * 1024 ** 3 },
	});
	mocks.stats.mockReset().mockResolvedValue([]);
	mocks.logs.mockReset().mockResolvedValue([]);
	mocks.hostInfo
		.mockReset()
		.mockResolvedValue({ hostname: "neo-host", os: "Debian", timeZone: "UTC" });
	mocks.isoList.mockReset().mockResolvedValue([]);
	mockViewport(true);
});

const APPS = appsFor(["home", "machines", "docker", "terminal", "settings"]);

/** One window at `href` on a fresh controller, hosted the way the shell does (open callback, controller). */
function renderWindow(
	href: string,
	wrap: (node: ReactNode, id: string) => ReactNode = (n) => n,
	before?: (controller: ReturnType<typeof testController>) => void,
) {
	const controller = testController();
	before?.(controller);
	const id = openHref(controller, APPS, href);
	if (!id) throw new Error("window did not open");
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const open = (target: string) => openHref(controller, APPS, target);
	render(
		<ThemeProvider>
			<ToastProvider>
				<QueryClientProvider client={queryClient}>
					<ConfirmProvider>
						<DesktopProvider controller={controller}>
							<OpenHrefProvider value={open}>
								{wrap(<WindowRouterHost id={id} href={href} />, id)}
							</OpenHrefProvider>
						</DesktopProvider>
					</ConfirmProvider>
				</QueryClientProvider>
			</ToastProvider>
		</ThemeProvider>,
	);
	const wins = () => Object.values(controller.store.getState().windows);
	return { controller, id, wins };
}

describe("WindowRouterHost", () => {
	// An app that is not native keeps one window per detail page. Machines and the Terminal moved to one window per app, so
	// these cases switch them back, as the native describe below switches Machines on.
	const nav = APP_NAVS.machines;
	const before = { ...nav };
	const terminalNav = APP_NAVS.terminal;
	const terminalBefore = { ...terminalNav };
	beforeEach(() => {
		nav.native = false;
		terminalNav.native = false;
		// Which Terminal window a link goes to is tested in features/terminal; here a link opens what it names.
		delete terminalNav.resolveHref;
	});
	afterEach(() => {
		Object.assign(nav, before);
		Object.assign(terminalNav, terminalBefore);
	});

	it("renders the machine page at its href, and tab navigation stays inside the window", async () => {
		const user = userEvent.setup();
		const { controller, id, wins } = renderWindow(`/machines/${DEBIAN.name}`);
		expect(await screen.findByRole("heading", { level: 1 })).toBeTruthy();
		await user.click(await screen.findByRole("tab", { name: /Hardware/ }));
		await waitFor(() =>
			expect(controller.store.getState().windows[id]?.href).toBe(
				`/machines/${DEBIAN.name}/hardware`,
			),
		);
		// Same key: still one window, still the machine's.
		expect(wins()).toHaveLength(1);
		expect(controller.store.getState().windows[id]?.key).toBe(
			`machine:${DEBIAN.name}`,
		);
	});

	it("a link to another app opens or focuses that window and keeps this one", async () => {
		const user = userEvent.setup();
		mocks.get.mockRejectedValue(trpcError("No such machine", "NOT_FOUND"));
		const { controller, id, wins } = renderWindow("/machines/ghost");
		await user.click(await screen.findByRole("link", { name: "All machines" }));
		await waitFor(() => expect(wins()).toHaveLength(2));
		const keys = wins().map((w) => w.key);
		expect(keys).toEqual(["machine:ghost", "machines"]);
		// The machines window has the focus; the machine window stayed where it was.
		const machines = wins().find((w) => w.key === "machines");
		expect(controller.store.getState().focused).toBe(machines?.id);
		expect(controller.store.getState().windows[id]?.href).toBe(
			"/machines/ghost",
		);
		// A second click focuses the window that exists instead of opening another.
		await user.click(screen.getByRole("link", { name: "All machines" }));
		await waitFor(() =>
			expect(controller.store.getState().focused).toBe(machines?.id),
		);
		expect(wins()).toHaveLength(2);
	});

	it("a redirect onto a window that already exists closes this window and raises the other", async () => {
		// The window of session "last" is open already; a second window lands on /terminal and is sent to the same session.
		const { controller, wins } = renderWindow("/terminal", undefined, (c) => {
			openHref(c, APPS, "/terminal/last?instance=w1");
		});
		await waitFor(() => expect(wins()).toHaveLength(1));
		const only = wins()[0];
		expect(only?.key).toBe("terminal:w1");
		expect(controller.store.getState().focused).toBe(only?.id);
	});

	it("an unhandled plain link is pushed into the window router instead of leaving the desktop", async () => {
		const user = userEvent.setup();
		const { wins } = renderWindow("/home");
		await user.click(await screen.findByText("plain link to docker"));
		await waitFor(() =>
			expect(wins().map((w) => w.key)).toEqual(["home", "docker"]),
		);
	});

	it("links with a target, a download or another origin keep their browser behaviour", async () => {
		const user = userEvent.setup();
		const { wins } = renderWindow("/home");
		const page = await screen.findByText("plain link to docker");
		// The document listener runs after React's: a link the catcher took would already be cancelled. It cancels the
		// rest itself, so jsdom does not try to navigate.
		const cancelled: boolean[] = [];
		const onClick = (event: Event) => {
			cancelled.push(event.defaultPrevented);
			event.preventDefault();
		};
		document.addEventListener("click", onClick);
		for (const name of ["link in a new tab", "download link", "link away"]) {
			await user.click(
				within(page.parentElement as HTMLElement).getByText(name),
			);
		}
		document.removeEventListener("click", onClick);
		expect(cancelled).toEqual([false, false, false]);
		expect(wins()).toHaveLength(1);
	});
});

/** The window's own frame around the page, as the shell has it: the app frame needs the window it sits in. */
const framed = (node: ReactNode, id: string) => (
	<WindowFrame id={id}>{node}</WindowFrame>
);

describe("WindowRouterHost: a saved window at an old address of Settings", () => {
	it.each([
		["/settings/security", "/settings/sign-in", "sign-in page"],
		["/settings/api-tokens", "/settings/keys#api-tokens", "keys page"],
	])("%s opens %s in the same window", async (from, to, shown) => {
		mocks.features.mockResolvedValue(["home", "settings"]);
		const { controller, id, wins } = renderWindow(from);
		expect(await screen.findByText(shown)).toBeTruthy();
		await waitFor(() =>
			expect(controller.store.getState().windows[id]?.href).toBe(to),
		);
		expect(wins()).toHaveLength(1);
		expect(controller.store.getState().windows[id]?.key).toBe("settings");
	});
});

describe("WindowRouterHost: a native app is one window with a sidebar", () => {
	const nav = APP_NAVS.machines;
	const before = { ...nav };
	beforeEach(() => {
		nav.native = true;
	});
	afterEach(() => {
		Object.assign(nav, before);
		nav.useCounts = undefined;
	});

	it("opens at a machine under the key of the app, in a frame that names it, with the sidebar of its sections", async () => {
		const { controller, id } = renderWindow(`/machines/${DEBIAN.name}`, framed);
		expect(controller.store.getState().windows[id]?.key).toBe("machines");
		const sidebar = await screen.findByRole("navigation", {
			name: "Machines sections",
		});
		expect(
			document.querySelector("[data-app-frame='machines']")?.contains(sidebar),
		).toBe(true);
		expect(
			within(sidebar).getByRole("link", { name: "Machines" }),
		).toBeTruthy();
		expect(
			within(sidebar).getByRole("link", { name: "Disk image library" }),
		).toBeTruthy();
	});

	it("shows the live count the app gives a root beside its name, and none for a root without one", async () => {
		(nav as { useCounts?: unknown }).useCounts = () => ({ library: 7 });
		renderWindow(`/machines/${DEBIAN.name}`, framed);
		const sidebar = await screen.findByRole("navigation", {
			name: "Machines sections",
		});
		expect(
			within(sidebar).getByRole("link", { name: /Disk image library/ })
				.textContent,
		).toContain("7");
		expect(
			within(sidebar).getByRole("link", { name: "Machines" }).textContent,
		).toBe("Machines");
	});

	it("a sidebar link moves the same window to the other section", async () => {
		const user = userEvent.setup();
		const { controller, id, wins } = renderWindow(
			`/machines/${DEBIAN.name}`,
			framed,
		);
		const sidebar = await screen.findByRole("navigation", {
			name: "Machines sections",
		});
		await user.click(
			within(sidebar).getByRole("link", { name: "Disk image library" }),
		);
		await waitFor(() =>
			expect(controller.store.getState().windows[id]?.href).toBe(
				"/machines/library",
			),
		);
		expect(wins()).toHaveLength(1);
		expect(
			within(
				await screen.findByRole("navigation", { name: "Machines sections" }),
			)
				.getByRole("link", { name: "Disk image library" })
				.getAttribute("aria-current"),
		).toBe("page");
	});

	it("a link to another screen of the app stays in the window; a link to another app opens that app's window", async () => {
		const user = userEvent.setup();
		mocks.get.mockRejectedValue(trpcError("No such machine", "NOT_FOUND"));
		const { wins } = renderWindow("/machines/ghost", framed);
		await user.click(await screen.findByRole("link", { name: "All machines" }));
		await waitFor(() =>
			expect(screen.queryByRole("link", { name: "All machines" })).toBeNull(),
		);
		expect(wins().map((w) => w.key)).toEqual(["machines"]);
	});

	it("the sidebar is closed in a narrow window, and the toggle in the title bar is the window's to draw", async () => {
		renderWindow(`/machines/${DEBIAN.name}`, framed, (c) => {
			c.store.dispatch({
				type: "viewport",
				area: { x: 0, y: 0, w: 700, h: 600 },
			});
		});
		await screen.findByRole("heading", { level: 1 });
		expect(
			screen.queryByRole("navigation", { name: "Machines sections" }),
		).toBeNull();
	});
});
