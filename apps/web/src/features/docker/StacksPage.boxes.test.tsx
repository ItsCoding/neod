import type { BoxView, Stack } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { DockerLayout } from "./DockerLayout";
import { StacksPage } from "./StacksPage";
import { stack } from "./test-fixtures";

/** The stacks list while a second box exists, and that nothing of it is there with one box. */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	action: vi.fn(),
	boxesList: vi.fn(),
	revisions: vi.fn(),
	wake: vi.fn(),
	create: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: async () => ["docker", "settings"] } },
		host: { info: { query: async () => ({ timeZone: "UTC" }) } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			wake: { mutate: mocks.wake },
		},
		stacks: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			action: { mutate: mocks.action },
			revisions: { query: mocks.revisions },
			create: { mutate: mocks.create },
			compose: { get: { query: async () => ({ text: "services: {}" }) } },
			env: { list: { query: async () => ({ vars: [] }) } },
		},
		docker: {
			containers: { list: { query: async () => [] } },
			images: { list: { query: async () => [] } },
			volumes: { list: { query: async () => [] } },
			networks: { list: { query: async () => [] } },
		},
	},
}));

const AWAY_SINCE = Date.now() - 3_600_000;
const FAR = { box: SECOND.id, notBackedUp: true } as const;

const HERE = stack({ name: "media" });
const NOTES = stack({ name: "notes", ...FAR, directPort: "8090" });
const AWAY: Stack = {
	...NOTES,
	offlineSince: AWAY_SINCE,
	state: "stopped",
	containers: { up: 0, total: 1 },
};
const CUT = stack({
	name: "reader",
	...FAR,
	lastDeploy: {
		rev: 3,
		at: Date.now(),
		trigger: "manual",
		result: "interrupted",
	},
});

const offline = (): BoxView => ({
	...SECOND,
	link: "offline",
	since: AWAY_SINCE,
});

function renderPage() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<DockerLayout>
						<StacksPage />
					</DockerLayout>
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/docker"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

const rowOf = (name: string) =>
	screen
		.getByRole("table")
		.querySelector(`tbody tr[data-stack="${name}"]`) as HTMLElement;

/** The list once the boxes are read: the filter by box is there. */
async function withBoxes() {
	renderPage();
	await screen.findByRole("group", { name: "Filter by box" });
}

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue([HERE, NOTES]);
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL, SECOND]);
	mocks.action.mockReset().mockResolvedValue({ jobId: null });
	mocks.revisions.mockReset().mockResolvedValue([]);
	mocks.wake.mockReset().mockResolvedValue({ sent: 1 });
	mocks.create.mockReset().mockResolvedValue({ name: "notes-copy" });
	mockViewport(true);
});

describe("StacksPage with a second box", () => {
	it("names the box of every stack and marks the other box's as not backed up", async () => {
		await withBoxes();
		const far = rowOf("notes");
		expect(within(far).getByText("box-2")).toBeTruthy();
		expect(within(far).getByText("Not backed up")).toBeTruthy();
		// its direct port is on that box's address, not on this server's
		expect(within(far).getByText("192.168.1.11:8090")).toBeTruthy();
		expect(within(rowOf("media")).getByText("neo-host")).toBeTruthy();
		expect(within(rowOf("media")).queryByText("Not backed up")).toBeNull();
		expect((await axe(document.body)).violations).toEqual([]);
	});

	it("filters by box", async () => {
		await withBoxes();
		const user = userEvent.setup();
		await user.click(
			within(screen.getByRole("group", { name: "Filter by box" })).getByRole(
				"button",
				{ name: /box-2/ },
			),
		);
		expect(rowOf("notes")).toBeTruthy();
		expect(rowOf("media")).toBeFalsy();
	});

	it("says on which box an action was done", async () => {
		await withBoxes();
		const user = userEvent.setup();
		await user.click(
			within(rowOf("notes")).getByRole("button", { name: /^Restart notes/ }),
		);
		expect(await screen.findByText("notes on box-2 restarted")).toBeTruthy();
	});

	it("copies a stack on its own box, and names the box when deleting", async () => {
		await withBoxes();
		const user = userEvent.setup();
		const choose = async (item: string) => {
			await user.click(
				within(rowOf("notes")).getByRole("button", {
					name: "Actions for notes",
				}),
			);
			await user.click(await screen.findByRole("menuitem", { name: item }));
		};
		await choose("Delete…");
		const remove = await screen.findByRole("dialog", {
			name: "Delete notes on box-2?",
		});
		await user.click(within(remove).getByRole("button", { name: "Cancel" }));
		await choose("Duplicate…");
		const copy = await screen.findByRole("dialog", {
			name: "Duplicate notes on box-2",
		});
		await user.click(within(copy).getByRole("button", { name: "Duplicate" }));
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith(
				expect.objectContaining({ box: SECOND.id, name: "notes-copy" }),
			),
		);
	});

	it("says why a copy was refused, and not that its name is taken", async () => {
		mocks.create.mockRejectedValue(
			Object.assign(new TRPCClientError("box-2 is offline."), {
				data: { neoCode: "CONFLICT" },
			}),
		);
		const user = userEvent.setup();
		await withBoxes();
		await user.click(
			within(rowOf("notes")).getByRole("button", { name: "Actions for notes" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Duplicate…" }),
		);
		const copy = await screen.findByRole("dialog", {
			name: "Duplicate notes on box-2",
		});
		await user.click(within(copy).getByRole("button", { name: "Duplicate" }));
		expect(await within(copy).findByText("box-2 is offline.")).toBeTruthy();
		expect(copy.textContent).not.toContain("already exists");
	});

	it("does not say all is running while a box with stacks is being updated", async () => {
		mocks.list.mockResolvedValue([HERE, AWAY]);
		mocks.boxesList.mockResolvedValue([
			LOCAL,
			{
				...SECOND,
				link: "mismatch",
				since: AWAY_SINCE,
				update: { step: "sending" } as BoxView["update"],
			},
		]);
		await withBoxes();
		await waitFor(() =>
			expect(document.body.textContent).toContain(
				"2 stacks · 0 containers · box-2 being updated",
			),
		);
		expect(document.body.textContent).not.toContain("all running");
	});

	it("shows the stacks of a box that is away the way they were, and offers nothing", async () => {
		mocks.list.mockResolvedValue([HERE, AWAY]);
		mocks.boxesList.mockResolvedValue([LOCAL, offline()]);
		await withBoxes();
		const far = rowOf("notes");
		expect(within(far).getByText("Offline")).toBeTruthy();
		expect(within(far).getByText(/^since /)).toBeTruthy();
		expect(far.hasAttribute("data-off")).toBe(true);
		expect(far.textContent).not.toContain("0/1");
		expect(
			within(far)
				.getByRole("button", { name: /^Restart notes/ })
				.getAttribute("aria-disabled") ?? "",
		).toBe("true");
		expect(
			screen.getByText(/box-2 has been offline since/).textContent,
		).toBeTruthy();
		expect(screen.getByText(/Its stack is shown the way it was/)).toBeTruthy();
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Wake box-2" }));
		expect(mocks.wake).toHaveBeenCalledWith({ id: SECOND.id });
		// the line under the title says the box, not that something is stopped
		expect(document.body.textContent).toContain(
			"2 stacks · 0 containers · box-2 offline",
		);
		expect(document.body.textContent).not.toContain("stopped");
		// it is neither stopped nor running: its box says nothing
		await user.click(
			within(screen.getByRole("group", { name: "Status filter" })).getByRole(
				"button",
				{ name: "Stopped" },
			),
		);
		expect(rowOf("notes")).toBeFalsy();
		await user.click(
			within(screen.getByRole("group", { name: "Status filter" })).getByRole(
				"button",
				{ name: "All" },
			),
		);
		await user.click(
			within(rowOf("notes")).getByRole("button", { name: /Actions for notes/ }),
		);
		const menu = await screen.findByRole("menu");
		expect(within(menu).getByText("box-2 is offline.")).toBeTruthy();
		for (const name of ["Restart", "Redeploy…", "Delete…"])
			expect(
				within(menu)
					.getByRole("menuitem", { name })
					.getAttribute("aria-disabled"),
			).toBe("true");
	});

	it("says that a deploy waits for its box", async () => {
		mocks.list.mockResolvedValue([
			{ ...AWAY, busy: { op: "deploy", jobId: null, since: AWAY_SINCE } },
		]);
		mocks.boxesList.mockResolvedValue([LOCAL, offline()]);
		await withBoxes();
		expect(within(rowOf("notes")).getByText("Waiting for box-2")).toBeTruthy();
		expect(within(rowOf("notes")).getByText("deploy was running")).toBeTruthy();
	});

	it("says where a deploy was cut off and offers to deploy again", async () => {
		mocks.list.mockResolvedValue([HERE, CUT]);
		mocks.revisions.mockResolvedValue([
			{
				rev: 3,
				note: "The deploy of reader on box-2 was cut off at «Pulling images». Deploy again or roll back.",
			},
		]);
		await withBoxes();
		expect(
			await within(rowOf("reader")).findByText("at “Pulling images”"),
		).toBeTruthy();
		expect(within(rowOf("reader")).getByText("Deploy cut off")).toBeTruthy();
		expect(document.body.textContent).toContain("1 needs attention");
		expect(
			screen.getByText(
				"The deploy of reader on box-2 was cut off at “Pulling images”",
			),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Deploy again" })).toBeTruthy();
		const user = userEvent.setup();
		await user.click(
			within(screen.getByRole("group", { name: "Status filter" })).getByRole(
				"button",
				{ name: "Attention" },
			),
		);
		expect(rowOf("reader")).toBeTruthy();
		expect(rowOf("media")).toBeFalsy();
		expect(mocks.revisions).toHaveBeenCalledTimes(1);
	});

	it("shows the same on a phone card", async () => {
		mocks.list.mockResolvedValue([AWAY]);
		mocks.boxesList.mockResolvedValue([LOCAL, offline()]);
		mockViewport(false);
		renderPage();
		const card = (await screen.findByText("Not backed up")).closest(
			"article",
		) as HTMLElement;
		await waitFor(() => expect(within(card).getByText("box-2")).toBeTruthy());
		expect(within(card).getByText("Offline")).toBeTruthy();
		expect(card.textContent).toContain("—/1 up");
		expect(card.className).toContain("is-off");
	});
});

describe("StacksPage with one box", () => {
	it("shows nothing of boxes", async () => {
		mocks.list.mockResolvedValue([HERE, stack({ name: "web" })]);
		mocks.boxesList.mockResolvedValue([LOCAL]);
		renderPage();
		await screen.findByRole("table");
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		await act(async () => {});
		expect(screen.queryByRole("group", { name: "Filter by box" })).toBeNull();
		expect(screen.queryByText("neo-host")).toBeNull();
		expect(screen.queryByText("Not backed up")).toBeNull();
		expect(document.querySelector("[data-off]")).toBeNull();
		expect(mocks.revisions).not.toHaveBeenCalled();
	});
});
