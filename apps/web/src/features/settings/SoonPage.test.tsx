import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SoonPage } from "./SoonPage";
import type { SectionId } from "./sections";

function renderSoon(id: SectionId) {
	const root = createRootRoute();
	const route = createRoute({
		getParentRoute: () => root,
		path: "/",
		component: () => <SoonPage id={id} />,
	});
	const router = createRouter({
		routeTree: root.addChildren([route]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const client = new QueryClient();
	client.setQueryData(["features"], []);
	render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

describe("SoonPage", () => {
	it.each([
		["firewall", "Firewall & ports"],
		["vms", "Virtual machines"],
		["sharing", "File sharing"],
		["logs", "Logs & audit"],
	] as const)("says of %s only that it is coming", async (id, title) => {
		renderSoon(id);
		expect(
			await screen.findByRole("heading", { level: 1, name: title }),
		).toBeTruthy();
		expect(screen.getByText("Under construction, coming soon")).toBeTruthy();
		// nothing to press, and nothing that looks like a setting
		expect(screen.queryByRole("button")).toBeNull();
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByRole("switch")).toBeNull();
	});

	it("says where the password is changed today", async () => {
		renderSoon("account");
		const link = await screen.findByRole("link", { name: "Sign-in security" });
		expect(link.getAttribute("href")).toBe("/settings/sign-in#change-password");
		expect(link.parentElement?.textContent).toBe(
			"Change your password under Sign-in security.",
		);
	});

	it("says where a restart is offered today", async () => {
		renderSoon("power");
		const link = await screen.findByRole("link", { name: "Maintenance" });
		expect(link.getAttribute("href")).toBe("/maintenance");
		expect(link.parentElement?.textContent).toBe(
			"When updates need a restart, Maintenance offers it.",
		);
	});
});
