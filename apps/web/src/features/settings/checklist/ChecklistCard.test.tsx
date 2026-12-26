import { NOTIFICATION_EVENTS } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ChecklistCard, ChecklistSummary } from "./ChecklistCard";
import { type checklistApi, serveChecklist } from "./fixtures";

const api = await vi.hoisted(async () =>
	(await import("./fixtures")).checklistApi(),
);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function renderWith(component: () => React.ReactNode) {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/settings/setup",
				component,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/settings/setup"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<RouterProvider router={router} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, router };
}

const card = async () => {
	const region = await screen.findByRole("region", {
		name: "Finish setting up",
	});
	// every answer is in
	await waitFor(() =>
		expect(within(region).queryByText("Checking…")).toBeNull(),
	);
	return within(region);
};

const rows = () =>
	[...document.querySelectorAll<HTMLElement>(".set-todo > li")].map(
		(li) => li.querySelector("b")?.textContent,
	);

beforeEach(() => {
	serveChecklist(api as ReturnType<typeof checklistApi>);
});

describe("Finish setting up", () => {
	it("lists what waits and what is done, and counts the recommended steps", async () => {
		renderWith(ChecklistCard);
		const region = await card();
		expect(region.getByText("2 of 5 done")).toBeTruthy();
		expect(rows()).toEqual([
			"Automatic security updates",
			"Tailscale",
			"Alerts",
			"HTTPS names",
			"Two-factor or a passkey",
		]);
		expect(
			region.getByText("neo.example.com, with a valid certificate"),
		).toBeTruthy();
		expect(region.getByText("The authenticator app is on")).toBeTruthy();
		// a step that is done is not skipped, and can be opened again
		expect(
			region.queryByRole("button", { name: "Skip: HTTPS names" }),
		).toBeNull();
		expect(
			region
				.getByRole("link", { name: "Open: HTTPS names" })
				.getAttribute("href"),
		).toBe("/settings/names");
		expect(
			region
				.getByRole("link", { name: "Set up: Tailscale" })
				.getAttribute("href"),
		).toBe("/settings/tailscale");
	});

	it("keeps the optional steps under More to set up, without Skip", async () => {
		renderWith(ChecklistCard);
		const region = await card();
		const more = region.getByText("More to set up").closest("details");
		if (!more) throw new Error("no fold");
		expect(
			[...more.querySelectorAll("li b")].map((b) => b.textContent),
		).toEqual(["Public addresses (Cloudflare)", "Backups"]);
		expect(within(more).queryByRole("button", { name: /^Skip/ })).toBeNull();
	});

	it("says of an open step what it is missing, where the answer tells", async () => {
		renderWith(ChecklistCard);
		const region = await card();
		expect(
			await region.findByText("The place for backups is not ready"),
		).toBeTruthy();
	});

	it("counts machines in a plain folder, and asks for the items only then", async () => {
		renderWith(ChecklistCard);
		await (await card()).findByText("The place for backups is not ready");
		expect(api.backups.items.list.query).not.toHaveBeenCalled();
		cleanup();
		api.backups.items.summary.query.mockResolvedValue({
			repository: { state: "no-share", share: null, lastCheckOk: null },
			counts: { protected: 1, incomplete: 0 },
		});
		api.backups.items.list.query.mockResolvedValue([
			{ kind: "machine", state: "protected", target: { mount: "nas" } },
		]);
		renderWith(ChecklistCard);
		const region = await card();
		// done, and an optional step that is done leaves the list
		await waitFor(() => expect(region.queryByText("Backups")).toBeNull());
		expect(region.getByText("Public addresses (Cloudflare)")).toBeTruthy();
		expect(api.backups.items.list.query).toHaveBeenCalled();
	});

	it("says that every alert is switched off, whatever else is set up", async () => {
		api.notifications.get.query.mockResolvedValue({
			smtp: { user: "", passwordSet: false },
			events: Object.fromEntries(NOTIFICATION_EVENTS.map((e) => [e, false])),
			push: { devices: [], reachable: 1 },
		});
		renderWith(ChecklistCard);
		const region = await card();
		expect(await region.findByText("Every alert is switched off")).toBeTruthy();
	});

	it("says Could not check where an answer is missing, and does not call it done", async () => {
		api.network.tailscale.status.query.mockRejectedValue(new Error("no"));
		renderWith(ChecklistCard);
		const region = await card();
		expect(await region.findByText("Could not check")).toBeTruthy();
		expect(region.getByText("2 of 5 done")).toBeTruthy();
	});

	it("leaves out a step that is not there", async () => {
		api.network.tailscale.status.query.mockResolvedValue({
			installed: false,
			backend: "unknown",
			dnsName: null,
		});
		renderWith(ChecklistCard);
		const region = await card();
		expect(region.queryByText("Tailscale")).toBeNull();
		expect(region.getByText("2 of 4 done")).toBeTruthy();
	});

	it("skips a step into the fold, and takes it back", async () => {
		const user = userEvent.setup();
		renderWith(ChecklistCard);
		const region = await card();
		await user.click(region.getByRole("button", { name: "Skip: Tailscale" }));
		expect(await region.findByText("Skipped (1)")).toBeTruthy();
		expect(api.settings.checklist.set.mutate).toHaveBeenCalledWith({
			skip: "tailscale",
		});
		expect(rows()).not.toContain("Tailscale");
		await user.click(
			region.getByRole("button", { name: "Do not skip: Tailscale" }),
		);
		await waitFor(() => expect(rows()).toContain("Tailscale"));
		expect(region.queryByText("Skipped (1)")).toBeNull();
	});

	it("asks before it hides the list, says how it comes back, and is gone then", async () => {
		const user = userEvent.setup();
		const { router } = renderWith(ChecklistCard);
		const region = await card();
		await user.click(region.getByRole("button", { name: "Hide" }));
		const dialog = within(await screen.findByRole("dialog"));
		expect(
			dialog.getByText(/Run setup again, under Advanced, brings it back/),
		).toBeTruthy();
		expect(api.settings.checklist.set.mutate).not.toHaveBeenCalled();
		await user.click(dialog.getByRole("button", { name: "Hide" }));
		await waitFor(() =>
			expect(router.state.location.pathname).not.toBe("/settings/nowhere"),
		);
		expect(api.settings.checklist.set.mutate).toHaveBeenCalledWith({
			hide: true,
		});
		await waitFor(() =>
			expect(
				screen.queryByRole("region", { name: "Finish setting up" }),
			).toBeNull(),
		);
	});

	it("offers neither Skip nor Hide where Settings can only be viewed", async () => {
		serveChecklist(api, { settingsLevel: "view" });
		renderWith(ChecklistCard);
		const region = await card();
		expect(region.queryByRole("button", { name: "Hide" })).toBeNull();
		expect(region.queryByRole("button", { name: /^Skip/ })).toBeNull();
	});

	it("says when nothing recommended is left", async () => {
		serveChecklist(api, { done: true });
		renderWith(ChecklistCard);
		const region = await card();
		expect(region.getByText("5 of 5 done")).toBeTruthy();
		expect(region.getByText("All recommended steps are done.")).toBeTruthy();
	});

	it("does not call a skipped step done, when nothing else waits", async () => {
		const user = userEvent.setup();
		renderWith(ChecklistCard);
		const region = await card();
		for (const button of region.getAllByRole("button", { name: /^Skip: / })) {
			await user.click(button);
		}
		expect(await region.findByText("Skipped (3)")).toBeTruthy();
		expect(
			region.getByText("Nothing waits: 3 steps are skipped."),
		).toBeTruthy();
		expect(region.queryByText("All recommended steps are done.")).toBeNull();
	});

	it("does not call all done while a step could not be checked", async () => {
		serveChecklist(api, { done: true });
		api.network.tailscale.status.query.mockRejectedValue(new Error("no"));
		renderWith(ChecklistCard);
		const region = await card();
		expect(await region.findByText("Could not check")).toBeTruthy();
		expect(region.queryByText("All recommended steps are done.")).toBeNull();
	});

	it("asks the server nothing more once it is hidden", async () => {
		serveChecklist(api, { hidden: true });
		renderWith(ChecklistCard);
		await waitFor(() =>
			expect(api.settings.checklist.get.query).toHaveBeenCalled(),
		);
		expect(
			screen.queryByRole("region", { name: "Finish setting up" }),
		).toBeNull();
		expect(api.network.tailscale.status.query).not.toHaveBeenCalled();
		expect(api.totp.status.query).not.toHaveBeenCalled();
	});

	it("offers to try again where the list itself could not be read", async () => {
		const user = userEvent.setup();
		api.settings.checklist.get.query.mockRejectedValueOnce(new Error("no"));
		renderWith(ChecklistCard);
		expect(
			await screen.findByText("Could not load the setup list"),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect((await card()).getByText("2 of 5 done")).toBeTruthy();
		expect(screen.queryByText("Could not load the setup list")).toBeNull();
	});

	it("asks Cloudflare's part from what the server has stored", async () => {
		renderWith(ChecklistCard);
		await card();
		await waitFor(() =>
			expect(api.cloudflare.status.query).toHaveBeenCalledWith({
				stored: true,
			}),
		);
	});

	it("is axe clean", async () => {
		const { container } = renderWith(ChecklistCard);
		await card();
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("the short card at the top of the phone's list", () => {
	it("asks only what its number counts: nothing of the optional steps", async () => {
		renderWith(ChecklistSummary);
		await screen.findByRole("link", { name: /Finish setting up/ });
		expect(api.cloudflare.status.query).not.toHaveBeenCalled();
		expect(api.storage.mounts.list.query).not.toHaveBeenCalled();
		expect(api.backups.items.summary.query).not.toHaveBeenCalled();
	});

	it("says how far it is and what comes next, and opens the list", async () => {
		renderWith(ChecklistSummary);
		const link = await screen.findByRole("link", { name: /Finish setting up/ });
		await waitFor(() =>
			expect(link.textContent).toContain("2 of 5 done · 3 to go"),
		);
		expect(link.textContent).toContain(
			"Next: Automatic security updates, Tailscale and 1 more",
		);
		expect(link.getAttribute("href")).toBe("/settings/setup");
	});

	it.each([
		["all is done", { done: true }],
		["the list is hidden", { hidden: true }],
	])("is not drawn when %s", async (_what, over) => {
		serveChecklist(api, over);
		renderWith(ChecklistSummary);
		await waitFor(() =>
			expect(api.settings.checklist.get.query).toHaveBeenCalled(),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByRole("link", { name: /Finish/ })).toBeNull();
	});
});
