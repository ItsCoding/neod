import type { BoxView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { composeCheck, composeService, stack } from "../test-fixtures";
import { NewStackWizard } from "./NewStackWizard";

/** The "Where" step of a new stack once there is a second box, and what follows from the pick. */

const mocks = vi.hoisted(() => ({
	boxesList: vi.fn(),
	capacity: vi.fn(),
	validate: vi.fn(),
	create: vi.fn(),
	jobWatch: vi.fn(),
	cancel: vi.fn(),
	stacksList: vi.fn(),
	features: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: {
			list: { query: mocks.features },
		},
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		machines: { capacity: { query: mocks.capacity } },
		stacks: {
			list: { query: mocks.stacksList },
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

/** Deploy stack, once the button takes it: the box has answered for the file by then. */
async function deploy(user: User) {
	// found again each time: the button is drawn anew once its reason goes
	const button = () => screen.getByRole("button", { name: /^Deploy stack$/ });
	await screen.findByRole("button", { name: /^Deploy stack$/ });
	await waitFor(
		() => expect(button().getAttribute("aria-disabled")).not.toBe("true"),
		{ timeout: 3000 },
	);
	await user.click(button());
}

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
	mocks.stacksList.mockReset().mockResolvedValue([]);
	mocks.features
		.mockReset()
		.mockResolvedValue(["docker", "settings", "machines"]);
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
		await deploy(user);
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
		await deploy(user);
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
		await deploy(user);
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
		expect(cardText("box-2")).toMatch(/Offline since \d\d:\d\d( [AP]M)?\./);
		expect(cardText("box-2")).toContain("Wake it first, or pick neo-host.");
	});

	it("does not offer a box for a file it does not take", async () => {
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
		// as for a box that is offline, it cannot be picked
		expect(card("box-2").hasAttribute("disabled")).toBe(true);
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

/** To a step of a stack meant for box-2, with a name typed. */
async function forBox(user: User, to: "details" | "publishing" | "review") {
	const queryClient = renderWizard();
	await screen.findByText("Step 1 of 6");
	await next(user);
	await user.click(await screen.findByRole("radio", { name: /box-2/ }));
	await next(user);
	await user.type(await screen.findByLabelText(/Stack name/), "web");
	if (to === "details") return queryClient;
	await next(user);
	await next(user);
	await screen.findByText("Step 5 of 6");
	if (to === "publishing") return queryClient;
	await next(user);
	await screen.findByText("Step 6 of 6");
	return queryClient;
}

const deployButton = () =>
	screen.getByRole("button", { name: /^Deploy stack$/ });
const isOff = (button: HTMLElement) =>
	button.getAttribute("aria-disabled") === "true";

/** The boxes as they are read from now on. */
async function boxesAre(queryClient: QueryClient, list: BoxView[]) {
	mocks.boxesList.mockResolvedValue(list);
	await act(() =>
		queryClient.invalidateQueries({ queryKey: ["boxes", "list"] }),
	);
}
/** This network may not use Settings any more: the boxes are not read. */
async function boxesUnreadable(queryClient: QueryClient) {
	mocks.features.mockResolvedValue(["docker", "machines"]);
	await act(() => queryClient.invalidateQueries({ queryKey: ["features"] }));
}

const OFFLINE: BoxView = { ...second, link: "offline", since: 1000 };
const REMOVED = "box-2 is not one of your computers any more.";
const UNREADABLE = "The computers cannot be read from this network.";

describe("NewStackWizard when the picked box goes away", () => {
	it.each([
		["removed", REMOVED],
		["unreadable", UNREADABLE],
	])(
		"never makes the stack here in its stead: the box %s on Publishing",
		async (how, sentence) => {
			const user = userEvent.setup();
			const queryClient = await forBox(user, "publishing");
			if (how === "removed") await boxesAre(queryClient, [LOCAL]);
			else await boxesUnreadable(queryClient);
			// the steps do not shift: this is still Publishing, of six
			expect(await screen.findByText("Step 5 of 6")).toBeTruthy();
			expect(page()).toContain("Web addresses for apps on box-2");
			await next(user);
			expect(await screen.findByText("Step 6 of 6")).toBeTruthy();
			expect(page()).toContain(sentence);
			expect(page()).toContain("Runs on");
			expect(page()).toContain("box-2");
			expect(page()).not.toContain("Private network");
			expect(isOff(deployButton())).toBe(true);
			await user.click(deployButton());
			expect(mocks.create).not.toHaveBeenCalled();
		},
	);

	it("holds it back on Review, keeps what was typed, and makes it where the owner then picks", async () => {
		const user = userEvent.setup();
		const queryClient = await forBox(user, "review");
		await boxesUnreadable(queryClient);
		expect(await screen.findByText("Step 6 of 6")).toBeTruthy();
		expect(page()).toContain(`${UNREADABLE} Pick where it should run again.`);
		expect(isOff(deployButton())).toBe(true);
		// back to Where: this server alone is left to pick
		for (let i = 0; i < 4; i++) await next(user, /^Back$/);
		await screen.findByRole("heading", { name: "Where should it run?" });
		expect(screen.queryByRole("radio", { name: /box-2/ })).toBeNull();
		await next(user);
		expect(page()).toContain("Pick where it should run again.");
		expect(
			screen.getByRole("heading", { name: "Where should it run?" }),
		).toBeTruthy();
		await user.click(card("neo-host"));
		await next(user);
		expect(
			((await screen.findByLabelText(/Stack name/)) as HTMLInputElement).value,
		).toBe("web");
		await next(user);
		await next(user);
		await next(user, /^Skip$/);
		await deploy(user);
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("box");
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ name: "web" });
	});

	it("names a box that is offline on Review, and goes on when it is back, ticks and all", async () => {
		mocks.validate.mockResolvedValue(
			composeCheck({
				risks: ["privileged"],
				riskKeys: ["privileged|web|true"],
			}),
		);
		const user = userEvent.setup();
		const queryClient = await forBox(user, "review");
		await user.click(await screen.findByRole("checkbox"));
		await boxesAre(queryClient, [LOCAL, OFFLINE]);
		expect(await screen.findAllByText(/box-2 is offline\./)).not.toHaveLength(
			0,
		);
		expect(isOff(deployButton())).toBe(true);
		await boxesAre(queryClient, [LOCAL, second]);
		await waitFor(() => expect(isOff(deployButton())).toBe(false));
		expect(page()).not.toContain("box-2 is offline.");
		await deploy(user);
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
			box: SECOND.id,
			review: { acknowledge: ["privileged"] },
		});
	});

	it("offers no second check while the box is away, on Publishing", async () => {
		mocks.validate.mockImplementation(async (input: { box?: string }) => {
			if (input.box) throw new Error("The box did not answer the check.");
			return composeCheck();
		});
		const user = userEvent.setup();
		const queryClient = await forBox(user, "publishing");
		await screen.findByRole("button", { name: "Check again" });
		await boxesAre(queryClient, [LOCAL, OFFLINE]);
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Check again" })).toBeNull(),
		);
	});

	it("does not make the stack while the box could not check the file, and says why", async () => {
		mocks.validate.mockImplementation(async (input: { box?: string }) => {
			if (input.box) throw new Error("The box did not answer the check.");
			return composeCheck();
		});
		const user = userEvent.setup();
		await forBox(user, "review");
		const why = await screen.findAllByText("The box did not answer the check.");
		expect(why.some((el) => el.closest(".banner"))).toBe(true);
		expect(isOff(deployButton())).toBe(true);
		await user.click(deployButton());
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it.each(["publishing", "review"] as const)(
		"asks the box again after a check that failed, on %s",
		async (at) => {
			let answers = false;
			mocks.validate.mockImplementation(async (input: { box?: string }) => {
				if (input.box && !answers)
					throw new Error("The box did not answer the check.");
				return composeCheck();
			});
			const user = userEvent.setup();
			await forBox(user, at);
			const again = await screen.findByRole("button", { name: "Check again" });
			answers = true;
			await user.click(again);
			await waitFor(() =>
				expect(
					screen.queryByRole("button", { name: "Check again" }),
				).toBeNull(),
			);
			expect(page()).not.toContain("The box did not answer the check.");
			if (at === "publishing") await next(user);
			await deploy(user);
			await waitFor(() => expect(mocks.create).toHaveBeenCalled());
			expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
				box: SECOND.id,
			});
		},
	);

	it("frames what it says of the computer once", async () => {
		const user = userEvent.setup();
		const queryClient = await forBox(user, "review");
		await boxesAre(queryClient, [LOCAL, OFFLINE]);
		// the button's reason says it too: the note is the one in a banner
		const banner = (await screen.findAllByText(/Nothing you entered is lost/))
			.map((el) => el.closest(".banner"))
			.find(Boolean);
		expect(banner).toBeTruthy();
		expect(banner?.closest(".dkr-wizerr")).toBeNull();
	});

	it("keeps a refusal about the box out of the name field", async () => {
		mocks.create.mockRejectedValue(
			Object.assign(new TRPCClientError("box-2 is offline."), {
				data: { neoCode: "CONFLICT" },
			}),
		);
		const user = userEvent.setup();
		await forBox(user, "review");
		await deploy(user);
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		expect(await screen.findByText("box-2 is offline.")).toBeTruthy();
		expect(screen.getByText("Step 6 of 6")).toBeTruthy();
	});

	it("does not lock Source with what that box does not take", async () => {
		mocks.validate.mockImplementation(
			async (input: { box?: string; text: string }) =>
				input.box && input.text.includes("/etc:")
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
		await user.click(card("box-2"));
		// back, and a file with a folder of the host: fine for this server, not for box-2
		await next(user, /^Back$/);
		const editor = await screen.findByRole("textbox");
		await user.clear(editor);
		await user.click(editor);
		await user.paste(
			'services:\n  web:\n    image: busybox\n    volumes: ["/etc:/e"]\n',
		);
		// the check of Source comes some 450 ms later, and is this server's
		await act(() => new Promise((done) => setTimeout(done, 700)));
		await next(user);
		expect(
			await screen.findByRole("heading", { name: "Where should it run?" }),
		).toBeTruthy();
	});

	it("does not say a box fits before it has answered", async () => {
		mocks.validate.mockImplementation((input: { box?: string }) =>
			input.box ? new Promise(() => {}) : Promise.resolve(composeCheck()),
		);
		await toWhere(userEvent.setup());
		await waitFor(() => expect(cardText("neo-host")).toContain("Fits."));
		expect(cardText("box-2")).toContain("Checking…");
		expect(cardText("box-2")).not.toContain("Fits.");
		expect(cardText("box-2")).not.toContain("Suggested");
	});

	it("still names the box of a deploy when the boxes cannot be read any more", async () => {
		const user = userEvent.setup();
		const queryClient = await forBox(user, "review");
		await deploy(user);
		await screen.findByTestId("deploy-progress");
		await boxesUnreadable(queryClient);
		await act(() => new Promise((done) => setTimeout(done, 100)));
		expect(page()).toContain("Streaming from box-2.");
	});
});

/** A compose file whose port the file publishes as `ports`. */
const FILE_PORTS = (ports: string) =>
	`services:\n  web:\n    image: traefik/whoami:latest\n    ports: [${ports}]\n`;

async function withFile(
	user: User,
	text: string,
	services = [
		composeService({
			name: "web",
			ports: [{ container: 80, protocol: "tcp" }],
		}),
	],
) {
	mocks.validate.mockResolvedValue(composeCheck({ services }));
	renderWizard();
	await screen.findByText("Step 1 of 6");
	const editor = await screen.findByRole("textbox");
	await user.clear(editor);
	await user.click(editor);
	await user.paste(text);
	await next(user);
	await user.click(await screen.findByRole("radio", { name: /box-2/ }));
	await next(user);
	await user.type(await screen.findByLabelText(/Stack name/), "web");
	await next(user);
	await next(user);
	await screen.findByRole("switch", { name: "Direct port access" });
}

const directSwitch = () =>
	screen.getByRole("switch", {
		name: "Direct port access",
	}) as HTMLInputElement;
const portField = () =>
	screen.getByLabelText("Port on box-2") as HTMLInputElement;

async function make(user: User) {
	await next(user);
	await screen.findByText("Step 6 of 6");
	await deploy(user);
	await waitFor(() => expect(mocks.create).toHaveBeenCalled());
	return mocks.create.mock.calls[0]?.[0];
}

describe("NewStackWizard: the direct port of a stack for another box", () => {
	it("is on from the start with the port the file publishes, and says the address", async () => {
		const user = userEvent.setup();
		await withFile(user, FILE_PORTS('"8090:80"'));
		expect(directSwitch().checked).toBe(true);
		expect(portField().value).toBe("8090");
		expect(page()).toContain(`http://${SECOND.address}:8090`);
		const input = await make(user);
		expect(input).toMatchObject({
			direct: { service: "web", containerPort: 80, hostPort: 8090 },
		});
		expect(page()).toContain("Deploying web");
	});

	it("can be changed, and switched off", async () => {
		const user = userEvent.setup();
		await withFile(user, FILE_PORTS('"8090:80"'));
		await user.clear(portField());
		await user.type(portField(), "9100");
		await next(user);
		await screen.findByText("Step 6 of 6");
		expect(page()).toContain(`${SECOND.address}:9100`);
		await next(user, /^Back$/);
		await user.click(directSwitch());
		const input = await make(user);
		expect(input).not.toHaveProperty("direct");
	});

	it("is off for a port the file keeps to one address, until the owner turns it on", async () => {
		const user = userEvent.setup();
		await withFile(user, FILE_PORTS('"127.0.0.1:8090:80"'));
		expect(directSwitch().checked).toBe(false);
		expect(page()).toContain(
			"The file keeps port 80 to one address (127.0.0.1).",
		);
		const input = await make(user);
		expect(input).not.toHaveProperty("direct");
	});

	it("proposes the app's port, not the database's before it", async () => {
		const user = userEvent.setup();
		const file =
			'services:\n  db:\n    image: postgres\n    ports: ["5432:5432"]\n  web:\n    image: traefik/whoami\n    ports: ["8090:80"]\n';
		await withFile(user, file, [
			composeService({
				name: "db",
				ports: [{ container: 5432, protocol: "tcp" }],
			}),
			composeService({
				name: "web",
				ports: [{ container: 80, protocol: "tcp" }],
			}),
		]);
		expect(directSwitch().checked).toBe(true);
		expect(portField().value).toBe("8090");
	});

	it("leaves a database's port closed where the file has no other", async () => {
		const user = userEvent.setup();
		await withFile(
			user,
			'services:\n  db:\n    image: postgres\n    ports: ["5432:5432"]\n',
			[
				composeService({
					name: "db",
					ports: [{ container: 5432, protocol: "tcp" }],
				}),
			],
		);
		expect(directSwitch().checked).toBe(false);
		expect(page()).toContain("Port 5432 is a database's");
		const input = await make(user);
		expect(input).not.toHaveProperty("direct");
	});

	it("is on for a web page on a port that a database uses too", async () => {
		const user = userEvent.setup();
		await withFile(
			user,
			'services:\n  home:\n    image: homeassistant/home-assistant\n    ports: ["8123:8123"]\n',
			[
				composeService({
					name: "home",
					ports: [{ container: 8123, protocol: "tcp" }],
				}),
			],
		);
		expect(directSwitch().checked).toBe(true);
		expect(portField().value).toBe("8123");
		expect(page()).not.toContain("is a database's");
	});

	it.each([
		["clickhouse/clickhouse-server:24", 8123],
		["bitnami/clickhouse", 9000],
		["influxdb:1.8", 8086],
	])("leaves the port of the database %s closed (%i)", async (image, port) => {
		const user = userEvent.setup();
		await withFile(
			user,
			`services:\n  db:\n    image: ${image}\n    ports: ["${port}:${port}"]\n`,
			[
				composeService({
					name: "db",
					image,
					ports: [{ container: port, protocol: "tcp" }],
				}),
			],
		);
		expect(directSwitch().checked).toBe(false);
		expect(page()).toContain(`Port ${port} is a database's`);
	});

	it("is not sent with a port that another app of that box has", async () => {
		mocks.stacksList.mockResolvedValue([
			stack({ name: "other", box: SECOND.id, directPort: "8090" }),
		]);
		const user = userEvent.setup();
		await withFile(user, FILE_PORTS('"8090:80"'));
		expect(page()).toContain("Port 8090 is already the direct port of other.");
		await next(user);
		expect(screen.getByText("Step 5 of 6")).toBeTruthy();
	});
});
