import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { item } from "../test-fixtures";
import { ItemPage } from "./ItemPage";

/** Where the two deletes of an item go: with `DONE`, so that leaving asks nothing about what went with the item. */

const api = vi.hoisted(() => ({
	backups: {
		items: {
			get: { query: vi.fn() },
			points: { query: async () => [] },
			runs: { query: async () => [] },
			folders: { remove: { mutate: async () => ({}) } },
		},
		servers: {
			list: { query: async () => ({ servers: [] }) },
			removeItem: { mutate: async () => ({}) },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function view(page: React.ReactElement) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const router = createRouter({
		routeTree: createRootRoute({ component: () => page }),
		history: createMemoryHistory({ initialEntries: ["/backups/item/f1"] }),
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

describe("an item that is deleted", () => {
	it.each([
		["host-folders", undefined, "Remove this item…", "Remove item"],
		["server-folders", "schedule", "Delete this item…", "Delete item"],
	] as const)("%s", async (kind, tab, open, confirm) => {
		const user = userEvent.setup();
		api.backups.items.get.query.mockResolvedValue(
			// the second delete is offered for an item whose server was removed
			item({
				id: "f1",
				kind,
				name: "photos",
				group: "server:srv-0123456789ab",
			}),
		);
		const router = view(<ItemPage id="f1" tab={tab} />);
		if (kind === "host-folders")
			await user.click(await screen.findByRole("button", { name: /More/ }));
		await user.click(
			await screen.findByRole(kind === "host-folders" ? "menuitem" : "button", {
				name: open,
			}),
		);
		await user.type(await screen.findByRole("textbox"), "photos");
		await user.click(screen.getByRole("button", { name: confirm }));
		await waitFor(() =>
			expect(router.history.location.pathname).toBe("/backups"),
		);
		expect(router.history.location.state).toMatchObject(DONE);
	});
});
