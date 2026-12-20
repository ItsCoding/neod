import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { useAppHost, useImmersive } from "@/features/native/app-host";
import { type WindowApi, WindowContext } from "@/lib/window";
import { mockViewport } from "@/test/media";
import { DesktopProvider } from "./context";
import { openWindow, testController } from "./test-utils";
import { WindowAppFrame } from "./WindowAppFrame";

function Page({ immersive = false }: { immersive?: boolean }) {
	const host = useAppHost();
	useImmersive(immersive);
	return (
		<div>
			<button type="button" onClick={() => host?.back()}>
				up
			</button>
			<button type="button" onClick={() => host?.setBadge(3)}>
				badge
			</button>
			<span data-testid="kind">{host?.kind}</span>
			<span data-testid="app">{host?.app}</span>
		</div>
	);
}

function setup(
	href: string,
	over: {
		immersive?: boolean;
		app?: "machines" | "files";
		wide?: boolean;
		client?: QueryClient;
	} = {},
) {
	mockViewport(true);
	const controller = testController();
	const id =
		openWindow(controller, over.app ?? "machines", {
			href,
			size: { w: over.wide ? 1000 : 600, h: 600 },
		}) ?? "";
	const root = createRootRoute({
		component: () => (
			<WindowAppFrame>
				<Outlet />
			</WindowAppFrame>
		),
	});
	const any = createRoute({
		getParentRoute: () => root,
		path: "$",
		component: () => <Page immersive={over.immersive} />,
	});
	const router = createRouter({
		routeTree: root.addChildren([any]),
		history: createMemoryHistory({ initialEntries: [href] }),
	});
	const api = { id, key: over.app ?? "machines" } as WindowApi;
	const page = (
		<DesktopProvider controller={controller}>
			<WindowContext.Provider value={{ window: api, visible: true }}>
				<RouterProvider router={router} />
			</WindowContext.Provider>
		</DesktopProvider>
	);
	render(
		over.client ? (
			<QueryClientProvider client={over.client}>{page}</QueryClientProvider>
		) : (
			page
		),
	);
	return { controller, id, router };
}

/** A window wide enough for its sidebar to be open, with the queries the sidebars ask. */
function setupWide(href: string, app: "machines" | "files") {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], []);
	return setup(href, { app, wide: true, client });
}

describe("WindowAppFrame", () => {
	it("gives the page a window host named after the window's app", async () => {
		setup("/machines/web01");
		expect((await screen.findByTestId("kind")).textContent).toBe("window");
		expect(screen.getByTestId("app").textContent).toBe("machines");
	});

	it("back goes up to the parent screen with a replace, and does nothing on a root", async () => {
		const { router } = setup("/machines/web01/hardware");
		await userEvent.click(await screen.findByRole("button", { name: "up" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/machines"),
		);
		await userEvent.click(screen.getByRole("button", { name: "up" }));
		expect(router.state.location.pathname).toBe("/machines");
		router.history.back();
		expect(router.state.location.pathname).not.toBe("/machines/web01/hardware");
	});

	it("setBadge reaches the window's Dock badge", async () => {
		const { controller, id } = setup("/machines");
		await userEvent.click(await screen.findByRole("button", { name: "badge" }));
		expect(controller.store.getState().windows[id]?.badge).toBe(3);
	});

	it("useImmersive hides the window's title bar while the page is mounted (Fill window)", async () => {
		const { controller, id } = setup("/machines", { immersive: true });
		await screen.findByRole("button", { name: "up" });
		expect(controller.store.getState().windows[id]?.chromeless).toBe(true);
		act(() => {});
	});

	it("a Files window's sidebar has a resize handle; another app's sidebar has none", async () => {
		setupWide("/files", "files");
		await screen.findByTestId("kind");
		expect(document.querySelector(".nx-side")).toBeTruthy();
		expect(screen.getByRole("separator")).toBeTruthy();
	});

	it("an app that did not opt in keeps its fixed sidebar", async () => {
		setupWide("/machines", "machines");
		await screen.findByTestId("kind");
		expect(document.querySelector(".nx-side")).toBeTruthy();
		expect(screen.queryByRole("separator")).toBeNull();
	});

	it("is transparent outside a window", async () => {
		const root = createRootRoute({
			component: () => (
				<WindowAppFrame>
					<Outlet />
				</WindowAppFrame>
			),
		});
		const any = createRoute({
			getParentRoute: () => root,
			path: "$",
			component: () => <p>plain page</p>,
		});
		render(
			<RouterProvider
				router={createRouter({
					routeTree: root.addChildren([any]),
					history: createMemoryHistory({ initialEntries: ["/x"] }),
				})}
			/>,
		);
		expect(await screen.findByText("plain page")).toBeTruthy();
		expect(document.querySelector("[data-app-frame]")).toBeNull();
	});
});
