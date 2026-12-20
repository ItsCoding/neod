import type {
	ChangelogGroupView,
	ChangelogReport,
	JobView,
	OverviewRow,
} from "@neo/shared";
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
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { MaintenancePage } from "../MaintenancePage";
import { ChangelogScheduleDialog } from "./ChangelogScheduleDialog";
import { selectReport } from "./queries";

type Handlers = { onData: (value: unknown) => void };

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	machines: { power: { mutate: vi.fn() } },
	docker: { images: { list: { query: vi.fn() }, update: { mutate: vi.fn() } } },
	jobs: { watch: { subscribe: vi.fn() }, logTail: { subscribe: vi.fn() } },
	maintenance: {
		overview: { query: vi.fn() },
		status: { query: vi.fn() },
		badge: { query: vi.fn() },
		runs: { query: vi.fn() },
		checkAll: { mutate: vi.fn() },
		vm: { collect: { mutate: vi.fn() }, upgrade: { mutate: vi.fn() } },
		changelogs: {
			status: { query: vi.fn() },
			list: { query: vi.fn() },
			groups: { query: vi.fn() },
			estimate: { query: vi.fn() },
			run: { mutate: vi.fn() },
			schedule: { get: { query: vi.fn() }, set: { mutate: vi.fn() } },
		},
	},
	updates: {
		apt: {
			status: { query: vi.fn() },
			upgrade: { mutate: vi.fn() },
			runs: { query: vi.fn() },
			run: { query: vi.fn() },
			rebootImpact: { query: vi.fn() },
			reboot: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const NOW = Date.now();
const VM_ID = "11111111-1111-4111-8111-111111111111";

const report = (over: Partial<ChangelogReport> = {}): ChangelogReport => ({
	id: "r1",
	targetKind: "vm",
	targetRef: VM_ID,
	title: "dev: 2 Debian packages",
	updateHash: "a".repeat(64),
	status: "ok",
	risk: "high",
	summary: "The kernel needs a reboot.",
	breaking: ["The reboot stops running VMs."],
	actions: ["Install in the window.", "Reboot."],
	sources: [
		{ url: "https://example.org/notes", note: "release notes" },
		{ url: "http://plain.example.org/x", note: "plain http" },
	],
	read: { items: 3, bytes: 4096, notes: ["GitHub rate limit; skipped"] },
	model: "claude-sonnet-5-5",
	inputTokens: 1000,
	outputTokens: 500,
	webSearches: 1,
	webFetches: 0,
	costMicros: 70_000,
	createdAt: NOW - 86_400_000,
	jobId: "j0",
	...over,
});
const NEW = report({
	id: "r2",
	title: "neo-host: 12 Debian packages",
	targetKind: "host",
	targetRef: "host",
	risk: "low",
	summary: "Nothing restarts.",
	breaking: [],
	sources: [],
	read: { items: 6, bytes: 100, notes: [] },
	webSearches: 0,
	costMicros: 9_000,
	createdAt: NOW - 3_600_000,
});

const status = (over: Record<string, unknown> = {}) => ({
	keyAvailable: true,
	model: "claude-sonnet-5-5",
	schedule: { enabled: true, weekday: "sun", time: "06:00" },
	nextRunAt: Date.now() + 3 * 86_400_000,
	running: null,
	monthMicros: 0,
	...over,
});
const group = (over: Partial<ChangelogGroupView> = {}): ChangelogGroupView => ({
	kind: "vm",
	ref: VM_ID,
	name: "dev",
	title: "dev: 2 Debian packages",
	updateHash: "a".repeat(64),
	current: null,
	...over,
});
const job = (over: Partial<JobView> = {}): JobView => ({
	id: "j1",
	kind: "changelog.run",
	state: "running",
	progress: null,
	message: "",
	steps: [],
	target: "waiting updates",
	createdAt: NOW,
	updatedAt: NOW,
	result: null,
	...over,
});

const VM_ROW: OverviewRow = {
	kind: "vm",
	ref: VM_ID,
	name: "dev",
	summary: "2 updates",
	state: "updates",
	exposure: "internal",
	updates: [
		{
			name: "libssl3t64",
			from: "1.0",
			to: "1.1",
			origin: "Debian:13/stable",
			security: true,
			sizeBytes: null,
			restarts: null,
		},
	],
	reason: null,
	action: null,
	collectedAt: NOW - 120_000,
	dataAt: NOW - 120_000,
	listsAgeMs: 3_600_000,
	rebootRequired: false,
	upgrade: null,
};

function wrap(ui: ReactNode = <MaintenancePage tab="changelogs" />) {
	const root = createRootRoute();
	const page = () => ui;
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({ getParentRoute: () => root, path: "/", component: page }),
			createRoute({
				getParentRoute: () => root,
				path: "/maintenance",
				component: page,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/maintenance"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

function reset(group: object) {
	for (const value of Object.values(group)) {
		if (typeof (value as { mockReset?: unknown }).mockReset === "function")
			(value as { mockReset: () => void }).mockReset();
		else if (typeof value === "object" && value) reset(value);
	}
}

const watchers = new Map<string, Handlers>();
const tails = new Map<string, Handlers>();
const emitJob = (view: JobView) =>
	act(() => watchers.get(view.id)?.onData(view));
const emitLog = (id: string, lines: string[], final = false) =>
	act(() => tails.get(id)?.onData({ lines, nextLine: lines.length, final }));

beforeEach(() => {
	mockViewport(true);
	selectReport(null);
	reset(api);
	watchers.clear();
	tails.clear();
	api.jobs.watch.subscribe.mockImplementation(
		(input: { id: string }, handlers: Handlers) => {
			watchers.set(input.id, handlers);
			return { unsubscribe: () => {} };
		},
	);
	api.jobs.logTail.subscribe.mockImplementation(
		(input: { id: string }, handlers: Handlers) => {
			tails.set(input.id, handlers);
			return { unsubscribe: () => {} };
		},
	);
	api.features.list.query.mockResolvedValue([
		"home",
		"settings",
		"updates",
		"docker",
		"machines",
	]);
	api.host.info.query.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian",
		timeZone: "Europe/Berlin",
	});
	api.maintenance.overview.query.mockResolvedValue([VM_ROW]);
	api.maintenance.status.query.mockResolvedValue({
		checking: false,
		checkedAt: NOW - 120_000,
	});
	api.maintenance.runs.query.mockResolvedValue([]);
	api.updates.apt.status.query.mockResolvedValue({
		available: true,
		running: null,
		lastCheck: null,
		lastCheckError: null,
		reboot: { required: false, packages: [] },
		securityUpdates: {
			enabled: false,
			byNeo: false,
			installed: false,
			lastRun: null,
		},
	});
	api.updates.apt.runs.query.mockResolvedValue([]);
	api.docker.images.list.query.mockResolvedValue([]);
	api.maintenance.changelogs.status.query.mockResolvedValue(status());
	api.maintenance.changelogs.list.query.mockResolvedValue([NEW, report()]);
	api.maintenance.changelogs.groups.query.mockResolvedValue([]);
	api.maintenance.changelogs.schedule.get.query.mockResolvedValue({
		enabled: true,
		weekday: "sun",
		time: "06:00",
	});
});

describe("Changelogs tab", () => {
	it("lists the reports newest first with risk, title, date and cost, and opens the first one", async () => {
		wrap();
		const list = await screen.findByTestId("mx-reports");
		const rows = within(list).getAllByRole("button");
		expect(rows).toHaveLength(2);
		expect(
			within(rows[0] as HTMLElement).getByText("neo-host: 12 Debian packages"),
		).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("Low")).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("$0.01")).toBeTruthy();
		expect(within(rows[1] as HTMLElement).getByText("High")).toBeTruthy();
		expect(within(rows[1] as HTMLElement).getByText("$0.07")).toBeTruthy();
		// the first is open
		const open = await screen.findByTestId("mx-report");
		expect(within(open).getByText("Nothing restarts.")).toBeTruthy();
		expect(screen.getByTestId("mx-schedule-line").textContent).toBe(
			"Weekly on Sunday 06:00 · next run in 3 days",
		);
	});

	it("shows summary, breaking changes, steps, sources and the footer of the picked report; only https is a link", async () => {
		const user = userEvent.setup();
		wrap();
		await user.click(await screen.findByTestId("mx-report-r1"));
		const open = within(await screen.findByTestId("mx-report"));
		expect(open.getByText("The kernel needs a reboot.")).toBeTruthy();
		expect(open.getByText("The reboot stops running VMs.")).toBeTruthy();
		expect(open.getByText("Install in the window.")).toBeTruthy();
		const link = open.getByRole("link", { name: "example.org/notes" });
		expect(link.getAttribute("href")).toBe("https://example.org/notes");
		expect(link.getAttribute("rel")).toBe("noopener noreferrer");
		expect(link.getAttribute("target")).toBe("_blank");
		// a plain http address is text, not a link
		expect(open.queryByRole("link", { name: /plain.example.org/ })).toBeNull();
		expect(open.getByText(/plain.example.org\/x/)).toBeTruthy();
		expect(open.getByTestId("mx-report-footer").textContent).toBe(
			"Read 3 changelogs + 1 web search · Sonnet 5.5 · $0.07",
		);
		expect(open.getByTestId("mx-report-notes").textContent).toBe(
			"Not covered: GitHub rate limit; skipped.",
		);
	});

	it("a report without a verdict says why and a digest-only one says no model call", async () => {
		const user = userEvent.setup();
		api.maintenance.changelogs.list.query.mockResolvedValue([
			report({
				id: "i1",
				status: "incomplete",
				risk: "unknown",
				summary: "The model declined to read this changelog",
				breaking: [],
				actions: [],
				sources: [],
				read: { items: 1, bytes: 1, notes: [] },
			}),
			report({
				id: "n1",
				status: "no-versions",
				risk: "unknown",
				title: "nginx:1 (digest only)",
				summary: "Only the digest changed; no versions to compare",
				model: null,
				costMicros: 0,
				breaking: [],
				actions: [],
				sources: [],
				read: { items: 0, bytes: 0, notes: [] },
				webSearches: 0,
			}),
		]);
		wrap();
		const first = within(await screen.findByTestId("mx-report"));
		expect(
			first.getByText("The model declined to read this changelog"),
		).toBeTruthy();
		expect(
			first.getByText(/Incomplete: the model did not finish a report/),
		).toBeTruthy();
		await user.click(screen.getByTestId("mx-report-n1"));
		const second = within(await screen.findByTestId("mx-report"));
		expect(
			second.getByText("Only the digest changed; no versions to compare"),
		).toBeTruthy();
		expect(second.getByTestId("mx-report-footer").textContent).toBe(
			"Read 0 changelogs · no model call · $0",
		);
	});

	it("says so when there are no reports yet", async () => {
		api.maintenance.changelogs.list.query.mockResolvedValue([]);
		wrap();
		expect(await screen.findByText("No reports yet")).toBeTruthy();
	});

	it("without the Assistant's key it says so and offers no run", async () => {
		api.maintenance.changelogs.status.query.mockResolvedValue(
			status({ keyAvailable: false }),
		);
		wrap();
		expect(
			await screen.findByText("Set up the Assistant's API key"),
		).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("while a run goes: its log is shown and Run now is off", async () => {
		api.maintenance.changelogs.status.query.mockResolvedValue(
			status({ running: { jobId: "j9" } }),
		);
		wrap();
		expect(await screen.findByTestId("mx-running")).toBeTruthy();
		await emitLog("j9", ["== neo-host: 12 Debian packages =="]);
		expect(
			await screen.findByText("== neo-host: 12 Debian packages =="),
		).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("Run now shows the estimate first, then the live log, then the new report", async () => {
		const user = userEvent.setup();
		api.maintenance.changelogs.estimate.query.mockResolvedValue({
			groups: 6,
			withoutModel: 1,
			textBytes: 90_000,
			micros: 395_000,
			model: "claude-sonnet-5-5",
			searches: 15,
		});
		api.maintenance.changelogs.run.mutate.mockResolvedValue(job());
		wrap();
		await user.click(await screen.findByRole("button", { name: "Run now" }));
		expect((await screen.findByTestId("mx-estimate")).textContent).toBe(
			"about $0.40 with Sonnet 5.5 · 6 update groups",
		);
		expect(api.maintenance.changelogs.estimate.query).toHaveBeenCalledWith({
			groups: "pending",
		});
		expect(api.maintenance.changelogs.run.mutate).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Run" }));
		await waitFor(() =>
			expect(api.maintenance.changelogs.run.mutate).toHaveBeenCalledWith({
				groups: "pending",
			}),
		);
		await emitLog("j1", [
			"== neo-host: 12 Debian packages ==",
			"Read 6 texts, 2 KB",
		]);
		expect(await screen.findByText("Read 6 texts, 2 KB")).toBeTruthy();
		api.maintenance.changelogs.list.query.mockResolvedValue([
			report({ id: "r9", title: "brand new" }),
			NEW,
		]);
		await emitJob(job({ state: "succeeded", result: { reports: ["r9"] } }));
		await user.click(
			await screen.findByRole("button", { name: "Show the report" }),
		);
		expect(
			await screen.findByText("brand new", { selector: "h2" }),
		).toBeTruthy();
	});

	it("an estimate of nothing offers no run; a failed estimate says so", async () => {
		const user = userEvent.setup();
		api.maintenance.changelogs.estimate.query.mockResolvedValue({
			groups: 0,
			withoutModel: 0,
			textBytes: 0,
			micros: 0,
			model: "claude-sonnet-5-5",
			searches: 0,
		});
		wrap();
		await user.click(await screen.findByRole("button", { name: "Run now" }));
		expect(
			await screen.findByText(
				"Every group of waiting updates has a report already.",
			),
		).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Run" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		api.maintenance.changelogs.estimate.query.mockRejectedValue(
			new Error("no ssh"),
		);
		await user.click(screen.getByRole("button", { name: "Run now" }));
		expect(await screen.findByText("Could not work out the cost")).toBeTruthy();
	});

	it("a run that needs the 12 h login asks for it and goes on", async () => {
		const user = userEvent.setup();
		api.maintenance.changelogs.estimate.query.mockResolvedValue({
			groups: 1,
			withoutModel: 0,
			textBytes: 10,
			micros: 40_000,
			model: "claude-sonnet-5-5",
			searches: 3,
		});
		api.maintenance.changelogs.run.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue(job());
		api.auth.confirm.mutate.mockResolvedValue({});
		wrap();
		await user.click(await screen.findByRole("button", { name: "Run now" }));
		await screen.findByTestId("mx-estimate");
		await user.click(screen.getByRole("button", { name: "Run" }));
		const password = await screen.findByLabelText(/password/i);
		await user.type(password, "correct horse battery");
		await user.click(
			screen.getByRole("button", { name: /confirm|sign in|continue/i }),
		);
		await waitFor(() =>
			expect(api.maintenance.changelogs.run.mutate).toHaveBeenCalledTimes(2),
		);
	});

	it("Run again asks for the cost and forces a new report for that group", async () => {
		const user = userEvent.setup();
		api.maintenance.changelogs.groups.query.mockResolvedValue([
			group({
				current: { id: "r1", risk: "high", status: "ok", createdAt: NOW },
			}),
		]);
		api.maintenance.changelogs.estimate.query.mockResolvedValue({
			groups: 1,
			withoutModel: 0,
			textBytes: 10,
			micros: 40_000,
			model: "claude-sonnet-5-5",
			searches: 3,
		});
		api.maintenance.changelogs.run.mutate.mockResolvedValue(job());
		wrap();
		await user.click(await screen.findByTestId("mx-report-r1"));
		const again = await screen.findByRole("button", { name: "Run again" });
		await waitFor(() =>
			expect((again as HTMLButtonElement).disabled).toBe(false),
		);
		await user.click(again);
		await screen.findByTestId("mx-estimate");
		expect(api.maintenance.changelogs.estimate.query).toHaveBeenCalledWith({
			groups: [{ kind: "vm", ref: VM_ID, force: true }],
		});
		await user.click(screen.getByRole("button", { name: "Run" }));
		await waitFor(() =>
			expect(api.maintenance.changelogs.run.mutate).toHaveBeenCalledWith({
				groups: [{ kind: "vm", ref: VM_ID, force: true }],
			}),
		);
	});

	it("Run again is off when nothing is waiting for the target any more", async () => {
		const user = userEvent.setup();
		wrap();
		await user.click(await screen.findByTestId("mx-report-r1"));
		const again = await screen.findByRole("button", { name: "Run again" });
		expect((again as HTMLButtonElement).disabled).toBe(true);
	});

	it("on a phone a picked report opens in a sheet", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		wrap();
		const list = await screen.findByTestId("mx-reports");
		expect(screen.queryByTestId("mx-report")).toBeNull();
		await user.click(within(list).getByTestId("mx-report-r1"));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("The kernel needs a reboot.")).toBeTruthy();
	});
});

describe("Overview: What could break?", () => {
	async function openVm() {
		const user = userEvent.setup();
		wrap(<MaintenancePage />);
		await user.click(await screen.findByTestId(`mx-row-vm:${VM_ID}`));
		return user;
	}

	it("a row whose update set has no report starts a run for that group, after the cost", async () => {
		api.maintenance.changelogs.groups.query.mockResolvedValue([group()]);
		api.maintenance.changelogs.estimate.query.mockResolvedValue({
			groups: 1,
			withoutModel: 0,
			textBytes: 10,
			micros: 40_000,
			model: "claude-sonnet-5-5",
			searches: 3,
		});
		api.maintenance.changelogs.run.mutate.mockResolvedValue(job());
		const user = await openVm();
		await user.click(
			await screen.findByRole("button", { name: "What could break?" }),
		);
		await screen.findByTestId("mx-estimate");
		expect(api.maintenance.changelogs.estimate.query).toHaveBeenCalledWith({
			groups: [{ kind: "vm", ref: VM_ID }],
		});
		await user.click(screen.getByRole("button", { name: "Run" }));
		await waitFor(() =>
			expect(api.maintenance.changelogs.run.mutate).toHaveBeenCalledWith({
				groups: [{ kind: "vm", ref: VM_ID }],
			}),
		);
	});

	it("a row that has a report shows its risk chip and the verdict line, and the button opens the report", async () => {
		api.maintenance.changelogs.groups.query.mockResolvedValue([
			group({
				current: {
					id: "r1",
					risk: "high",
					status: "ok",
					createdAt: NOW - 3_600_000,
				},
			}),
		]);
		const user = await openVm();
		const row = screen.getByTestId(`mx-row-vm:${VM_ID}`);
		expect(await within(row).findByText("Changelog: high risk")).toBeTruthy();
		const verdict = await screen.findByTestId("mx-verdict");
		expect(within(verdict).getByText("High")).toBeTruthy();
		await user.click(
			within(verdict).getByRole("button", { name: "What could break?" }),
		);
		expect(api.maintenance.changelogs.run.mutate).not.toHaveBeenCalled();
		expect(api.maintenance.changelogs.estimate.query).not.toHaveBeenCalled();
	});

	it("a low-risk verdict gets no chip in the row; no key disables the button for a group without a report", async () => {
		api.maintenance.changelogs.groups.query.mockResolvedValue([
			group({
				current: { id: "r1", risk: "low", status: "ok", createdAt: NOW },
			}),
		]);
		const first = wrap(<MaintenancePage />);
		const user = userEvent.setup();
		await user.click(await screen.findByTestId(`mx-row-vm:${VM_ID}`));
		await screen.findByTestId("mx-verdict");
		expect(
			within(screen.getByTestId(`mx-row-vm:${VM_ID}`)).queryByText(
				/Changelog:/,
			),
		).toBeNull();
		first.unmount();
		api.maintenance.changelogs.groups.query.mockResolvedValue([group()]);
		api.maintenance.changelogs.status.query.mockResolvedValue(
			status({ keyAvailable: false }),
		);
		await openVm();
		const button = await screen.findByRole("button", {
			name: "What could break?",
		});
		await waitFor(() =>
			expect((button as HTMLButtonElement).disabled).toBe(true),
		);
	});

	it("a row with nothing waiting has no verdict line", async () => {
		api.maintenance.changelogs.groups.query.mockResolvedValue([]);
		await openVm();
		await screen.findByText(/Install 1 update/);
		expect(screen.queryByTestId("mx-verdict")).toBeNull();
	});
});

describe("Maintenance > Changelogs: the schedule dialog", () => {
	it("opens from the Schedule button of the Changelogs toolbar", async () => {
		const user = userEvent.setup();
		wrap();
		await user.click(await screen.findByRole("button", { name: "Schedule" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Changelog schedule",
		});
		expect(await within(dialog).findByLabelText("Day")).toBeTruthy();
	});

	it("shows the schedule and saves a change with the 12 h login rule", async () => {
		const user = userEvent.setup();
		api.maintenance.changelogs.schedule.set.mutate.mockResolvedValue({
			enabled: true,
			weekday: "mon",
			time: "07:30",
		});
		wrap(<ChangelogScheduleDialog onClose={vi.fn()} />);
		expect(await screen.findByText("Changelog schedule")).toBeTruthy();
		const save = await screen.findByRole("button", { name: "Save" });
		expect((save as HTMLButtonElement).disabled).toBe(true);
		await user.selectOptions(screen.getByLabelText("Day"), "mon");
		const time = screen.getByLabelText("Time");
		await user.clear(time);
		await user.type(time, "07:30");
		await user.click(save);
		await waitFor(() =>
			expect(
				api.maintenance.changelogs.schedule.set.mutate,
			).toHaveBeenCalledWith({ enabled: true, weekday: "mon", time: "07:30" }),
		);
		expect(screen.getByText(/Host time zone: Europe\/Berlin/)).toBeTruthy();
	});

	it("turning it off hides the day and time; a failed load says so", async () => {
		const user = userEvent.setup();
		wrap(<ChangelogScheduleDialog onClose={vi.fn()} />);
		await screen.findByLabelText("Day");
		await user.click(screen.getByRole("button", { name: "Off" }));
		expect(screen.queryByLabelText("Day")).toBeNull();
		expect(screen.getByText(/only made when you press Run now/)).toBeTruthy();
	});

	it("says so when the schedule does not load", async () => {
		api.maintenance.changelogs.schedule.get.query.mockRejectedValue(
			new Error("down"),
		);
		wrap(<ChangelogScheduleDialog onClose={vi.fn()} />);
		expect(await screen.findByText("Could not load the schedule")).toBeTruthy();
		api.maintenance.changelogs.schedule.get.query.mockResolvedValue({
			enabled: true,
			weekday: "sun",
			time: "06:00",
		});
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByLabelText("Time")).toBeTruthy();
	});
});
