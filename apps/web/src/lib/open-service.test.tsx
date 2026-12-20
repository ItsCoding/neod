import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { useOpenService } from "./open-service";

const mocks = vi.hoisted(() => ({ features: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: { features: { list: { query: mocks.features } } },
}));

function Entry() {
	const open = useOpenService();
	return open ? (
		<button type="button" onClick={() => open("aaaaaaaaaaaa")}>
			Open in desktop
		</button>
	) : (
		<p>no desktop</p>
	);
}

function renderClassic(features: string[], desktop = true) {
	mocks.features.mockResolvedValue(features);
	mockViewport(desktop);
	const root = createRootRoute({ component: Entry });
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return router;
}

beforeEach(() => mocks.features.mockReset());

describe("useOpenService in the classic view", () => {
	it("goes to the desktop with the route as the deep link", async () => {
		const router = renderClassic(["desktop", "desktop.services", "gateway"]);
		await userEvent.click(
			await screen.findByRole("button", { name: "Open in desktop" }),
		);
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				`/desktop?open=svc%3A${"a".repeat(12)}`,
			),
		);
	});

	it("is not offered without the features or on a phone-sized screen", async () => {
		renderClassic(["gateway"]);
		await screen.findByText("no desktop");
		document.body.innerHTML = "";
		renderClassic(["desktop", "desktop.services"], false);
		await screen.findByText("no desktop");
	});
});
