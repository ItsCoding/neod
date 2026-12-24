import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { SettingsPage } from "../SettingsPage";
import {
	dnsStatus,
	gatewayStatus,
	tailscaleStatus,
	unconfiguredGateway,
} from "./fixtures";
import { NetworkPage } from "./NetworkPage";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	network: {
		tailscale: { status: { query: vi.fn() } },
		gateway: { status: { query: vi.fn() } },
		dns: { status: { query: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function renderAt(path: string) {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/settings",
				component: SettingsPage,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/network",
				component: NetworkPage,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/security",
				component: () => <div>security</div>,
			}),
		]),
		history: createMemoryHistory({ initialEntries: [path] }),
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
}

beforeEach(() => {
	mockViewport(true);
	api.features.list.query.mockResolvedValue([
		"settings",
		"settings.network",
		"gateway",
	]);
	api.network.tailscale.status.query.mockResolvedValue(tailscaleStatus());
	api.network.gateway.status.query.mockResolvedValue(gatewayStatus());
	api.network.dns.status.query.mockResolvedValue(dnsStatus());
});

describe("NetworkPage states", () => {
	it("shows a skeleton under the heading while Tailscale and the gateway load, not a blank page", async () => {
		api.network.tailscale.status.query.mockReturnValue(new Promise(() => {}));
		api.network.gateway.status.query.mockReturnValue(new Promise(() => {}));
		renderAt("/settings/network");
		expect(
			await screen.findByRole("heading", { level: 1, name: "Network" }),
		).toBeTruthy();
		expect(
			(await screen.findByLabelText("Tailscale")).querySelector(".skel"),
		).not.toBeNull();
		await waitFor(() =>
			expect(
				screen.getByLabelText("Gateway").querySelector(".skel"),
			).not.toBeNull(),
		);
	});

	it("says why Tailscale cannot be read and asks again on Try again", async () => {
		const user = userEvent.setup();
		api.network.tailscale.status.query
			.mockRejectedValueOnce(new Error("tailscaled is not running"))
			.mockResolvedValue(tailscaleStatus());
		renderAt("/settings/network");
		expect(
			await screen.findByText("Could not read the Tailscale state"),
		).toBeTruthy();
		expect(screen.getByText("tailscaled is not running")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText("Connected")).toBeTruthy();
		expect(screen.queryByText("Could not read the Tailscale state")).toBeNull();
	});

	it("says why the gateway cannot be read and offers Try again", async () => {
		api.network.gateway.status.query.mockRejectedValue(
			new Error("caddy is down"),
		);
		renderAt("/settings/network");
		expect(await screen.findByText("Could not read the gateway")).toBeTruthy();
		expect(screen.getByText("caddy is down")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});
});

describe("NetworkPage", () => {
	it("shows Tailscale, the gateway and the Tailscale mode, but no LAN mode without its feature", async () => {
		renderAt("/settings/network");
		expect(await screen.findByText("Connected")).toBeTruthy();
		expect(await screen.findByText("Internal DNS & gateway")).toBeTruthy();
		expect(
			await screen.findByRole("switch", { name: "Tailscale mode" }),
		).toBeTruthy();
		expect(screen.queryByRole("switch", { name: "LAN mode" })).toBeNull();
		expect(screen.getByText("How it resolves")).toBeTruthy();
	});

	it("LAN mode appears with the feature gateway.lan-dns", async () => {
		api.features.list.query.mockResolvedValue([
			"settings",
			"settings.network",
			"gateway",
			"gateway.lan-dns",
		]);
		renderAt("/settings/network");
		expect(
			await screen.findByRole("switch", { name: "LAN mode" }),
		).toBeTruthy();
	});

	it("warns when no private DNS is answering", async () => {
		api.network.dns.status.query.mockResolvedValue(
			dnsStatus({
				tailscale: {
					enabled: false,
					active: false,
					listen: null,
					answer: null,
					message: null,
				},
			}),
		);
		renderAt("/settings/network");
		expect(await screen.findByText("No private DNS is answering")).toBeTruthy();
	});

	it("before the names are set only the gateway card shows", async () => {
		api.network.gateway.status.query.mockResolvedValue(unconfiguredGateway());
		renderAt("/settings/network");
		expect(
			await screen.findByRole("button", {
				name: "Set up names and certificate",
			}),
		).toBeTruthy();
		expect(screen.queryByText("Private DNS")).toBeNull();
	});

	it("without the gateway feature only Tailscale shows", async () => {
		api.features.list.query.mockResolvedValue(["settings", "settings.network"]);
		renderAt("/settings/network");
		expect(await screen.findByText("Connected")).toBeTruthy();
		expect(screen.queryByText("Internal DNS & gateway")).toBeNull();
		expect(api.network.gateway.status.query).not.toHaveBeenCalled();
	});

	it("the section tabs and the phone list offer Network only with its feature", async () => {
		renderAt("/settings/network");
		expect(
			await screen.findByRole("tab", { name: "Security & keys" }),
		).toBeTruthy();
		// The strip shows as soon as two sections are known (System is always there), so Network may load after it.
		expect(await screen.findByRole("tab", { name: "Network" })).toBeTruthy();
	});

	it("the phone settings list has a Network row", async () => {
		mockViewport(false);
		renderAt("/settings");
		expect(await screen.findByText("Network")).toBeTruthy();
	});
});
