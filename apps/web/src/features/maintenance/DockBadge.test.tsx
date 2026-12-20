import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MaintenanceBadge } from "./DockBadge";

const api = vi.hoisted(() => ({
	maintenance: { badge: { query: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const show = (enabled: boolean) =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<MaintenanceBadge enabled={enabled}>
				{(n) => <p data-testid="n">{n}</p>}
			</MaintenanceBadge>
		</QueryClientProvider>,
	);

describe("MaintenanceBadge", () => {
	beforeEach(() => api.maintenance.badge.query.mockReset());

	it("hands the Dock the number of targets with security updates", async () => {
		api.maintenance.badge.query.mockResolvedValue({ security: 2, vulns: 0 });
		show(true);
		expect((await screen.findByText("2")).textContent).toBe("2");
	});

	it("adds the public findings that have a fix", async () => {
		api.maintenance.badge.query.mockResolvedValue({ security: 2, vulns: 3 });
		show(true);
		expect((await screen.findByText("5")).textContent).toBe("5");
	});

	it("is 0 and asks nothing while the app is not in this desktop", () => {
		show(false);
		expect(screen.getByTestId("n").textContent).toBe("0");
		expect(api.maintenance.badge.query).not.toHaveBeenCalled();
	});
});
