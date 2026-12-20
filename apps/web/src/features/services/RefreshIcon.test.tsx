import type { ServiceApp } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { trpcError } from "@/test/errors";
import { RefreshIconButton } from "./RefreshIcon";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	refresh: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		desktop: {
			services: {
				list: { query: mocks.list },
				refreshIcon: { mutate: mocks.refresh },
			},
		},
	},
}));

const ROUTE = "aaaaaaaaaaaa";
const service: ServiceApp = {
	routeId: ROUTE,
	label: "wiki",
	title: "wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "none",
	frame: "unknown",
	checkedAt: null,
};

function renderButton(routeId = ROUTE) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<RefreshIconButton routeId={routeId} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.features
		.mockReset()
		.mockResolvedValue(["desktop", "desktop.services", "gateway", "docker"]);
	mocks.list.mockReset().mockResolvedValue([service]);
	mocks.refresh.mockReset().mockResolvedValue({ ok: true });
});

describe("RefreshIconButton", () => {
	it("is absent where the desktop services are off, and for a route the desktop does not list", async () => {
		mocks.features.mockResolvedValue(["docker"]);
		const off = renderButton();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(off.container.textContent).toBe("");
		off.unmount();

		mocks.features.mockResolvedValue([
			"desktop",
			"desktop.services",
			"gateway",
		]);
		const unknown = renderButton("zzzzzzzzzzzz");
		await waitFor(() => expect(mocks.list).toHaveBeenCalled());
		expect(unknown.container.textContent).toBe("");
	});

	it("asks the server for this route only, says it is looking again, and reads the list again", async () => {
		const user = userEvent.setup();
		renderButton();
		await user.click(
			await screen.findByRole("button", { name: "Refresh icon" }),
		);
		await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
		expect(mocks.refresh).toHaveBeenCalledWith({ routeId: ROUTE });
		expect(await screen.findByText("Looking for the icon again")).toBeTruthy();
		await waitFor(() =>
			expect(mocks.list.mock.calls.length).toBeGreaterThan(1),
		);
	});

	it("shows the server's own words when it is too soon", async () => {
		mocks.refresh.mockRejectedValue(
			trpcError(
				"The icon was refreshed a moment ago. Try again in 20 seconds.",
				"CONFLICT",
			),
		);
		const user = userEvent.setup();
		renderButton();
		await user.click(
			await screen.findByRole("button", { name: "Refresh icon" }),
		);
		expect(await screen.findByText(/Try again in 20 seconds/)).toBeTruthy();
	});
});
