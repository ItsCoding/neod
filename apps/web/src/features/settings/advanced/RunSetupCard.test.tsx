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
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { AccessProvider } from "@/features/access/useAccess";
import { RunSetupCard } from "./RunSetupCard";

const api = vi.hoisted(() => ({
	access: { mine: { query: vi.fn() } },
	settings: { checklist: { set: { mutate: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function renderCard() {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/settings/advanced",
				component: () => <RunSetupCard />,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/setup",
				component: () => <p>The setup list</p>,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/settings/advanced"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<AccessProvider>
					<RouterProvider router={router} />
				</AccessProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, router, client };
}

const button = () => screen.findByRole("button", { name: "Run setup again" });

beforeEach(() => {
	api.access.mine.query
		.mockReset()
		.mockResolvedValue({ network: "lan", levels: { settings: "full" } });
	api.settings.checklist.set.mutate
		.mockReset()
		.mockResolvedValue({ skipped: [], hidden: false });
});

describe("Settings > Advanced: Run setup again", () => {
	it("says what it does and changes nothing until it is pressed", async () => {
		renderCard();
		expect(
			await screen.findByText(
				"Walk through the first-run steps again. Nothing changes if you leave everything as it is.",
			),
		).toBeTruthy();
		expect(api.settings.checklist.set.mutate).not.toHaveBeenCalled();
	});

	it("shows the setup list again and goes to it", async () => {
		const user = userEvent.setup();
		const { router, client } = renderCard();
		await user.click(await button());
		expect(await screen.findByText("The setup list")).toBeTruthy();
		expect(router.state.location.pathname).toBe("/settings/setup");
		expect(api.settings.checklist.set.mutate).toHaveBeenCalledWith({
			restart: true,
		});
		// what the next page reads is the new answer: a hidden list would send it away again
		expect(client.getQueryData(["settings", "checklist"])).toEqual({
			skipped: [],
			hidden: false,
		});
	});

	it("stays on the page and says why when the server refuses", async () => {
		const user = userEvent.setup();
		api.settings.checklist.set.mutate.mockRejectedValue(new Error("Not here."));
		const { router } = renderCard();
		await user.click(await button());
		await waitFor(() => expect(screen.getByText(/Not here\./)).toBeTruthy());
		expect(router.state.location.pathname).toBe("/settings/advanced");
	});

	it("is not offered where Settings can only be viewed", async () => {
		api.access.mine.query.mockResolvedValue({
			network: "tailscale",
			levels: { settings: "view" },
		});
		renderCard();
		await waitFor(() => expect(api.access.mine.query).toHaveBeenCalled());
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: "Run setup again" }),
			).toBeNull(),
		);
	});

	it("is accessible", async () => {
		const { container } = renderCard();
		await button();
		expect((await axe(container)).violations).toEqual([]);
	});
});
