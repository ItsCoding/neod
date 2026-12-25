import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { tailscaleStatus } from "./fixtures";
import { TailscalePage } from "./TailscalePage";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	network: { tailscale: { status: { query: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function renderPage() {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/settings/tailscale",
				component: TailscalePage,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/names",
				component: () => <p>names page</p>,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/settings/tailscale"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return router;
}

beforeEach(() => {
	mockViewport(true);
	api.features.list.query
		.mockReset()
		.mockResolvedValue(["settings", "settings.network", "gateway"]);
	api.network.tailscale.status.query
		.mockReset()
		.mockResolvedValue(tailscaleStatus());
});

describe("Settings > Tailscale", () => {
	it("shows a skeleton under the heading while the state loads, not a blank page", async () => {
		api.network.tailscale.status.query.mockReturnValue(new Promise(() => {}));
		renderPage();
		expect(
			await screen.findByRole("heading", { level: 1, name: "Tailscale" }),
		).toBeTruthy();
		expect(
			(await screen.findByLabelText("Tailscale")).querySelector(".skel"),
		).not.toBeNull();
	});

	it("says why Tailscale cannot be read and asks again on Try again", async () => {
		const user = userEvent.setup();
		api.network.tailscale.status.query
			.mockRejectedValueOnce(new Error("tailscaled is not running"))
			.mockResolvedValue(tailscaleStatus());
		renderPage();
		expect(
			await screen.findByText("Could not read the Tailscale state"),
		).toBeTruthy();
		expect(screen.getByText("tailscaled is not running")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText("Connected")).toBeTruthy();
		expect(screen.queryByText("Could not read the Tailscale state")).toBeNull();
	});

	it("links to Names & DNS, where the private names over Tailscale are set up", async () => {
		const user = userEvent.setup();
		const router = renderPage();
		expect(await screen.findByText("Connected")).toBeTruthy();
		const link = await screen.findByRole("link", { name: "Names & DNS" });
		expect(link.parentElement?.textContent).toBe(
			"Private names over Tailscale are set up under Names & DNS.",
		);
		await user.click(link);
		expect(await screen.findByText("names page")).toBeTruthy();
		expect(router.state.location.pathname).toBe("/settings/names");
	});

	it("says that the names need the gateway on a server without it", async () => {
		api.features.list.query.mockResolvedValue(["settings", "settings.network"]);
		renderPage();
		const link = await screen.findByRole("link", { name: "Names & DNS" });
		expect(link.parentElement?.textContent).toBe(
			"Private names over Tailscale need the gateway: see Names & DNS.",
		);
	});

	it("says neither while the features load", async () => {
		api.features.list.query.mockReturnValue(new Promise(() => {}));
		renderPage();
		expect(await screen.findByText("Connected")).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Names & DNS" })).toBeNull();
	});
});
