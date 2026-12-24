import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { SettingsPage } from "../SettingsPage";
import { dnsStatus, gatewayStatus, unconfiguredGateway } from "./fixtures";
import { NamesPage } from "./NamesPage";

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
				path: "/settings/names",
				component: NamesPage,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/appearance",
				component: () => <div>appearance</div>,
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
	api.network.gateway.status.query.mockResolvedValue(gatewayStatus());
	api.network.dns.status.query.mockResolvedValue(dnsStatus());
});

describe("NamesPage and the Tailscale page", () => {
	it.each([
		["with the gateway", ["settings", "settings.network", "gateway"]],
		["without the gateway", ["settings", "settings.network"]],
	])("links to Tailscale %s", async (_name, features) => {
		api.features.list.query.mockResolvedValue(features);
		renderAt("/settings/names");
		const link = await screen.findByRole("link", { name: "Tailscale" });
		expect(link.getAttribute("href")).toBe("/settings/tailscale");
	});
});

describe("NamesPage states", () => {
	it("shows a skeleton under the heading while the gateway loads, not a blank page", async () => {
		api.network.gateway.status.query.mockReturnValue(new Promise(() => {}));
		renderAt("/settings/names");
		expect(
			await screen.findByRole("heading", { level: 1, name: "Names & DNS" }),
		).toBeTruthy();
		await waitFor(() =>
			expect(
				screen.getByLabelText("Gateway").querySelector(".skel"),
			).not.toBeNull(),
		);
	});

	it("says why the gateway cannot be read and offers Try again", async () => {
		api.network.gateway.status.query.mockRejectedValue(
			new Error("caddy is down"),
		);
		renderAt("/settings/names");
		expect(await screen.findByText("Could not read the gateway")).toBeTruthy();
		expect(screen.getByText("caddy is down")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});
});

describe("NamesPage", () => {
	it("shows the gateway and the Tailscale mode, but no LAN mode without its feature, and no Tailscale card", async () => {
		renderAt("/settings/names");
		expect(await screen.findByText("Internal DNS & gateway")).toBeTruthy();
		expect(
			await screen.findByRole("switch", { name: "Tailscale mode" }),
		).toBeTruthy();
		expect(screen.queryByRole("switch", { name: "LAN mode" })).toBeNull();
		expect(screen.getByText("How it resolves")).toBeTruthy();
		expect(screen.queryByLabelText("Tailscale")).toBeNull();
		expect(screen.queryByText("Connected")).toBeNull();
	});

	it("LAN mode appears with the feature gateway.lan-dns", async () => {
		api.features.list.query.mockResolvedValue([
			"settings",
			"settings.network",
			"gateway",
			"gateway.lan-dns",
		]);
		renderAt("/settings/names");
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
		renderAt("/settings/names");
		expect(await screen.findByText("No private DNS is answering")).toBeTruthy();
	});

	it("before the names are set only the gateway card shows", async () => {
		api.network.gateway.status.query.mockResolvedValue(unconfiguredGateway());
		renderAt("/settings/names");
		expect(
			await screen.findByRole("button", {
				name: "Set up names and certificate",
			}),
		).toBeTruthy();
		expect(screen.queryByText("Private DNS")).toBeNull();
	});

	it("without the gateway feature it says what needs the gateway", async () => {
		api.features.list.query.mockResolvedValue(["settings", "settings.network"]);
		renderAt("/settings/names");
		expect(
			await screen.findByLabelText("Names, certificate and DNS"),
		).toBeTruthy();
		expect(screen.queryByText("Internal DNS & gateway")).toBeNull();
		expect(api.network.gateway.status.query).not.toHaveBeenCalled();
	});

	it("the section tabs and the phone list offer Names & DNS only with their feature", async () => {
		renderAt("/settings/names");
		expect(
			await screen.findByRole("tab", { name: "Sign-in security" }),
		).toBeTruthy();
		// The strip shows as soon as two sections are known (About is always there), so this one may load after it.
		expect(
			await screen.findByRole("tab", { name: "Names & DNS" }),
		).toBeTruthy();
	});

	it("the phone settings list has a Names & DNS row and a Tailscale row", async () => {
		mockViewport(false);
		renderAt("/settings");
		expect(await screen.findByText("Names & DNS")).toBeTruthy();
		expect(screen.getByText("Tailscale")).toBeTruthy();
	});
});
