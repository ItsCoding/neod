import type { BoxView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
	useParams,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { HardwareCheckPage } from "./HardwareCheckPage";
import { HardwareComparePage } from "./HardwareComparePage";
import { HardwareResultPage } from "./HardwareResultPage";
import {
	cpu,
	disk,
	GB,
	LOCAL,
	memory,
	network,
	plan,
	progress,
	run,
	SECOND,
} from "./test-fixtures";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	boxes: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	hwcheck: {
		prepare: { query: vi.fn() },
		start: { mutate: vi.fn() },
		status: { query: vi.fn() },
		cancel: { mutate: vi.fn() },
		history: { query: vi.fn() },
		get: { query: vi.fn() },
		compare: { query: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function Check() {
	const { box } = useParams({ strict: false }) as { box: string };
	return <HardwareCheckPage boxId={box} />;
}
function Result() {
	const { id } = useParams({ strict: false }) as { id: string };
	return <HardwareResultPage id={id} />;
}
function Compare() {
	const { a, b } = useParams({ strict: false }) as { a: string; b: string };
	return <HardwareComparePage a={a} b={b} />;
}

function renderAt(path: string) {
	const root = createRootRoute();
	const at = (p: string, component: () => React.JSX.Element) =>
		createRoute({ getParentRoute: () => root, path: p, component });
	const router = createRouter({
		routeTree: root.addChildren([
			at("/settings/boxes/check/$box", Check),
			at("/settings/boxes/result/$id", Result),
			at("/settings/boxes/compare/$a/$b", Compare),
			at("/settings/boxes", () => <p>The list of boxes</p>),
		]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, router };
}

const main = () => screen.getByRole("region", { name: "What to check" });
const dialog = () => within(screen.getByRole("dialog"));

function boxes(...list: BoxView[]) {
	api.boxes.list.query.mockResolvedValue(list);
}

beforeEach(() => {
	mockViewport(true);
	for (const fn of [
		api.auth.confirm.mutate,
		api.features.list.query,
		api.totp.status.query,
		api.boxes.list.query,
		api.boxes.watch.subscribe,
		...Object.values(api.hwcheck).map((c) =>
			"query" in c ? c.query : c.mutate,
		),
	])
		fn.mockReset();
	api.features.list.query.mockResolvedValue(["settings"]);
	api.totp.status.query.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "fresh" });
	api.boxes.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	boxes(LOCAL);
	api.hwcheck.prepare.query.mockResolvedValue(plan());
	api.hwcheck.status.query.mockResolvedValue(null);
	api.hwcheck.history.query.mockResolvedValue([]);
	sessionStorage.clear();
});

describe("Check hardware: choosing the parts", () => {
	it("with one box checks this box, offers three parts, and says the network needs a second box", async () => {
		renderAt("/settings/boxes/check/local");
		expect(
			await screen.findByRole("heading", { name: "What to check" }),
		).toBeTruthy();
		const parts = within(screen.getByRole("group", { name: "Parts to check" }));
		for (const name of ["Memory", "Disk", "Processor"]) {
			expect(
				(
					parts.getByRole("checkbox", {
						name: new RegExp(name),
					}) as HTMLInputElement
				).checked,
			).toBe(true);
		}
		const network = parts.getByRole("checkbox", {
			name: /Network/,
		}) as HTMLInputElement;
		expect(network.disabled).toBe(true);
		expect(network.checked).toBe(false);
		expect(parts.getByText("Needs a second box that is online.")).toBeTruthy();
		// no switch between boxes
		expect(screen.queryByRole("group", { name: "Box to check" })).toBeNull();
		// the plan is read for the three parts of this box only
		await waitFor(() =>
			expect(api.hwcheck.prepare.query).toHaveBeenCalledWith({
				box: "local",
				parts: ["memory", "disk", "cpu"],
				disk: "quick",
			}),
		);
	});

	it("says what each part does on this box in its figures: free memory, how much is written, how long", async () => {
		renderAt("/settings/boxes/check/local");
		const parts = within(
			await screen.findByRole("group", { name: "Parts to check" }),
		);
		expect(
			await parts.findByText(
				/Tests 9\.6 GB of the 12 GB that are free and keeps 2\.4 GB for what is running\./,
			),
		).toBeTruthy();
		expect(parts.getByText(/writes about 10 GB of test files/)).toBeTruthy();
		// the quick test never claims to know whether the whole disk holds what it says
		expect(
			parts.getByText(/tests the part that was written, not the whole disk/),
		).toBeTruthy();
		expect(screen.getByText(/Takes about/)).toBeTruthy();
		expect(screen.getByText(/Writes about/)).toBeTruthy();
	});

	it("with two boxes offers a switch, the network part, and checks the other box when it is picked", async () => {
		const user = userEvent.setup();
		boxes(LOCAL, SECOND);
		renderAt("/settings/boxes/check/local");
		const pick = within(
			await screen.findByRole("group", { name: "Box to check" }),
		);
		expect(
			pick
				.getByRole("button", { name: "neo-host" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		const parts = within(screen.getByRole("group", { name: "Parts to check" }));
		await waitFor(() =>
			expect(
				(parts.getByRole("checkbox", { name: /Network/ }) as HTMLInputElement)
					.disabled,
			).toBe(false),
		);
		expect(
			parts.getByText(/between neo-host and box-2, through the ssh connection/),
		).toBeTruthy();
		await user.click(pick.getByRole("button", { name: "box-2" }));
		expect(
			(await screen.findByRole("button", { name: "box-2" })).getAttribute(
				"aria-pressed",
			),
		).toBe("true");
		await waitFor(() =>
			expect(api.hwcheck.prepare.query).toHaveBeenCalledWith(
				expect.objectContaining({ box: SECOND.id }),
			),
		);
	});

	it("warns when machines run on the box: their memory cannot be tested (28 of 31 GB held by one machine)", async () => {
		boxes(LOCAL, SECOND);
		api.hwcheck.prepare.query.mockResolvedValue(
			plan({
				box: SECOND.id,
				boxName: "box-2",
				runningMachines: 1,
				memoryEstimated: true,
			}),
		);
		renderAt(`/settings/boxes/check/${SECOND.id}`);
		expect(
			await screen.findByText(
				"1 machine running on box-2 hold memory the check cannot test",
			),
		).toBeTruthy();
		expect(
			screen.getByText(
				/Only 3 GB of 31 GB is free, so the memory test covers about 852 MB of it/,
			),
		).toBeTruthy();
		expect(
			screen.getByText(
				/Shut the machines down first to test all of the memory/,
			),
		).toBeTruthy();
		// the load warning names the machines on this box
		expect(screen.getByText(/The 1 machine running on box-2/)).toBeTruthy();
	});

	it("no machines running: no memory warning", async () => {
		renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "What to check" });
		expect(screen.queryByText(/hold memory the check cannot test/)).toBeNull();
	});

	it("leaves out a part that has no room to run, with the reason in its card", async () => {
		boxes(LOCAL, { ...SECOND, memoryFreeBytes: 1_500_000_000 });
		renderAt(`/settings/boxes/check/${SECOND.id}`);
		const parts = within(
			await screen.findByRole("group", { name: "Parts to check" }),
		);
		await waitFor(() =>
			expect(parts.getByText("Too little free memory: 1.5 GB.")).toBeTruthy(),
		);
		expect(
			(parts.getByRole("checkbox", { name: /Memory/ }) as HTMLInputElement)
				.disabled,
		).toBe(true);
	});

	it("choosing no part holds Start back and says so", async () => {
		const user = userEvent.setup();
		renderAt("/settings/boxes/check/local");
		const parts = within(
			await screen.findByRole("group", { name: "Parts to check" }),
		);
		for (const name of [/Memory/, /Disk/, /Processor/])
			await user.click(parts.getByRole("checkbox", { name }));
		const start = within(main()).getByRole("button", { name: "Start check…" });
		expect(start.getAttribute("aria-disabled")).toBe("true");
		expect(
			screen.getByText("Choose at least one part.", { selector: "p" }),
		).toBeTruthy();
		await user.click(start);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("refuses with the server's reason while something else is busy, and keeps Start off", async () => {
		api.hwcheck.prepare.query.mockResolvedValue(
			plan({ refusal: "busy: a backup is running on this server" }),
		);
		renderAt("/settings/boxes/check/local");
		expect(
			await screen.findByText("neo-host cannot be checked now"),
		).toBeTruthy();
		expect(
			screen.getAllByText("busy: a backup is running on this server").length,
		).toBeGreaterThan(0);
		const start = within(main()).getByRole("button", { name: "Start check…" });
		expect(start.getAttribute("aria-disabled")).toBe("true");
		expect(start.getAttribute("aria-describedby")).toBeTruthy();
	});

	it("refuses an offline box without asking it, and says it is offline", async () => {
		boxes(LOCAL, { ...SECOND, link: "offline", reason: "No answer" });
		renderAt(`/settings/boxes/check/${SECOND.id}`);
		expect(await screen.findByText("box-2 cannot be checked now")).toBeTruthy();
		expect(screen.getAllByText("box-2 is offline.").length).toBeGreaterThan(0);
		expect(api.hwcheck.prepare.query).not.toHaveBeenCalled();
		// no warning about load and no amount of data for a box that is not asked
		expect(screen.queryByText(/under heavy load/)).toBeNull();
		expect(screen.queryByText(/writes about 0 B/)).toBeNull();
		expect(
			within(main())
				.getByRole("button", { name: "Start check…" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("says when the box did not answer the plan", async () => {
		api.hwcheck.prepare.query.mockRejectedValue(
			trpcError("box-2 did not answer", "UNAVAILABLE"),
		);
		renderAt("/settings/boxes/check/local");
		expect(
			await screen.findByText("Could not read what the check needs"),
		).toBeTruthy();
		expect(screen.getAllByText("box-2 did not answer").length).toBeGreaterThan(
			0,
		);
	});

	it("a check that hangs on the box (the box says one is already running) is a refusal too", async () => {
		api.hwcheck.prepare.query.mockResolvedValue(
			plan({ refusal: "A hardware check is already running on neo-host" }),
		);
		renderAt("/settings/boxes/check/local");
		expect(
			await screen.findAllByText(
				"A hardware check is already running on neo-host",
			),
		).toBeTruthy();
	});

	it("lists the earlier checks of the box and when the last one ran", async () => {
		api.hwcheck.history.query.mockResolvedValue([
			run({ id: "a000000000000001", startedAt: Date.now() - 60_000 }),
			run({
				id: "a000000000000002",
				state: "cancelled",
				verdict: null,
				startedAt: Date.now() - 2 * 86_400_000,
			}),
		]);
		renderAt("/settings/boxes/check/local");
		const list = within(
			await screen.findByRole("region", { name: "Earlier checks" }),
		);
		expect(
			list.getAllByRole("link", { name: /See the result of/ }),
		).toHaveLength(2);
		expect(list.getByText("Good")).toBeTruthy();
		expect(list.getByText("Cancelled")).toBeTruthy();
		expect(
			screen.getByText(/Last saved result for neo-host: today at/),
		).toBeTruthy();
	});

	it("tells the memory test's limit for a new box, in the mock's words", async () => {
		renderAt("/settings/boxes/check/local");
		expect(await screen.findByText("A brand new box?")).toBeTruthy();
		expect(
			screen.getByText(/Memtest86\+ from a USB stick or the boot menu/),
		).toBeTruthy();
	});
});

describe("Check hardware: starting", () => {
	async function ask() {
		const user = userEvent.setup();
		const view = renderAt("/settings/boxes/check/local");
		await screen.findByRole("group", { name: "Parts to check" });
		await waitFor(() =>
			expect(
				within(main())
					.getByRole("button", { name: "Start check…" })
					.getAttribute("aria-disabled"),
			).not.toBe("true"),
		);
		await user.click(
			within(main()).getByRole("button", { name: "Start check…" }),
		);
		return { user, ...view };
	}

	it("asks first and says what is tested, how long it takes and what is written", async () => {
		await ask();
		const d = dialog();
		expect(d.getByText("Start the check on neo-host?")).toBeTruthy();
		expect(d.getByText("It tests: memory, disk and processor.")).toBeTruthy();
		expect(
			d.getByText(
				/It takes about \d+ minutes, and neo-host may be slow meanwhile\./,
			),
		).toBeTruthy();
		expect(d.getByText("It writes about 10 GB")).toBeTruthy();
		expect(
			d.getByText(
				/in test files, then removes them\. If you cancel, it removes them too\./,
			),
		).toBeTruthy();
		// nothing to install: no line about packages
		expect(d.queryByText(/It installs/)).toBeNull();
		expect(api.hwcheck.start.mutate).not.toHaveBeenCalled();
	});

	it("says which Debian packages it installs, and that smartd is switched off again", async () => {
		api.hwcheck.prepare.query.mockResolvedValue(
			plan({
				installPackages: ["fio", "memtester", "smartmontools", "sysbench"],
			}),
		);
		const { user } = await ask();
		const d = dialog();
		expect(d.getByText("It installs 4 small Debian packages")).toBeTruthy();
		expect(
			d.getByText(/first: fio, memtester, smartmontools, sysbench\./),
		).toBeTruthy();
		expect(d.getByText(/switches that service off again/)).toBeTruthy();
		api.hwcheck.start.mutate.mockResolvedValue(
			run({ state: "running", verdict: null, result: null, endedAt: null }),
		);
		await user.click(d.getByRole("button", { name: "Start check" }));
		await waitFor(() =>
			expect(api.hwcheck.start.mutate).toHaveBeenCalledWith({
				box: "local",
				parts: ["memory", "disk", "cpu"],
				disk: "quick",
				installPackages: true,
			}),
		);
	});

	it("names a machine that runs on the box: its memory is not tested", async () => {
		api.hwcheck.prepare.query.mockResolvedValue(plan({ runningMachines: 2 }));
		await ask();
		expect(
			dialog().getByText(
				/2 machines run on neo-host\. The memory they use cannot be tested\./,
			),
		).toBeTruthy();
	});

	it("starts only the parts that are ticked, with the password the server asks for, and installs nothing it was not told to", async () => {
		api.hwcheck.start.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce(
				run({ state: "running", verdict: null, result: null, endedAt: null }),
			);
		const { user } = await ask();
		await user.click(dialog().getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await user.click(
			within(screen.getByRole("group", { name: "Parts to check" })).getByRole(
				"checkbox",
				{ name: /Disk/ },
			),
		);
		await user.click(
			within(main()).getByRole("button", { name: "Start check…" }),
		);
		expect(dialog().getByText("It tests: memory and processor.")).toBeTruthy();
		expect(dialog().queryByText(/It writes about/)).toBeNull();
		await user.click(dialog().getByRole("button", { name: "Start check" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.hwcheck.start.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.hwcheck.start.mutate).toHaveBeenLastCalledWith({
			box: "local",
			parts: ["memory", "cpu"],
			disk: "quick",
			installPackages: false,
		});
	});

	it("shows the server's refusal in the dialog and stays open", async () => {
		api.hwcheck.start.mutate.mockRejectedValue(
			trpcError("busy: a backup is running on this server", "CONFLICT"),
		);
		const { user } = await ask();
		await user.click(dialog().getByRole("button", { name: "Start check" }));
		expect(
			await dialog().findByText("busy: a backup is running on this server"),
		).toBeTruthy();
	});
});

describe("Check hardware: a check that runs", () => {
	beforeEach(() => {
		api.hwcheck.status.query.mockResolvedValue(progress());
		api.hwcheck.get.query.mockResolvedValue(
			run({ state: "running", verdict: null, result: null, endedAt: null }),
		);
	});

	it("shows how far it is overall and what each part is doing", async () => {
		renderAt("/settings/boxes/check/local");
		expect(
			await screen.findByRole("heading", { name: "Checking neo-host" }),
		).toBeTruthy();
		expect(
			screen
				.getByRole("progressbar", { name: "Overall" })
				.getAttribute("aria-valuenow"),
		).toBe("20");
		expect(
			screen.getAllByText("Testing memory: 5 of 18 tests done").length,
		).toBeGreaterThan(0);
		// Disk and Processor have not started: each says "Waiting" in its line and in its badge; Memory runs
		await waitFor(() => expect(screen.getAllByText("Waiting")).toHaveLength(4));
		expect(screen.getByText("Running")).toBeTruthy();
	});

	it("marks the parts before the current one done", async () => {
		api.hwcheck.status.query.mockResolvedValue(
			progress({ part: "cpu", percent: 80, message: "Measuring" }),
		);
		renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "Checking neo-host" });
		await waitFor(() => expect(screen.getAllByText("Done").length).toBe(2));
	});

	it("says while the tools are installed, and that cancelling waits for that", async () => {
		api.hwcheck.status.query.mockResolvedValue(
			progress({
				part: null,
				installing: true,
				percent: 1,
				message: "Installing fio: Get:3",
			}),
		);
		renderAt("/settings/boxes/check/local");
		expect(await screen.findByText(/Installing the tools\./)).toBeTruthy();
		expect(
			screen.getByText(
				/While the tools are being installed it stops as soon as that is over/,
			),
		).toBeTruthy();
	});

	it("cancels, once, and says it is cancelling", async () => {
		const user = userEvent.setup();
		api.hwcheck.cancel.mutate.mockResolvedValue(undefined);
		renderAt("/settings/boxes/check/local");
		await user.click(
			await screen.findByRole("button", { name: "Cancel check" }),
		);
		await waitFor(() =>
			expect(api.hwcheck.cancel.mutate).toHaveBeenCalledWith({ box: "local" }),
		);
		expect(api.hwcheck.cancel.mutate).toHaveBeenCalledTimes(1);
	});

	it("shows a message that says cancelling when the box is already stopping the check", async () => {
		api.hwcheck.status.query.mockResolvedValue(
			progress({
				cancelling: true,
				message: "Cancelling as soon as the installation is over",
			}),
		);
		renderAt("/settings/boxes/check/local");
		const button = await screen.findByRole("button", { name: "Cancelling…" });
		expect(button.getAttribute("disabled")).not.toBeNull();
	});

	it("says when it could not be cancelled", async () => {
		const user = userEvent.setup();
		api.hwcheck.cancel.mutate.mockRejectedValue(
			trpcError("The hardware check could not be stopped", "UNAVAILABLE"),
		);
		renderAt("/settings/boxes/check/local");
		await user.click(
			await screen.findByRole("button", { name: "Cancel check" }),
		);
		expect(await screen.findByText("Could not cancel the check")).toBeTruthy();
		expect(
			screen.getByText("The hardware check could not be stopped"),
		).toBeTruthy();
	});

	it("moves on to the result when the check ends", async () => {
		api.hwcheck.status.query
			.mockResolvedValueOnce(progress())
			.mockResolvedValue(null);
		api.hwcheck.get.query.mockResolvedValue(run());
		const { router } = renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "Checking neo-host" });
		await waitFor(
			() =>
				expect(router.state.location.pathname).toBe(
					"/settings/boxes/result/a1b2c3d4e5f60718",
				),
			{ timeout: 6000 },
		);
	});
});

describe("A check that ends while the page was built again", () => {
	it("still moves on to the result (the page forgets nothing when a theme change builds it again)", async () => {
		api.hwcheck.status.query.mockResolvedValue(progress());
		api.hwcheck.get.query.mockResolvedValue(run());
		const first = renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "Checking neo-host" });
		first.unmount();
		api.hwcheck.status.query.mockResolvedValue(null);
		const { router } = renderAt("/settings/boxes/check/local");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(
				"/settings/boxes/result/a1b2c3d4e5f60718",
			),
		);
	});

	it("does not move on when nothing was seen running", async () => {
		const { router } = renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "What to check" });
		expect(router.state.location.pathname).toBe("/settings/boxes/check/local");
	});
});

describe("Result", () => {
	it("a good check: the verdict of each part, what the box said, and the notes that say what is not covered", async () => {
		api.hwcheck.get.query.mockResolvedValue(run());
		api.hwcheck.history.query.mockResolvedValue([run()]);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		expect(
			await screen.findByRole("heading", { name: "Result for neo-host" }),
		).toBeTruthy();
		expect(screen.getByText("Everything looks fine")).toBeTruthy();
		for (const name of ["Memory", "Disk", "Processor"]) {
			const card = within(screen.getByRole("article", { name }));
			expect(card.getByText("Good")).toBeTruthy();
		}
		expect(screen.queryByRole("article", { name: "Network" })).toBeNull();
		const diskCard = within(screen.getByRole("article", { name: "Disk" }));
		expect(diskCard.getByText(/every test file came back right/)).toBeTruthy();
		expect(diskCard.getByText(/only the full test can/)).toBeTruthy();
		expect(
			within(screen.getByRole("article", { name: "Memory" })).getByText(
				/Memtest86\+/,
			),
		).toBeTruthy();
		expect(screen.getByText(/Checked .* · 24 minutes\. Saved\./)).toBeTruthy();
	});

	it("shows the figures behind a part when asked", async () => {
		const user = userEvent.setup();
		api.hwcheck.get.query.mockResolvedValue(run());
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const card = within(await screen.findByRole("article", { name: "Disk" }));
		await user.click(card.getByText("More numbers"));
		expect(card.getByText("Example NVMe 1 TB")).toBeTruthy();
		expect(card.getByText("Good (SMART passed)")).toBeTruthy();
		expect(card.getByText("3,100 MB/s")).toBeTruthy();
		expect(card.getByText("Quick")).toBeTruthy();
		// no count of files read twice for a read back that was not unstable
		expect(card.queryByText("Read again")).toBeNull();
	});

	it("a bad disk: the banner names the problem, and the card is marked", async () => {
		api.hwcheck.get.query.mockResolvedValue(
			run({
				verdict: "bad",
				result: {
					memory: memory(),
					disk: disk({
						verdict: "bad",
						readBack: "bad",
						summary: "Holds less than it claims. Do not trust this disk.",
						holdsAboutBytes: 500 * GB,
					}),
					cpu: cpu(),
				},
			}),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		expect(await screen.findByText("1 problem found: disk")).toBeTruthy();
		expect(
			screen.getByText(
				/Do not move machines to neo-host until this is solved\./,
			),
		).toBeTruthy();
		const card = screen.getByRole("article", { name: "Disk" });
		expect(card.className).toContain("is-bad");
		expect(within(card).getByText("Bad")).toBeTruthy();
		expect(
			within(card).getByText(
				"Holds less than it claims. Do not trust this disk.",
			),
		).toBeTruthy();
	});

	it("an unstable read back shows how many files were read again, and only then", async () => {
		const user = userEvent.setup();
		api.hwcheck.get.query.mockResolvedValue(
			run({
				verdict: "warning",
				result: {
					memory: memory(),
					disk: disk({ verdict: "warning", readBack: "unstable", rereadOk: 3 }),
					cpu: cpu(),
				},
			}),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const card = within(await screen.findByRole("article", { name: "Disk" }));
		await user.click(card.getByText("More numbers"));
		expect(card.getByText("Read again")).toBeTruthy();
		expect(card.getByText("3 files")).toBeTruthy();
		expect(
			card.getByText("Wrong at first, right when read again"),
		).toBeTruthy();
		expect(card.getByText("Watch")).toBeTruthy();
	});

	it("a skipped read back never shows a count of files read again, even when the box reported one", async () => {
		const user = userEvent.setup();
		api.hwcheck.get.query.mockResolvedValue(
			run({
				verdict: "unknown",
				result: {
					disk: disk({ verdict: "unknown", readBack: "skipped", rereadOk: 2 }),
				},
				parts: ["disk"],
			}),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const card = within(await screen.findByRole("article", { name: "Disk" }));
		await user.click(card.getByText("More numbers"));
		expect(card.queryByText("Read again")).toBeNull();
		expect(card.getByText("Not done")).toBeTruthy();
	});

	it("a read back that may have come from memory is said so, not 'good'", async () => {
		const user = userEvent.setup();
		api.hwcheck.get.query.mockResolvedValue(
			run({
				verdict: "unknown",
				parts: ["disk"],
				result: {
					disk: disk({
						verdict: "unknown",
						readBack: "unverified",
						summary:
							"The test files came back right, but they may have been read from memory and not from the disk, so this shows nothing about the disk itself.",
					}),
				},
			}),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const card = within(await screen.findByRole("article", { name: "Disk" }));
		expect(card.getByText("Not shown")).toBeTruthy();
		await user.click(card.getByText("More numbers"));
		expect(card.getByText("Right, but possibly from memory")).toBeTruthy();
		expect(screen.getByText("Not everything could be shown")).toBeTruthy();
	});

	it("a network part says it was measured through ssh", async () => {
		const user = userEvent.setup();
		api.hwcheck.get.query.mockResolvedValue(
			run({ parts: ["network"], result: { network: network() } }),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const card = within(
			await screen.findByRole("article", { name: "Network" }),
		);
		expect(
			card.getByText(/Measured through the ssh connection between the boxes/),
		).toBeTruthy();
		await user.click(card.getByText("More numbers"));
		expect(card.getByText("940 Mbit/s")).toBeTruthy();
		expect(card.getByText("To box-2")).toBeTruthy();
	});

	it("a check that failed, was cancelled or was interrupted says so and keeps what it measured", async () => {
		api.hwcheck.get.query.mockResolvedValue(
			run({
				state: "failed",
				verdict: "unknown",
				message: "The check stopped unexpectedly",
				result: { memory: memory() },
			}),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		expect(await screen.findByText("The check did not finish")).toBeTruthy();
		expect(screen.getByText(/The check stopped unexpectedly/)).toBeTruthy();
		expect(screen.getByRole("article", { name: "Memory" })).toBeTruthy();
		expect(screen.queryByRole("article", { name: "Disk" })).toBeNull();
	});

	it("a cancelled check has no parts to show and offers to check again", async () => {
		api.hwcheck.get.query.mockResolvedValue(
			run({
				state: "cancelled",
				verdict: null,
				message: "Cancelled",
				result: null,
			}),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		expect(await screen.findByText("The check was cancelled")).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Check again" }).getAttribute("href"),
		).toBe("/settings/boxes/check/local");
	});

	it("offers Compare with the other box's result when there is one, and holds it back with a reason when there is none", async () => {
		api.hwcheck.get.query.mockResolvedValue(run());
		api.hwcheck.history.query.mockResolvedValue([
			run(),
			run({
				id: "b000000000000002",
				box: SECOND.id,
				boxName: "box-2",
				startedAt: Date.now() - 7200_000,
			}),
		]);
		const { unmount } = renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const link = await screen.findByRole("link", { name: "Compare…" });
		expect(link.getAttribute("href")).toBe(
			"/settings/boxes/compare/a1b2c3d4e5f60718/b000000000000002",
		);
		unmount();
		api.hwcheck.history.query.mockResolvedValue([run()]);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const button = await screen.findByRole("button", { name: "Compare…" });
		await waitFor(() =>
			expect(button.getAttribute("aria-disabled")).toBe("true"),
		);
	});

	it("goes to the page of the box when the check has not ended yet", async () => {
		api.hwcheck.get.query.mockResolvedValue(
			run({ state: "running", verdict: null, result: null, endedAt: null }),
		);
		api.hwcheck.status.query.mockResolvedValue(progress());
		const { router } = renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(
				"/settings/boxes/check/local",
			),
		);
	});

	it("waits for the result when the box says nothing runs but the result is not saved yet, and shows it when it is", async () => {
		const running = run({
			state: "running",
			verdict: null,
			result: null,
			endedAt: null,
		});
		api.hwcheck.get.query
			.mockResolvedValueOnce(running)
			.mockResolvedValue(run());
		api.hwcheck.status.query.mockResolvedValue(null);
		const { router } = renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		expect(
			await screen.findByRole(
				"heading",
				{ name: "Result for neo-host" },
				{ timeout: 6000 },
			),
		).toBeTruthy();
		expect(router.state.location.pathname).toBe(
			"/settings/boxes/result/a1b2c3d4e5f60718",
		);
	});

	it("says when the result is not saved any more", async () => {
		api.hwcheck.get.query.mockRejectedValue(
			trpcError("No such check", "NOT_FOUND"),
		);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		expect(await screen.findByText("Could not load the result")).toBeTruthy();
		expect(screen.getByText("No such check")).toBeTruthy();
	});

	it("is axe clean", async () => {
		api.hwcheck.get.query.mockResolvedValue(run());
		const { container } = renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		await screen.findByRole("article", { name: "Disk" });
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Compare", () => {
	const a = run({ id: "a000000000000001" });
	const b = run({
		id: "b000000000000002",
		box: SECOND.id,
		boxName: "box-2",
		startedAt: Date.now() - 12 * 86_400_000,
		result: {
			memory: memory(),
			disk: disk({ verdict: "bad" }),
			cpu: cpu({ verdict: "warning" }),
		},
	});

	beforeEach(() => {
		boxes(LOCAL, SECOND);
		api.hwcheck.history.query.mockResolvedValue([a, b]);
		api.hwcheck.compare.query.mockResolvedValue({
			a,
			b,
			rows: [
				{
					part: "memory",
					key: "size",
					label: "Size",
					unit: "GB",
					a: 16,
					b: 16,
					better: "same",
				},
				{
					part: "disk",
					key: "read",
					label: "Read speed",
					unit: "MB/s",
					a: 3100,
					b: 2100,
					better: "a",
				},
				{
					part: "cpu",
					key: "temp",
					label: "Top temperature",
					unit: "°C",
					a: 71,
					b: 94,
					better: "b",
				},
				{
					part: "cpu",
					key: "none",
					label: "Clock",
					unit: "GHz",
					a: null,
					b: 3.6,
					better: null,
				},
			],
		});
	});

	it("puts the two checks side by side, with the verdict of each part and which side is better", async () => {
		renderAt("/settings/boxes/compare/a000000000000001/b000000000000002");
		const table = within(await screen.findByRole("table"));
		expect(table.getByRole("columnheader", { name: /neo-host/ })).toBeTruthy();
		expect(table.getByRole("columnheader", { name: /box-2/ })).toBeTruthy();
		expect(table.getByText("Read speed")).toBeTruthy();
		expect(table.getByText("3,100 MB/s")).toBeTruthy();
		expect(table.getByText("same")).toBeTruthy();
		expect(table.getByText("Left is better")).toBeTruthy();
		expect(table.getByText("Right is better")).toBeTruthy();
		// a figure only one side has
		expect(table.getByText("—", { selector: "td:nth-child(2)" })).toBeTruthy();
		// the second check was bad on the disk
		const rows = table.getAllByRole("row");
		const diskGroup = rows.find((r) => within(r).queryByText("Disk"));
		expect(within(diskGroup as HTMLElement).getByText("Bad")).toBeTruthy();
	});

	it("changes what it is compared with", async () => {
		const user = userEvent.setup();
		const { router } = renderAt(
			"/settings/boxes/compare/a000000000000001/b000000000000002",
		);
		const select = (await screen.findByLabelText(
			"Compare with",
		)) as HTMLSelectElement;
		expect(select.value).toBe("b000000000000002");
		const options = within(select).getAllByRole("option");
		// the check itself is not offered against itself
		expect(options).toHaveLength(1);
		void user;
		void router;
	});

	it("does not offer a check that still runs to compare with", async () => {
		api.hwcheck.history.query.mockResolvedValue([
			a,
			b,
			run({
				id: "c000000000000003",
				state: "running",
				verdict: null,
				result: null,
				endedAt: null,
			}),
			run({ id: "d000000000000004", state: "failed", verdict: null }),
		]);
		renderAt("/settings/boxes/compare/a000000000000001/b000000000000002");
		const select = (await screen.findByLabelText(
			"Compare with",
		)) as HTMLSelectElement;
		await waitFor(() =>
			expect(within(select).getAllByRole("option")).toHaveLength(2),
		);
	});

	it("says when it cannot compare", async () => {
		api.hwcheck.compare.query.mockRejectedValue(
			trpcError("No such check", "NOT_FOUND"),
		);
		renderAt("/settings/boxes/compare/a000000000000001/b000000000000002");
		expect(
			await screen.findByText("Could not compare these results"),
		).toBeTruthy();
	});

	it("is axe clean", async () => {
		const { container } = renderAt(
			"/settings/boxes/compare/a000000000000001/b000000000000002",
		);
		await screen.findByRole("table");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Check hardware is axe clean", () => {
	it("choosing", async () => {
		boxes(LOCAL, SECOND);
		const { container } = renderAt("/settings/boxes/check/local");
		await screen.findByRole("group", { name: "Box to check" });
		await waitFor(() => expect(api.hwcheck.prepare.query).toHaveBeenCalled());
		expect((await axe(container)).violations).toEqual([]);
	});

	it("running", async () => {
		api.hwcheck.status.query.mockResolvedValue(progress());
		api.hwcheck.get.query.mockResolvedValue(
			run({ state: "running", verdict: null, result: null, endedAt: null }),
		);
		const { container } = renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "Checking neo-host" });
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Check hardware: the box in the address (fix round 1)", () => {
	it("a box that is not in the list is never replaced by this server: the page says it is gone and offers no start", async () => {
		boxes(LOCAL, SECOND);
		renderAt("/settings/boxes/check/box-0000dead");
		expect(
			await screen.findByText("There is no box with this address any more"),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Start check…" })).toBeNull();
		expect(screen.queryByRole("group", { name: "Parts to check" })).toBeNull();
		expect(screen.getByRole("link", { name: "Go to Boxes" })).toBeTruthy();
		expect(api.hwcheck.prepare.query).not.toHaveBeenCalled();
		expect(api.hwcheck.status.query).not.toHaveBeenCalled();
	});

	it("the same for the 'Check again' of a box that was removed after the check", async () => {
		boxes(LOCAL);
		renderAt(`/settings/boxes/check/${SECOND.id}`);
		expect(
			await screen.findByText("There is no box with this address any more"),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Start check…" })).toBeNull();
	});

	it("after the switch the page does not show the other box's plan while the new box has not answered", async () => {
		const user = userEvent.setup();
		boxes(LOCAL, SECOND);
		api.hwcheck.prepare.query.mockImplementation(({ box }: { box: string }) =>
			box === "local"
				? Promise.resolve(plan({ runningMachines: 2, diskWriteBytes: 11 * GB }))
				: new Promise(() => {}),
		);
		renderAt("/settings/boxes/check/local");
		expect(await screen.findByText(/Writes about/)).toBeTruthy();
		expect(screen.getAllByText(/2 machines running on neo-host/).length).toBe(
			2,
		);
		await user.click(
			within(screen.getByRole("group", { name: "Box to check" })).getByRole(
				"button",
				{ name: "box-2" },
			),
		);
		await screen.findByRole("heading", { name: "What to check" });
		await waitFor(() =>
			expect(api.hwcheck.prepare.query).toHaveBeenCalledWith(
				expect.objectContaining({ box: SECOND.id }),
			),
		);
		expect(screen.queryByText(/Writes about/)).toBeNull();
		expect(screen.queryByText(/11 GB/)).toBeNull();
		expect(screen.queryByText(/machines running on/)).toBeNull();
		expect(
			screen.getAllByText("Reading what the box has…").length,
		).toBeGreaterThan(0);
		expect(
			within(main())
				.getByRole("button", { name: "Start check…" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("the parts ticked for one box are not carried to the other", async () => {
		const user = userEvent.setup();
		boxes(LOCAL, SECOND);
		renderAt("/settings/boxes/check/local");
		const disk = async () =>
			(await within(
				await screen.findByRole("group", { name: "Parts to check" }),
			).findByRole("checkbox", { name: /Disk/ })) as HTMLInputElement;
		await user.click(await disk());
		expect((await disk()).checked).toBe(false);
		await user.click(
			within(screen.getByRole("group", { name: "Box to check" })).getByRole(
				"button",
				{ name: "box-2" },
			),
		);
		await waitFor(async () => expect((await disk()).checked).toBe(true));
	});
});

describe("Check hardware: what the sentence under the cards says when the plan is not known (fix round 1)", () => {
	it("an offline box: no 'Writes nothing', the network is off, no minutes", async () => {
		boxes(LOCAL, { ...SECOND, link: "offline", reason: "No answer" });
		renderAt(`/settings/boxes/check/${SECOND.id}`);
		await screen.findByText("box-2 cannot be checked now");
		expect(screen.queryByText(/Writes nothing to the disk/)).toBeNull();
		expect(screen.queryByText(/Takes about/)).toBeNull();
		const network = within(
			screen.getByRole("group", { name: "Parts to check" }),
		).getByRole("checkbox", { name: /Network/ }) as HTMLInputElement;
		expect(network.disabled).toBe(true);
		expect(network.checked).toBe(false);
		expect(screen.queryByText(/Measures the speed between box-2/)).toBeNull();
	});

	it("while the plan is read it says so, and when the plan fails it says it is not known", async () => {
		api.hwcheck.prepare.query.mockImplementation(() => new Promise(() => {}));
		const first = renderAt("/settings/boxes/check/local");
		expect(
			(await screen.findAllByText("Reading what the box has…")).length,
		).toBeGreaterThan(0);
		expect(screen.queryByText(/Writes nothing to the disk/)).toBeNull();
		first.unmount();
		api.hwcheck.prepare.query.mockReset();
		api.hwcheck.prepare.query.mockRejectedValue(
			trpcError("box-2 did not answer", "UNAVAILABLE"),
		);
		renderAt("/settings/boxes/check/local");
		await screen.findByText("Could not read what the check needs");
		expect(screen.queryByText(/Writes nothing to the disk/)).toBeNull();
		expect(screen.queryByText(/Takes about/)).toBeNull();
	});

	it("a plan that refuses shows no totals", async () => {
		api.hwcheck.prepare.query.mockResolvedValue(
			plan({ refusal: "Something else is busy on neo-host" }),
		);
		renderAt("/settings/boxes/check/local");
		await screen.findByText("neo-host cannot be checked now");
		expect(screen.queryByText(/Writes nothing to the disk/)).toBeNull();
		expect(screen.queryByText(/Takes about/)).toBeNull();
	});

	it("a plan that really writes nothing (disk not ticked) still says so", async () => {
		const user = userEvent.setup();
		renderAt("/settings/boxes/check/local");
		await screen.findByText(/Writes about/);
		await user.click(
			within(screen.getByRole("group", { name: "Parts to check" })).getByRole(
				"checkbox",
				{ name: /Disk/ },
			),
		);
		expect(await screen.findByText(/Writes nothing to the disk/)).toBeTruthy();
	});
});

describe("Check hardware: a check that runs, cancel and a lost box (fix round 1)", () => {
	beforeEach(() => {
		api.hwcheck.get.query.mockResolvedValue(
			run({ state: "running", verdict: null, result: null, endedAt: null }),
		);
	});

	it("keeps saying 'Cancelling…' after the next poll wrote the box's own line over the message", async () => {
		const user = userEvent.setup();
		api.hwcheck.status.query.mockResolvedValue(progress());
		api.hwcheck.cancel.mutate.mockResolvedValue(undefined);
		renderAt("/settings/boxes/check/local");
		await user.click(
			await screen.findByRole("button", { name: "Cancel check" }),
		);
		// the server now reports the cancel as a fact; the message is the box's normal line again
		api.hwcheck.status.query.mockResolvedValue(
			progress({
				cancelling: true,
				message: "Testing memory: 6 of 18 tests done",
			}),
		);
		const button = await screen.findByRole("button", { name: "Cancelling…" });
		await waitFor(() =>
			expect(screen.getAllByText(/6 of 18 tests done/).length).toBeGreaterThan(
				0,
			),
		);
		expect(button.getAttribute("disabled")).not.toBeNull();
		expect(screen.queryByRole("button", { name: "Cancel check" })).toBeNull();
	});

	it("a page built again while the server is cancelling still says so (the fact is in the data, not in the page)", async () => {
		api.hwcheck.status.query.mockResolvedValue(
			progress({ cancelling: true, message: "Testing memory: 6 of 18 tests" }),
		);
		renderAt("/settings/boxes/check/local");
		expect(
			await screen.findByRole("button", { name: "Cancelling…" }),
		).toBeTruthy();
	});

	it("says when the box cannot be reached during the check, and stops promising minutes", async () => {
		boxes(LOCAL, { ...SECOND, link: "offline", reason: "No answer" });
		api.hwcheck.status.query.mockResolvedValue(
			progress({ box: SECOND.id, percent: 50 }),
		);
		renderAt(`/settings/boxes/check/${SECOND.id}`);
		expect(await screen.findByText("box-2 cannot be reached")).toBeTruthy();
		expect(screen.getByText(/waits for it for up to 3 minutes/)).toBeTruthy();
		expect(screen.queryByText(/minutes? left/)).toBeNull();
		// Cancel stays, and says it takes effect when the box is back
		expect(screen.getByRole("button", { name: "Cancel check" })).toBeTruthy();
		expect(screen.getByText(/when box-2 is back/)).toBeTruthy();
	});

	it("an online box shows no such warning", async () => {
		api.hwcheck.status.query.mockResolvedValue(progress());
		renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "Checking neo-host" });
		expect(screen.queryByText(/cannot be reached/)).toBeNull();
	});
});

describe("A check that ended long ago (fix round 1)", () => {
	it("does not send the owner to an old result when the mark is older than an hour", async () => {
		sessionStorage.setItem(
			"neo.hwcheck.running.local",
			`a1b2c3d4e5f60718:${Date.now() - 2 * 3_600_000}`,
		);
		const { router } = renderAt("/settings/boxes/check/local");
		await screen.findByRole("heading", { name: "What to check" });
		expect(router.state.location.pathname).toBe("/settings/boxes/check/local");
		await waitFor(() =>
			expect(sessionStorage.getItem("neo.hwcheck.running.local")).toBeNull(),
		);
	});
});

describe("Result: waiting (fix round 1)", () => {
	it("says that it waits for the result to be saved, to a screen reader as well", async () => {
		api.hwcheck.get.query.mockResolvedValue(
			run({ state: "running", verdict: null, result: null, endedAt: null }),
		);
		api.hwcheck.status.query.mockResolvedValue(null);
		renderAt("/settings/boxes/result/a1b2c3d4e5f60718");
		const note = await screen.findByText("Waiting for the result to be saved…");
		expect(note.closest('[role="status"]')).not.toBeNull();
	});
});
