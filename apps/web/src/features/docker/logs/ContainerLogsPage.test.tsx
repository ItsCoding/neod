import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { container } from "../test-fixtures";
import { ContainerLogsPage } from "./ContainerLogsPage";

/** The screen of one container: a hero card (name, state, image, facts, actions) over the shared log viewer. */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	action: vi.fn(),
	stream: vi.fn(),
	hostInfo: vi.fn(),
	createSession: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		terminal: { sessions: { create: { mutate: mocks.createSession } } },
		docker: {
			containers: {
				list: { query: mocks.list },
				action: { mutate: mocks.action },
			},
			logs: { stream: { subscribe: mocks.stream } },
		},
	},
}));

const WEB = container({
	id: "1a2b3c4d5e6f",
	name: "webapp-web-1",
	stack: "webapp",
	service: "web",
	image: "nginx:1.27",
	ports: ["8080"],
	cpuPercent: 2.5,
	memoryBytes: 64 * 1e6,
	restartCount: 2,
});
const STOPPED = container({
	id: "9f8e7d6c5b4a",
	name: "old-1",
	state: "exited",
	exitCode: 0,
	startedAt: null,
	cpuPercent: null,
	memoryBytes: null,
});

const WINDOW: AppHost = {
	kind: "window",
	app: "docker",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
};

function renderPage(id: string, host: AppHost | null = WINDOW) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<ContainerLogsPage id={id} />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({
			initialEntries: ["/docker/containers", `/docker/containers/${id}/logs`],
			initialIndex: 1,
		}),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<AppHostContext.Provider value={host}>
				<RouterProvider router={router} />
			</AppHostContext.Provider>
		</QueryClientProvider>,
	);
	return router;
}

const heroOf = async () =>
	(await screen.findByRole("heading", { level: 1 })).closest(
		".hero",
	) as HTMLElement;
const factOf = (hero: HTMLElement, label: string) =>
	within(hero)
		.getByText(label, { selector: "dt" })
		.parentElement?.querySelector("dd");

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue([WEB, STOPPED]);
	mocks.action.mockReset().mockResolvedValue({ ok: true });
	mocks.stream.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "UTC" });
});

describe("ContainerLogsPage as a screen with a hero", () => {
	it("names the container with its state and image", async () => {
		renderPage(WEB.id);
		const hero = await heroOf();
		expect(within(hero).getByRole("heading", { level: 1 }).textContent).toBe(
			"webapp-web-1",
		);
		expect(hero.querySelector(".hero-badges")?.textContent).toContain(
			"Running",
		);
		expect(hero.querySelector(".hero-sub")?.textContent).toBe("nginx:1.27");
	});

	it("has the facts Stack (a link), Ports, CPU · Memory and Uptime · Restarts", async () => {
		renderPage(WEB.id);
		const hero = await heroOf();
		const stack = factOf(hero, "Stack");
		expect(
			within(stack as HTMLElement)
				.getByRole("link", { name: "webapp" })
				.getAttribute("href"),
		).toBe("/docker/webapp");
		expect(factOf(hero, "Ports")?.textContent).toBe("8080");
		expect(factOf(hero, "CPU · Memory")?.textContent).toBe("2.5% · 64 MB");
		expect(factOf(hero, "Uptime · Restarts")?.textContent).toBe("3 h · 2");
	});

	it("says none for a container outside a stack and - for what a stopped one does not have", async () => {
		renderPage(STOPPED.id);
		const hero = await heroOf();
		expect(factOf(hero, "Stack")?.textContent).toBe("none");
		expect(factOf(hero, "Ports")?.textContent).toBe("-");
		expect(factOf(hero, "CPU · Memory")?.textContent).toBe("-");
		expect(factOf(hero, "Uptime · Restarts")?.textContent).toBe("- · 0");
	});

	it("links back up to the containers on a window, and not on the phone", async () => {
		renderPage(WEB.id);
		const hero = await heroOf();
		expect(
			within(hero)
				.getByRole("link", { name: "Containers" })
				.getAttribute("href"),
		).toBe("/docker/containers");
	});

	it("leaves the back link to the phone's navigation bar", async () => {
		renderPage(WEB.id, { ...WINDOW, kind: "phone", wide: false });
		const hero = await heroOf();
		expect(within(hero).queryByRole("link", { name: "Containers" })).toBeNull();
	});

	it("Restart and Stop act on the container", async () => {
		const user = userEvent.setup();
		renderPage(WEB.id);
		const hero = await heroOf();
		await user.click(within(hero).getByRole("button", { name: "Restart" }));
		await waitFor(() =>
			expect(mocks.action).toHaveBeenCalledWith({
				id: WEB.id,
				action: "restart",
			}),
		);
		await user.click(within(hero).getByRole("button", { name: "Stop" }));
		await waitFor(() =>
			expect(mocks.action).toHaveBeenCalledWith({ id: WEB.id, action: "stop" }),
		);
	});

	it("a stopped container has Start, and no shell to open", async () => {
		renderPage(STOPPED.id);
		const hero = await heroOf();
		expect(within(hero).getByRole("button", { name: "Start" })).toBeTruthy();
		expect(
			(
				within(hero).getByRole("button", {
					name: "Open shell",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("Open shell starts a session in the container and opens the terminal on it", async () => {
		mocks.createSession.mockResolvedValue({ id: "abc1234567" });
		const user = userEvent.setup();
		const router = renderPage(WEB.id);
		const hero = await heroOf();
		await user.click(within(hero).getByRole("button", { name: "Open shell" }));
		await waitFor(() =>
			expect(mocks.createSession).toHaveBeenCalledWith({
				target: "1a2b3c4d5e6f",
				name: "webapp-web-1",
			}),
		);
		await waitFor(() =>
			expect(router.state.location.href).toBe("/terminal/abc1234567"),
		);
	});

	it("still says so for a container that does not exist", async () => {
		renderPage("ffffffffffff");
		expect(await screen.findByText("No such container")).toBeTruthy();
	});
});
