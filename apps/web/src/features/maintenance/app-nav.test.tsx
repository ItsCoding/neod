import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { maintenanceNav } from "./app-nav";
import { api, FEATURES, resetApi } from "./native-harness";

vi.mock("@/lib/trpc", async () => ({
	trpcClient: (await import("./native-harness")).api,
}));
// The sidebar reads the address of its window's router; this test has no router.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useRouterState: () => "/maintenance",
}));

/**
 * The sidebar of the Maintenance window polls the three lists its counts come from, so it only does so while Maintenance is
 * switched on (or not yet known): with it off, every poll would fail and the sections lead to "Maintenance is switched off".
 */

beforeEach(() => {
	resetApi();
});

function renderSidebar(features: readonly string[]) {
	api.features.list.query.mockResolvedValue([...features]);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	queryClient.setQueryData(["features"], [...features]);
	const Sidebar = maintenanceNav.Sidebar as () => React.JSX.Element;
	render(
		<QueryClientProvider client={queryClient}>
			<Sidebar />
		</QueryClientProvider>,
	);
}

describe("the Maintenance sidebar", () => {
	it("with Maintenance on counts the sections from the lists", async () => {
		renderSidebar(FEATURES);
		await waitFor(() =>
			expect(api.maintenance.overview.query).toHaveBeenCalled(),
		);
		expect(api.maintenance.vulns.list.query).toHaveBeenCalled();
		expect(api.maintenance.changelogs.list.query).toHaveBeenCalled();
	});

	it("with Maintenance off keeps the plain sections and asks the server for nothing", async () => {
		renderSidebar(FEATURES.filter((name) => name !== "updates"));
		for (const [name, href] of [
			["Overview", "/maintenance"],
			["Vulnerabilities", "/maintenance/vulnerabilities"],
			["Changelogs", "/maintenance/changelogs"],
			["Auto-update", "/maintenance/auto-update"],
		] as const)
			expect(
				(
					await screen.findByRole("link", { name: new RegExp(`^${name}`) })
				).getAttribute("href"),
			).toBe(href);
		// give a poll the time it would need to start
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(api.maintenance.overview.query).not.toHaveBeenCalled();
		expect(api.maintenance.vulns.list.query).not.toHaveBeenCalled();
		expect(api.maintenance.changelogs.list.query).not.toHaveBeenCalled();
	});
});
