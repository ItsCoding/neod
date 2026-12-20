import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { status as connStatus, target } from "@/features/connectivity/fixtures";
import { run } from "@/features/speedtest/fixtures";
import { StatusStrip } from "./StatusStrip";

const api = vi.hoisted(() => ({
	connectivity: {
		status: { query: vi.fn() },
		watch: { subscribe: vi.fn() },
	},
	speedtest: { latest: { query: vi.fn() } },
	features: { list: { query: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function show(features: string[] = ["home", "activity"]) {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/",
				component: StatusStrip,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], features);
	return render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	api.connectivity.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	api.connectivity.status.query.mockResolvedValue(connStatus());
	api.speedtest.latest.query.mockResolvedValue(run());
});

describe("StatusStrip", () => {
	it("says the internet is up, with the idle latency, and links to Connectivity", async () => {
		show();
		const link = await screen.findByRole("link", { name: /Internet up/ });
		expect(link.getAttribute("href")).toBe("/network/connectivity");
		// Cloudflare 9 ms, Google 12 ms, Quad9 15 ms: the middle one.
		expect(link.textContent).toContain("12 ms idle");
	});

	it("shows the last speed test with its values and links to Speed", async () => {
		show();
		const link = await screen.findByRole("link", { name: /143 Mbps down/ });
		expect(link.getAttribute("href")).toBe("/network/speed");
		expect(link.textContent).toContain("24.5 Mbps up");
		expect(link.textContent).toContain("last speed test");
	});

	it("says when the internet is down, and leaves out the latency of a check that does not answer", async () => {
		api.connectivity.status.query.mockResolvedValue(
			connStatus({
				internet: {
					state: "down",
					since: 1_000,
					quorum: 2,
					up: 0,
					total: 1,
					uptime: { h24: 0, d7: 0, d30: 0 },
				},
				targets: [
					target({
						id: "a",
						state: "down",
						latencyMs: null,
						group: "internet",
					}),
				],
			}),
		);
		show();
		const link = await screen.findByRole("link", { name: /Internet down/ });
		expect(link.textContent).not.toContain("idle");
	});

	it("leaves out the speed test until one has run", async () => {
		api.speedtest.latest.query.mockResolvedValue(null);
		show();
		await screen.findByRole("link", { name: /Internet up/ });
		expect(screen.queryByRole("link", { name: /Mbps/ })).toBeNull();
	});

	it("shows nothing without the Activity feature", () => {
		const { container } = show(["home"]);
		expect(container.querySelector(".net-strip")).toBeNull();
		expect(api.connectivity.status.query).not.toHaveBeenCalled();
	});
});
