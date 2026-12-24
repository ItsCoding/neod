import type { BoxView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { composeCheck } from "../test-fixtures";
import { NewStackWizard } from "./NewStackWizard";

/** The "Where" step of a new stack once there is a second box, and what follows from the pick. */

const mocks = vi.hoisted(() => ({
	boxesList: vi.fn(),
	capacity: vi.fn(),
	validate: vi.fn(),
	create: vi.fn(),
	jobWatch: vi.fn(),
	cancel: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: {
			list: { query: async () => ["docker", "settings", "machines"] },
		},
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		machines: { capacity: { query: mocks.capacity } },
		stacks: {
			list: { query: async () => [] },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			create: { mutate: mocks.create },
			compose: { validate: { mutate: mocks.validate } },
		},
		docker: { images: { list: { query: async () => [] } } },
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: () => ({ unsubscribe: () => {} }) },
			cancel: { mutate: mocks.cancel },
		},
	},
}));

const GIB = 1024 ** 3;
const DOCKER = { version: "28.0.0", compose: "2.40.0" };
const second: BoxView = { ...SECOND, docker: DOCKER };
const capacity = (assignedMemoryMiB: number) => ({
	cpus: 8,
	memoryMiB: 32 * 1024,
	assignedMemoryMiB,
	assignedVcpus: 0,
	pool: {
		capacityBytes: 1000 * GIB,
		availableBytes: 500 * GIB,
		allocationBytes: 0,
	},
});

function renderWizard() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<NewStackWizard />
				</main>
			</ToastProvider>
		),
	});
	const stackRoute = createRoute({
		getParentRoute: () => root,
		path: "/docker/$name",
		component: () => <p>opened stack</p>,
	});
	const router = createRouter({
		routeTree: root.addChildren([stackRoute]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return queryClient;
}

type User = ReturnType<typeof userEvent.setup>;
const next = async (user: User, label = /^Continue$/) =>
	user.click(await screen.findByRole("button", { name: label }));

/** To the Where step: the boxes are read by then. */
async function toWhere(user: User) {
	renderWizard();
	await screen.findByText("Step 1 of 6");
	await next(user);
	await screen.findByRole("heading", { name: "Where should it run?" });
}

const card = (name: string) =>
	screen.getByRole("radio", { name: new RegExp(name) });
const cardText = (name: string) => card(name).closest("label")?.textContent;
const page = () => document.querySelector("main")?.textContent ?? "";

beforeEach(() => {
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL, second]);
	mocks.capacity
		.mockReset()
		.mockImplementation(async (input?: { box?: string }) =>
			capacity(input?.box ? 20 * 1024 : 4 * 1024),
		);
	mocks.validate.mockReset().mockResolvedValue(composeCheck());
	mocks.create.mockReset().mockResolvedValue({ name: "web", jobId: "job-1" });
	mocks.jobWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.cancel.mockReset();
	mockViewport(true);
});

describe("NewStackWizard with a second box", () => {
	it("asks where after the source, suggests the freer box and says what is not backed up", async () => {
		const user = userEvent.setup();
		await toWhere(user);
		await waitFor(() => expect(cardText("neo-host")).toContain("Fits."));
		expect(cardText("neo-host")).toContain("Suggested");
		expect(cardText("box-2")).not.toContain("Suggested");
		expect(cardText("box-2")).toContain("Apps on box-2 are not backed up yet.");
		expect((await axe(document.body)).violations).toEqual([]);
		await user.click(card("box-2"));
		expect(page()).toContain(
			"Their settings are kept on neo-host; the data in their volumes is not.",
		);
		expect(mocks.validate).toHaveBeenCalledWith(
			expect.objectContaining({ box: SECOND.id }),
		);
	});

	it("creates the stack on the picked box, without a web address, and follows it there", async () => {
		const user = userEvent.setup();
		await toWhere(user);
		await user.click(card("box-2"));
		await next(user);
		await user.type(await screen.findByLabelText(/Stack name/), "web");
		await next(user);
		await next(user);
		expect(page()).toContain(
			"Web addresses for apps on box-2 come in a later version.",
		);
		await next(user);
		expect(page()).toContain("Runs on");
		expect(page()).toContain("Not published");
		await next(user, /^Deploy stack$/);
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
			box: SECOND.id,
			internal: null,
			publicHostname: null,
		});
		expect(
			await screen.findByRole("heading", { name: /Deploying web on\s*box-2/ }),
		).toBeTruthy();
		expect(page()).toContain("Streaming from box-2.");
	});

	it("says when the box of a running deploy is lost, and sends a cancel", async () => {
		const user = userEvent.setup();
		const queryClient = renderWizard();
		await screen.findByText("Step 1 of 6");
		await next(user);
		await user.click(await screen.findByRole("radio", { name: /box-2/ }));
		await next(user);
		await user.type(await screen.findByLabelText(/Stack name/), "web");
		await next(user);
		await next(user);
		await next(user);
		await next(user, /^Deploy stack$/);
		await screen.findByTestId("deploy-progress");
		expect(page()).not.toContain("was lost");
		mocks.boxesList.mockResolvedValue([
			LOCAL,
			{ ...second, link: "offline", since: Date.now() },
		]);
		await queryClient.invalidateQueries();
		expect(
			await screen.findByText("The connection to box-2 was lost"),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Cancel the deploy" }));
		await waitFor(() =>
			expect(mocks.cancel).toHaveBeenCalledWith({ id: "job-1" }),
		);
	});

	it("creates on this server without naming a box", async () => {
		const user = userEvent.setup();
		await toWhere(user);
		await next(user);
		await user.type(await screen.findByLabelText(/Stack name/), "web");
		await next(user);
		await next(user);
		await next(user, /^Skip$/);
		await next(user, /^Deploy stack$/);
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("box");
	});

	it("does not offer a box that is offline", async () => {
		mocks.boxesList.mockResolvedValue([
			LOCAL,
			{ ...second, link: "offline", since: Date.now() - 1000 },
		]);
		await toWhere(userEvent.setup());
		expect(card("box-2").hasAttribute("disabled")).toBe(true);
		expect(cardText("box-2")).toMatch(/Offline since \d\d:\d\d\./);
		expect(cardText("box-2")).toContain("Wake it first, or pick neo-host.");
	});

	it("holds Continue back for a file the box does not take", async () => {
		mocks.validate.mockImplementation(async (input: { box?: string }) =>
			input.box
				? composeCheck({
						ok: false,
						issues: [
							{
								severity: "error",
								code: "refused-path",
								message: "On box-2, a stack can only use its own folder.",
								line: null,
								service: null,
							},
						],
					})
				: composeCheck(),
		);
		const user = userEvent.setup();
		await toWhere(user);
		await waitFor(() =>
			expect(cardText("box-2")).toContain(
				"Not possible here. On box-2, a stack can only use its own folder.",
			),
		);
		await user.click(card("box-2"));
		await next(user);
		expect(
			screen.getByText(/its own folder\. Pick another box first\./),
		).toBeTruthy();
		expect(screen.getByText("Step 2 of 6")).toBeTruthy();
		// this server takes it, so the pick can be changed back and the wizard goes on
		await user.click(card("neo-host"));
		await next(user);
		expect(await screen.findByText("Step 3 of 6")).toBeTruthy();
	});
});

describe("NewStackWizard with one box", () => {
	it("has no Where step", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		const user = userEvent.setup();
		renderWizard();
		await screen.findByText("Step 1 of 5");
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		await next(user);
		expect(await screen.findByLabelText(/Stack name/)).toBeTruthy();
		expect(screen.queryByText("Where should it run?")).toBeNull();
		expect(screen.queryByText("Where")).toBeNull();
		expect(mocks.capacity).not.toHaveBeenCalled();
	});
});
