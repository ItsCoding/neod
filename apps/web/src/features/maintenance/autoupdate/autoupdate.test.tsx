import type {
	AutoUpdateDefaults,
	AutoUpdateItemView,
	AutoUpdateKind,
	AutoUpdateMountsView,
	AutoUpdateRunDetail,
	AutoUpdateRunView,
	AutoUpdateSchedule,
	EffectiveSettings,
	OverviewRow,
	StackDetail,
	VmSudoInfo,
} from "@neo/shared";
import { DEFAULT_AUTO_UPDATE } from "@neo/shared";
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
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { OverviewTab as StackOverview } from "@/features/docker/stack/OverviewTab";
import { OverviewTab as MachineOverview } from "@/features/machines/detail/OverviewTab";
import { detailOf, machine } from "@/features/machines/test-fixtures";
import { MaintenancePage } from "@/features/maintenance/MaintenancePage";
import { TargetDetail } from "@/features/maintenance/TargetDetail";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { keptApp } from "@/test/kept-app";
import { mockViewport } from "@/test/media";
import { AutoUpdateLine } from "./AutoUpdateLine";
import { scheduleText } from "./labels";

// The pages that carry the line have much else on them; these parts are not what is tested here.
vi.mock("@/features/docker/stack/ContainersTable", () => ({
	ContainersTable: () => null,
}));
vi.mock("@/features/docker/stack/ResourceCharts", () => ({
	ResourceCharts: () => null,
}));
vi.mock("@/features/docker/stack/DeployTimeline", () => ({
	DeployTimeline: () => null,
}));
vi.mock("@/features/docker/stack/RollbackDialog", () => ({
	RollbackDialog: () => null,
}));
vi.mock("@/features/docker/useLogStream", () => ({
	useLogStream: () => ({ lines: [] }),
}));
vi.mock("@/features/activity/ActivityBreakdown", () => ({
	ActivityBreakdown: () => null,
}));
vi.mock("@/features/machines/detail/VitalsCharts", () => ({
	VitalsCharts: () => null,
}));
vi.mock("@/features/machines/detail/TerminalAccessCard", () => ({
	TerminalAccessCard: () => null,
}));

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	// the VM page's colour card reads the boxes
	boxes: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	host: { info: { query: vi.fn() } },
	jobs: { watch: { subscribe: vi.fn() }, logTail: { subscribe: vi.fn() } },
	maintenance: {
		overview: { query: vi.fn() },
		status: { query: vi.fn() },
		runs: { query: vi.fn() },
		checkAll: { mutate: vi.fn() },
		changelogs: {
			status: { query: vi.fn() },
			list: { query: vi.fn() },
			groups: { query: vi.fn() },
		},
	},
	stacks: { revisions: { query: vi.fn() } },
	updates: {
		apt: {
			status: { query: vi.fn() },
			runs: { query: vi.fn() },
			run: { query: vi.fn() },
		},
	},
	autoUpdate: {
		items: { query: vi.fn() },
		runs: { query: vi.fn() },
		run: { query: vi.fn() },
		mounts: { query: vi.fn() },
		vmSudo: { query: vi.fn() },
		checkVmSudo: { mutate: vi.fn() },
		setDefaults: { mutate: vi.fn() },
		setItem: { mutate: vi.fn() },
		releaseHold: { mutate: vi.fn() },
		markSeen: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const NOW = Date.now();
const DAY = 86_400_000;

const ids = {
	jellyfin: "11111111-1111-4111-8111-111111111111",
	homepage: "22222222-2222-4222-8222-222222222222",
	dev: "33333333-3333-4333-8333-333333333333",
	host: "44444444-4444-4444-8444-444444444444",
	watchtower: "55555555-5555-4555-8555-555555555555",
	build: "66666666-6666-4666-8666-666666666666",
};

const effective = (
	over: Partial<EffectiveSettings> = {},
): EffectiveSettings => ({
	mode: "notify",
	schedule: { everyDays: 7, at: "04:00" },
	windowMinutes: 120,
	allowRestart: false,
	allowReboot: false,
	backup: { enabled: true, mounts: null },
	hostScope: null,
	inherited: {
		mode: true,
		schedule: true,
		windowMinutes: true,
		allowRestart: true,
		allowReboot: true,
		backupEnabled: true,
		backupMounts: true,
		hostScope: true,
	},
	clamp: null,
	...over,
});

const item = (
	kind: AutoUpdateKind,
	id: string,
	name: string,
	over: Partial<AutoUpdateItemView> = {},
): AutoUpdateItemView => ({
	id,
	kind,
	ref: id,
	name,
	git: false,
	overrides: {},
	effective: effective(),
	hold: null,
	waiting: null,
	nextDue: null,
	last: null,
	sudoCheck: null,
	autoBlocked: null,
	...over,
});

const JELLYFIN = item("stack", ids.jellyfin, "jellyfin", {
	overrides: { mode: "auto" },
	effective: effective({
		mode: "auto",
		backup: { enabled: true, mounts: "stack-backup-selection" },
		inherited: {
			mode: false,
			schedule: true,
			windowMinutes: true,
			allowRestart: true,
			allowReboot: true,
			backupEnabled: true,
			backupMounts: true,
			hostScope: true,
		},
	}),
	nextDue: NOW + 3 * DAY,
	last: {
		runId: "r-jellyfin",
		at: NOW - 2 * DAY,
		outcome: "updated",
		summary: "Updated jellyfin/jellyfin",
	},
});
const HOMEPAGE = item("stack", ids.homepage, "homepage", {
	git: true,
	overrides: { mode: "auto" },
	effective: effective({
		mode: "notify",
		clamp: "A git stack is updated by its branch; auto-update only notifies",
	}),
});
const DEV = item("vm", ids.dev, "dev-debian", {
	autoBlocked:
		"Set up passwordless sudo for these commands and press Check first",
	effective: effective({ backup: { enabled: true, mounts: null } }),
});
const HOST = item("host", ids.host, "host", {
	effective: effective({ hostScope: "security" }),
	hold: { reason: "The update failed and was rolled back", at: NOW - DAY },
});
const WATCHTOWER = item("container", ids.watchtower, "watchtower", {
	effective: effective({
		clamp: "Not in a neod stack: notify only",
		backup: { enabled: false, mounts: null },
	}),
});
const BUILD = item("image-project", ids.build, "mybuild", {
	effective: effective({ backup: { enabled: false, mounts: null } }),
});
const ITEMS = [JELLYFIN, HOMEPAGE, DEV, HOST, WATCHTOWER, BUILD];

const HOST_ROW: OverviewRow = {
	kind: "host",
	ref: "host",
	name: "neo-host",
	summary: "Up to date",
	state: "ok",
	exposure: "lan",
	updates: null,
	reason: null,
	action: null,
};
const STACK = {
	id: ids.jellyfin,
	name: "jellyfin",
	source: "inline",
	state: "running",
	containers: { up: 0, total: 0 },
	containerList: [],
	cpuPercent: null,
	memoryBytes: null,
	approval: null,
	pendingApproval: false,
	images: [],
} as unknown as StackDetail;
const MACHINE_ID = "77777777-7777-4777-8777-777777777777";
const MACHINE = detailOf(machine({ name: "dev-debian", id: MACHINE_ID }));

const view = (
	items: AutoUpdateItemView[] = ITEMS,
	defaults: AutoUpdateDefaults = DEFAULT_AUTO_UPDATE,
) => ({ defaults, items });

/** The router of the tests: `/maintenance/$tab` and `/maintenance/auto-update/$item`, like `pages.tsx`. */
function Page() {
	const params = useParams({ strict: false }) as {
		tab?: string;
		item?: string;
	};
	return (
		<MaintenancePage
			tab={params.tab ?? (params.item ? "auto-update" : undefined)}
			item={params.item}
		/>
	);
}

function wrap(
	path = "/maintenance/auto-update",
	wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/maintenance",
				component: Page,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/maintenance/$tab",
				component: Page,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/maintenance/auto-update/$item",
				component: Page,
			}),
		]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const result = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
		{ wrapper },
	);
	return { ...result, router };
}

function reset(group: object) {
	for (const value of Object.values(group)) {
		if (typeof (value as { mockReset?: unknown }).mockReset === "function")
			(value as { mockReset: () => void }).mockReset();
		else if (typeof value === "object" && value) reset(value);
	}
}

beforeEach(() => {
	mockViewport(true);
	reset(api);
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
		timeZone: "UTC",
	});
	api.maintenance.status.query.mockResolvedValue({
		checking: false,
		checkedAt: NOW - 120_000,
	});
	api.maintenance.overview.query.mockResolvedValue([]);
	api.maintenance.runs.query.mockResolvedValue([]);
	api.maintenance.changelogs.groups.query.mockResolvedValue([]);
	api.autoUpdate.items.query.mockResolvedValue(view());
	api.autoUpdate.runs.query.mockResolvedValue([]);
	api.autoUpdate.mounts.query.mockResolvedValue({
		backup: { ok: true },
		mounts: [],
	});
	api.autoUpdate.setDefaults.mutate.mockImplementation(
		async (input: AutoUpdateDefaults) => input,
	);
	api.autoUpdate.markSeen.mutate.mockResolvedValue({ ok: true });
	api.stacks.revisions.query.mockResolvedValue([]);
	api.boxes.list.query.mockResolvedValue([]);
	api.boxes.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.jobs.logTail.subscribe.mockReturnValue({ unsubscribe: () => {} });
});

const rowOf = async (name: string) =>
	(await screen.findByTestId(`au-row-${name}`)) as HTMLElement;

describe("Auto-update: the tab, the defaults and the items", () => {
	it("lists the tab next to the others and renders it", async () => {
		wrap();
		const tabs = await screen.findByRole("tablist", {
			name: "Maintenance sections",
		});
		expect(within(tabs).getByRole("tab", { name: "Auto-update" })).toBeTruthy();
		const panel = await screen.findByRole("tabpanel", { name: "Auto-update" });
		expect(await within(panel).findByText("Defaults")).toBeTruthy();
		expect(await within(panel).findByTestId("au-items")).toBeTruthy();
	});

	it("the defaults form shows the stored values", async () => {
		api.autoUpdate.items.query.mockResolvedValue(
			view(ITEMS, {
				...DEFAULT_AUTO_UPDATE,
				mode: "auto",
				schedule: { everyDays: 3, at: "02:30", weekdays: [0, 3] },
				windowMinutes: 90,
				allowRestart: true,
				hostScope: "all",
			}),
		);
		wrap();
		expect(
			((await screen.findByLabelText("Every (days)")) as HTMLInputElement)
				.value,
		).toBe("3");
		expect((screen.getByLabelText("Time") as HTMLInputElement).value).toBe(
			"02:30",
		);
		expect(
			(screen.getByLabelText("Window (minutes)") as HTMLInputElement).value,
		).toBe("90");
		expect(
			screen.getByRole("button", { name: "Sun" }).getAttribute("aria-pressed"),
		).toBe("true");
		expect(
			screen.getByRole("button", { name: "Mon" }).getAttribute("aria-pressed"),
		).toBe("false");
		expect(
			(
				screen.getByLabelText(
					"Allow updates that restart services",
				) as HTMLInputElement
			).checked,
		).toBe(true);
		expect(
			(screen.getByLabelText("Allow reboot if required") as HTMLInputElement)
				.checked,
		).toBe(false);
		expect(
			within(screen.getByRole("group", { name: "Default mode" }))
				.getByRole("button", { name: "auto" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(
			within(screen.getByRole("group", { name: "Host updates" }))
				.getByRole("button", { name: "All updates" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("a window of 20 minutes is refused with a message and nothing is saved", async () => {
		const user = userEvent.setup();
		wrap();
		const window = await screen.findByLabelText("Window (minutes)");
		await user.clear(window);
		await user.type(window, "20");
		expect(await screen.findByText("Use 30 to 360 minutes")).toBeTruthy();
		const save = screen.getByRole("button", { name: "Save" });
		expect((save as HTMLButtonElement).disabled).toBe(true);
		await user.click(save);
		expect(api.autoUpdate.setDefaults.mutate).not.toHaveBeenCalled();
	});

	it("the defaults keep their phone app mounted while changed and not saved", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		wrap(undefined, Kept);
		const window = await screen.findByLabelText("Window (minutes)");
		expect(held()).toBe(false);
		await user.clear(window);
		// not a number yet: typed all the same
		expect(held()).toBe(true);
		await user.type(window, "60");
		expect(held()).toBe(true);
		await user.clear(window);
		await user.type(window, String(DEFAULT_AUTO_UPDATE.windowMinutes));
		expect(held()).toBe(false);
	});

	it("a valid save sends the whole object", async () => {
		const user = userEvent.setup();
		wrap();
		const window = await screen.findByLabelText("Window (minutes)");
		await user.clear(window);
		await user.type(window, "60");
		await user.click(screen.getByRole("button", { name: "Mon" }));
		await user.click(
			screen.getByLabelText("Allow updates that restart services"),
		);
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.autoUpdate.setDefaults.mutate).toHaveBeenCalledTimes(1),
		);
		expect(api.autoUpdate.setDefaults.mutate).toHaveBeenCalledWith({
			...DEFAULT_AUTO_UPDATE,
			schedule: { everyDays: 7, at: "04:00", weekdays: [1] },
			windowMinutes: 60,
			allowRestart: true,
		});
	});

	it("an old login asks for the password and saves once", async () => {
		const user = userEvent.setup();
		api.autoUpdate.setDefaults.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockImplementation(async (input: AutoUpdateDefaults) => input);
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "x" });
		wrap();
		const window = await screen.findByLabelText("Window (minutes)");
		await user.clear(window);
		await user.type(window, "60");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.autoUpdate.setDefaults.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
	});

	it("the table lists the five kinds, and the kind filter keeps one", async () => {
		const user = userEvent.setup();
		wrap();
		for (const name of [
			"jellyfin",
			"homepage",
			"dev-debian",
			"host",
			"watchtower",
			"mybuild",
		])
			expect(await rowOf(name)).toBeTruthy();
		const filter = screen.getByRole("group", { name: "Kind" });
		await user.click(within(filter).getByRole("button", { name: /^Machines/ }));
		expect(await rowOf("dev-debian")).toBeTruthy();
		expect(screen.queryByTestId("au-row-jellyfin")).toBeNull();
		expect(screen.queryByTestId("au-row-host")).toBeNull();
		await user.click(within(filter).getByRole("button", { name: /^All/ }));
		expect(await rowOf("jellyfin")).toBeTruthy();
	});

	it("shows the image project filter only when that kind exists", async () => {
		api.autoUpdate.items.query.mockResolvedValue(view([JELLYFIN, DEV]));
		wrap();
		await rowOf("jellyfin");
		const filter = screen.getByRole("group", { name: "Kind" });
		expect(
			within(filter).queryByRole("button", { name: /^Image projects/ }),
		).toBeNull();
	});

	it("shows the mode, the next run and the last outcome of an item", async () => {
		wrap();
		const row = within(await rowOf("jellyfin"));
		expect(row.getByText("auto")).toBeTruthy();
		expect(row.getByText("Updated")).toBeTruthy();
		expect(row.getByText("2 days ago")).toBeTruthy();
		expect(row.getByTestId("au-next").textContent).not.toBe("");
		expect(
			within(await rowOf("dev-debian")).getByTestId("au-next").textContent,
		).toBe("–");
	});

	it("a held item shows the badge, and an item that is not held does not", async () => {
		wrap();
		expect(within(await rowOf("host")).getByText("Held")).toBeTruthy();
		expect(within(await rowOf("jellyfin")).queryByText("Held")).toBeNull();
	});

	it("a git stack shows notify, and the reason is a tooltip", async () => {
		const user = userEvent.setup();
		wrap();
		const row = within(await rowOf("homepage"));
		const badge = row.getByText("notify");
		await user.hover(badge);
		expect((await screen.findByRole("tooltip")).textContent).toContain(
			"A git stack is updated by its branch",
		);
	});

	it("a row opens the drawer by navigating to the item", async () => {
		const user = userEvent.setup();
		const { router } = wrap();
		await user.click(await rowOf("jellyfin"));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(
				`/maintenance/auto-update/${ids.jellyfin}`,
			),
		);
	});

	it("says so when auto-update is not enabled", async () => {
		api.autoUpdate.items.query.mockRejectedValue(
			trpcError("Auto-update is not enabled", "UNAVAILABLE"),
		);
		wrap();
		expect(await screen.findByText("Auto-update is not enabled")).toBeTruthy();
	});
});

const drawer = async (name: string) =>
	within(await screen.findByRole("dialog", { name }));

const MOUNTS: AutoUpdateMountsView = {
	backup: { ok: true },
	mounts: [
		{
			id: "project",
			label: "Project folder",
			backupable: true,
			inSelection: false,
		},
		{ id: "volume:data", label: "data", backupable: true, inSelection: true },
		{
			id: "bind:/srv/media",
			label: "/srv/media",
			backupable: false,
			inSelection: false,
		},
	],
};

describe("Auto-update: the item drawer", () => {
	it("opens from the route and closes with Esc, back to the tab", async () => {
		const user = userEvent.setup();
		const { router } = wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		expect(d.getByText("Stack")).toBeTruthy();
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/maintenance/auto-update"),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("the close button goes back to the tab", async () => {
		const user = userEvent.setup();
		const { router } = wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		await user.click(d.getByRole("button", { name: "Close" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/maintenance/auto-update"),
		);
	});

	it("an item that does not exist says so, and the tab stays", async () => {
		wrap("/maintenance/auto-update/99999999-9999-4999-8999-999999999999");
		expect(await screen.findByText(/no longer exists/i)).toBeTruthy();
		expect(await rowOf("jellyfin")).toBeTruthy();
	});

	it("an inherited field says so, and resetting a field that is set sends null", async () => {
		const user = userEvent.setup();
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		const mode = within(d.getByTestId("au-ov-mode"));
		expect(mode.getByText("set here")).toBeTruthy();
		expect(
			within(d.getByTestId("au-ov-windowMinutes")).getByText("inherited"),
		).toBeTruthy();
		expect(
			within(d.getByTestId("au-ov-windowMinutes")).queryByRole("button", {
				name: /^Reset/,
			}),
		).toBeNull();
		await user.click(mode.getByRole("button", { name: "Reset mode" }));
		expect(mode.getByText("inherited")).toBeTruthy();
		await user.click(d.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.autoUpdate.setItem.mutate).toHaveBeenCalledTimes(1),
		);
		expect(api.autoUpdate.setItem.mutate).toHaveBeenCalledWith({
			itemId: ids.jellyfin,
			overrides: { mode: null },
		});
	});

	it("a field that is changed becomes set here and is saved with the others", async () => {
		const user = userEvent.setup();
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		const row = within(d.getByTestId("au-ov-windowMinutes"));
		const input = row.getByLabelText("Window (minutes)");
		await user.clear(input);
		await user.type(input, "45");
		expect(row.getByText("set here")).toBeTruthy();
		await user.click(d.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.autoUpdate.setItem.mutate).toHaveBeenCalledWith({
				itemId: ids.jellyfin,
				overrides: { mode: "auto", windowMinutes: 45 },
			}),
		);
	});

	it("a window of 10 minutes is refused with a message and nothing is saved", async () => {
		const user = userEvent.setup();
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		const input = d.getByLabelText("Window (minutes)");
		await user.clear(input);
		await user.type(input, "10");
		expect(d.getByText("Use 30 to 360 minutes")).toBeTruthy();
		expect(
			(d.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled,
		).toBe(true);
	});

	it("the fields that do not apply to the kind are not shown", async () => {
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		expect(d.queryByTestId("au-ov-hostScope")).toBeNull();
		expect(d.queryByTestId("au-ov-allowReboot")).toBeNull();
		expect(d.getByTestId("au-ov-backupMounts")).toBeTruthy();
		expect(d.getByTestId("au-ov-backupEnabled")).toBeTruthy();
	});

	it("a stack drawer shows the mount picker, with the stack's selection preselected and a bind mount disabled", async () => {
		api.autoUpdate.mounts.query.mockResolvedValue(MOUNTS);
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		const picker = within(await d.findByTestId("au-mounts"));
		expect(api.autoUpdate.mounts.query).toHaveBeenCalledWith({
			itemId: ids.jellyfin,
		});
		const data = (await picker.findByLabelText("data")) as HTMLInputElement;
		expect(data.checked).toBe(true);
		expect(
			(picker.getByLabelText("Project folder") as HTMLInputElement).checked,
		).toBe(false);
		const bind = picker.getByLabelText(/\/srv\/media/) as HTMLInputElement;
		expect(bind.disabled).toBe(true);
		expect(picker.getByText("Cannot be backed up")).toBeTruthy();
	});

	it("choosing mounts sets them here, and the stack's selection can be chosen again", async () => {
		const user = userEvent.setup();
		api.autoUpdate.mounts.query.mockResolvedValue(MOUNTS);
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		const row = within(d.getByTestId("au-ov-backupMounts"));
		await user.click(await row.findByLabelText("Project folder"));
		expect(row.getByText("set here")).toBeTruthy();
		await user.click(d.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.autoUpdate.setItem.mutate).toHaveBeenCalledWith({
				itemId: ids.jellyfin,
				overrides: { mode: "auto", backupMounts: ["project", "volume:data"] },
			}),
		);
	});

	it("says why a backup could not start", async () => {
		api.autoUpdate.mounts.query.mockResolvedValue({
			...MOUNTS,
			backup: { ok: false, reason: "No backup target is set up" },
		});
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		expect(await d.findByText(/No backup target is set up/)).toBeTruthy();
	});

	it("with Docker backups off the picker gives the reason and does not say the stack has no volumes (review-4 M-4)", async () => {
		api.autoUpdate.mounts.query.mockResolvedValue({
			backup: {
				ok: false,
				reason: "Docker backups are not enabled on this host",
			},
			mounts: [],
		});
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		expect(
			await d.findByText(/Docker backups are not enabled on this host/),
		).toBeTruthy();
		expect(d.queryByText(/no volumes/i)).toBeNull();
	});

	it("a stack with no volumes still says so when a backup could start (review-4 M-4)", async () => {
		api.autoUpdate.mounts.query.mockResolvedValue({
			backup: { ok: true },
			mounts: [],
		});
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		expect(await d.findByText(/no volumes or project folder/i)).toBeTruthy();
	});

	it("a VM drawer: auto is disabled with the reason before the check, and enabled after a passing one", async () => {
		const user = userEvent.setup();
		const passed = {
			...DEV,
			autoBlocked: null,
			sudoCheck: {
				at: NOW,
				ok: true,
				hash: "h",
				detail: "All commands are allowed",
			},
		};
		api.autoUpdate.vmSudo.query.mockResolvedValue({
			user: "neo",
			snippet: "neod ALL=(root) NOPASSWD: /usr/bin/apt-get update\n",
			check: null,
		} satisfies VmSudoInfo);
		api.autoUpdate.checkVmSudo.mutate.mockImplementation(async () => {
			api.autoUpdate.items.query.mockResolvedValue(
				view([JELLYFIN, passed, HOST]),
			);
			return { ok: true, detail: "All commands are allowed", missing: [] };
		});
		wrap(`/maintenance/auto-update/${ids.dev}`);
		const d = await drawer("dev-debian");
		const mode = within(d.getByTestId("au-ov-mode"));
		const auto = mode.getByRole("button", {
			name: "auto",
		}) as HTMLButtonElement;
		expect(auto.disabled).toBe(true);
		expect(
			mode.getByText(/Set up passwordless sudo for these commands/),
		).toBeTruthy();
		const card = within(await d.findByTestId("au-vmsudo"));
		expect(
			card.getByText(
				"This gives neod root for upgrades in this machine. Put it in /etc/sudoers.d/neo-auto-update.",
			),
		).toBeTruthy();
		expect(card.getByText(/NOPASSWD: \/usr\/bin\/apt-get update/)).toBeTruthy();
		await user.click(card.getByRole("button", { name: "Check" }));
		await waitFor(() =>
			expect(api.autoUpdate.checkVmSudo.mutate).toHaveBeenCalledWith({
				itemId: ids.dev,
			}),
		);
		expect(await card.findByText(/All commands are allowed/)).toBeTruthy();
		await waitFor(() =>
			expect(
				(
					within(d.getByTestId("au-ov-mode")).getByRole("button", {
						name: "auto",
					}) as HTMLButtonElement
				).disabled,
			).toBe(false),
		);
	});

	it("a refused check names the command lines sudo did not allow", async () => {
		const user = userEvent.setup();
		api.autoUpdate.vmSudo.query.mockResolvedValue({
			user: "neo",
			snippet: "x\n",
			check: null,
		});
		api.autoUpdate.checkVmSudo.mutate.mockResolvedValue({
			ok: false,
			detail: "sudo refused 1 command",
			missing: ["/usr/bin/apt-get update"],
		});
		wrap(`/maintenance/auto-update/${ids.dev}`);
		const d = await drawer("dev-debian");
		const card = within(await d.findByTestId("au-vmsudo"));
		await user.click(card.getByRole("button", { name: "Check" }));
		expect(await card.findByText(/sudo refused 1 command/)).toBeTruthy();
		expect(card.getByText("/usr/bin/apt-get update")).toBeTruthy();
	});

	it("a check that passes for an account with wider sudo rights warns, and does not refuse", async () => {
		const user = userEvent.setup();
		api.autoUpdate.vmSudo.query.mockResolvedValue({
			user: "neo",
			snippet: "x\n",
			check: null,
		});
		api.autoUpdate.checkVmSudo.mutate.mockResolvedValue({
			ok: true,
			detail: "sudo accepts all 4 command lines without a password",
			missing: [],
			broad: true,
		});
		wrap(`/maintenance/auto-update/${ids.dev}`);
		const d = await drawer("dev-debian");
		const card = within(await d.findByTestId("au-vmsudo"));
		expect(card.queryByTestId("au-vmsudo-broad")).toBeNull();
		await user.click(card.getByRole("button", { name: "Check" }));
		const warning = await card.findByTestId("au-vmsudo-broad");
		expect(warning.textContent).toMatch(/any command/i);
		expect(warning.textContent).toMatch(/only needs/i);
		// the check itself is still reported as passed
		expect(card.getByText(/accepts all 4 command lines/)).toBeTruthy();
	});

	it("a stored check of such an account shows the same warning when the drawer is opened again", async () => {
		api.autoUpdate.vmSudo.query.mockResolvedValue({
			user: "neo",
			snippet: "x\n",
			check: { at: NOW, ok: true, detail: "all four", broad: true },
		});
		wrap(`/maintenance/auto-update/${ids.dev}`);
		const d = await drawer("dev-debian");
		const card = within(await d.findByTestId("au-vmsudo"));
		expect(await card.findByTestId("au-vmsudo-broad")).toBeTruthy();
	});

	it("a VM without an ssh account for neod shows what the server says (no not-available card any more)", async () => {
		api.autoUpdate.vmSudo.query.mockRejectedValue(
			trpcError(
				"dev-debian has no ssh account for neod yet; set up terminal access for it first",
				"UNAVAILABLE",
				"SERVICE_UNAVAILABLE",
			),
		);
		wrap(`/maintenance/auto-update/${ids.dev}`);
		const d = await drawer("dev-debian");
		const card = within(await d.findByTestId("au-vmsudo"));
		expect(await card.findByText(/no ssh account for neod yet/)).toBeTruthy();
		expect(card.queryByText(/not available yet/i)).toBeNull();
	});

	it("any other failure of the sudo card shows its text too", async () => {
		api.autoUpdate.vmSudo.query.mockRejectedValue(
			trpcError("The database is locked", "INTERNAL", "INTERNAL_SERVER_ERROR"),
		);
		wrap(`/maintenance/auto-update/${ids.dev}`);
		const d = await drawer("dev-debian");
		const card = within(await d.findByTestId("au-vmsudo"));
		expect(await card.findByText(/The database is locked/)).toBeTruthy();
		expect(card.queryByText(/not available yet/i)).toBeNull();
	});

	it("the VM card asks the server for the sudo info as soon as the drawer opens", async () => {
		api.autoUpdate.vmSudo.query.mockResolvedValue({
			user: "neo",
			snippet: "x\n",
			check: null,
		});
		wrap(`/maintenance/auto-update/${ids.dev}`);
		const d = await drawer("dev-debian");
		await d.findByTestId("au-vmsudo");
		await waitFor(() =>
			expect(api.autoUpdate.vmSudo.query).toHaveBeenCalledWith({
				itemId: ids.dev,
			}),
		);
	});

	it("Release hold shows the reason, calls releaseHold and the badge goes", async () => {
		const user = userEvent.setup();
		api.autoUpdate.releaseHold.mutate.mockImplementation(async () => {
			api.autoUpdate.items.query.mockResolvedValue(
				view([JELLYFIN, { ...HOST, hold: null }]),
			);
			return { ok: true };
		});
		wrap(`/maintenance/auto-update/${ids.host}`);
		const d = await drawer("host");
		expect(d.getByText("The update failed and was rolled back")).toBeTruthy();
		await user.click(d.getByRole("button", { name: "Release hold" }));
		await waitFor(() =>
			expect(api.autoUpdate.releaseHold.mutate).toHaveBeenCalledWith({
				itemId: ids.host,
			}),
		);
		await waitFor(() =>
			expect(
				within(screen.getByTestId("au-row-host")).queryByText("Held"),
			).toBeNull(),
		);
		expect(d.queryByRole("button", { name: "Release hold" })).toBeNull();
	});

	it("the host drawer shows the downgrade note and the kernel note, and no mount picker", async () => {
		wrap(`/maintenance/auto-update/${ids.host}`);
		const d = await drawer("host");
		expect(
			d.getByText(
				"A failed host update is not undone automatically; a downgrade is manual.",
			),
		).toBeTruthy();
		expect(
			d.getByText(
				"Kernel updates stay manual, except Debian's security kernels: those are installed when auto-update updates this host by itself and may reboot, unless one is held back. Install the others on the computer with sudo apt upgrade.",
			),
		).toBeTruthy();
		expect(d.queryByTestId("au-mounts")).toBeNull();
		expect(d.getByTestId("au-ov-hostScope")).toBeTruthy();
		expect(d.getByTestId("au-ov-allowReboot")).toBeTruthy();
		expect(api.autoUpdate.mounts.query).not.toHaveBeenCalled();
	});

	it("a loose container can only be notify or off", async () => {
		wrap(`/maintenance/auto-update/${ids.watchtower}`);
		const d = await drawer("watchtower");
		const mode = within(d.getByTestId("au-ov-mode"));
		expect(mode.getByRole("button", { name: "off" })).toBeTruthy();
		expect(mode.getByRole("button", { name: "notify" })).toBeTruthy();
		expect(mode.queryByRole("button", { name: "auto" })).toBeNull();
		expect(d.queryByTestId("au-ov-schedule")).toBeNull();
	});

	it("an old login asks for the password and saves once", async () => {
		const user = userEvent.setup();
		api.autoUpdate.setItem.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue(JELLYFIN);
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "x" });
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		await user.click(d.getByRole("button", { name: "Reset mode" }));
		await user.click(d.getByRole("button", { name: "Save" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.autoUpdate.setItem.mutate).toHaveBeenCalledTimes(2),
		);
	});

	it("a refusal from the server stays in the drawer", async () => {
		const user = userEvent.setup();
		api.autoUpdate.setItem.mutate.mockRejectedValue(
			new Error(
				"Set up passwordless sudo for these commands and press Check first",
			),
		);
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		await user.click(d.getByRole("button", { name: "Reset mode" }));
		await user.click(d.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText(/Set up passwordless sudo for these commands/),
		).toBeTruthy();
		expect(screen.getByRole("dialog", { name: "jellyfin" })).toBeTruthy();
	});
});

const step = (
	name: string,
	over: Partial<AutoUpdateRunDetail["steps"][number]> = {},
): AutoUpdateRunDetail["steps"][number] => ({
	name,
	state: "done",
	startedAt: NOW - 3_600_000,
	endedAt: NOW - 3_600_000 + 12_000,
	detail: null,
	jobId: null,
	...over,
});

const runView = (over: Partial<AutoUpdateRunView> = {}): AutoUpdateRunView => ({
	id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	itemId: ids.jellyfin,
	itemName: "jellyfin",
	kind: "stack",
	jobId: null,
	startedAt: NOW - 3_600_000,
	finishedAt: NOW - 3_500_000,
	outcome: "updated",
	summary: "Updated jellyfin/jellyfin",
	level: null,
	held: [],
	safety: null,
	rebootWaiting: false,
	seen: true,
	...over,
});

const detail = (
	over: Partial<AutoUpdateRunDetail> = {},
): AutoUpdateRunDetail => ({ ...runView(), steps: [], ...over });

const ROLLED_BACK = detail({
	outcome: "rolled-back",
	level: "warn",
	summary: "jellyfin was unhealthy after the update and was rolled back",
	seen: false,
	safety: {
		kind: "restic",
		snapshotId: "1a2b3c4d5e6f7a8b",
		items: [
			{ kind: "volume", name: "config" },
			{ kind: "volume", name: "cache" },
			{ kind: "projectDir" },
		],
		notBackedUp: ["/srv/media"],
	},
	steps: [
		step("Check"),
		step("Pull"),
		step("Backup", { detail: "Snapshot 1a2b3c4d", jobId: "job-backup-1" }),
		step("Deploy"),
		step("Watch", { state: "failed", detail: "jellyfin is unhealthy" }),
		step("Rollback", { detail: "Restored from the snapshot" }),
	],
});

/** Opens the run history of the tab and returns the one run (its head button is the first). */
async function openRun(detailOf: AutoUpdateRunDetail) {
	const user = userEvent.setup();
	api.autoUpdate.runs.query.mockResolvedValue([detailOf]);
	api.autoUpdate.run.query.mockResolvedValue(detailOf);
	wrap();
	const list = await screen.findByTestId("au-runs");
	const head = await within(list).findByRole("button", {
		name: new RegExp(detailOf.itemName),
	});
	await user.click(head);
	return { user, body: within(await screen.findByTestId("au-run-body")) };
}

describe("Auto-update: the run history", () => {
	it("lists the newest runs of all items on the tab, with time, item, outcome and summary", async () => {
		api.autoUpdate.runs.query.mockResolvedValue([
			runView(),
			runView({
				id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
				itemId: ids.host,
				itemName: "host",
				kind: "host",
				outcome: "failed",
				level: "error",
				summary: "The install failed",
			}),
		]);
		wrap();
		const list = within(await screen.findByTestId("au-runs"));
		expect(await list.findByText("Updated jellyfin/jellyfin")).toBeTruthy();
		expect(list.getByText("The install failed")).toBeTruthy();
		expect(list.getByText("Updated")).toBeTruthy();
		expect(list.getByText("Failed")).toBeTruthy();
		expect(api.autoUpdate.runs.query).toHaveBeenCalledWith({ limit: 10 });
	});

	it("says so when nothing has run yet", async () => {
		wrap();
		expect(await screen.findByText("No runs yet.")).toBeTruthy();
	});

	it("a rolled-back run shows its 6 steps and the snapshot in words", async () => {
		const { body } = await openRun(ROLLED_BACK);
		for (const name of [
			"Check",
			"Pull",
			"Backup",
			"Deploy",
			"Watch",
			"Rollback",
		])
			expect(await body.findByText(name)).toBeTruthy();
		expect(body.getAllByTestId("au-step")).toHaveLength(6);
		expect(
			body.getByText(
				"restic snapshot 1a2b3c4d (2 volumes, project folder; not backed up: /srv/media)",
			),
		).toBeTruthy();
		expect(body.getByText("jellyfin is unhealthy")).toBeTruthy();
		expect(body.getAllByText("12 s")).toHaveLength(6);
	});

	it("a step that has a job opens its log", async () => {
		const { user, body } = await openRun(ROLLED_BACK);
		const backup = within(
			(await body.findAllByTestId("au-step"))[2] as HTMLElement,
		);
		await user.click(backup.getByRole("button", { name: "Log" }));
		expect(await screen.findByTestId("mx-runlog")).toBeTruthy();
		expect(api.jobs.watch.subscribe).toHaveBeenCalledWith(
			{ id: "job-backup-1" },
			expect.anything(),
		);
	});

	it("a failed host run shows the bundle path, the saved versions and that a downgrade is manual", async () => {
		const { body } = await openRun(
			detail({
				itemId: ids.host,
				itemName: "host",
				kind: "host",
				outcome: "failed",
				level: "warn",
				summary: "The install failed. A downgrade is manual.",
				safety: {
					kind: "host-bundle",
					dir: "/var/lib/neo-apt/auto-update/run-1",
					dbCopy: "/var/lib/neo/auto-update/db/run-1.db",
				},
				steps: [
					step("Bundle", {
						detail: "Saved versions: libssl3t64 3.0.15-1, openssh-server 1:9.2",
					}),
					step("Install", { state: "failed", detail: "apt failed" }),
				],
			}),
		);
		expect(
			await body.findByText("Host bundle /var/lib/neo-apt/auto-update/run-1"),
		).toBeTruthy();
		expect(body.getByText("A downgrade is manual.")).toBeTruthy();
		const versions = within(body.getByTestId("au-versions"));
		expect(versions.getByText("libssl3t64 3.0.15-1")).toBeTruthy();
		expect(versions.getByText("openssh-server 1:9.2")).toBeTruthy();
	});

	it("shows the other safety copies in words", async () => {
		const snapshot = await openRun(
			detail({
				itemId: ids.dev,
				itemName: "dev-debian",
				kind: "vm",
				safety: { kind: "vm-snapshot", name: "neo-au-1", firmware: false },
			}),
		);
		expect(await snapshot.body.findByText("Machine snapshot")).toBeTruthy();
	});

	it("held parts are listed with what and why", async () => {
		const { body } = await openRun(
			detail({
				itemId: ids.host,
				itemName: "host",
				kind: "host",
				outcome: "updated",
				summary: "Installed 3 packages",
				rebootWaiting: true,
				held: [
					{
						what: "linux-image-amd64",
						reason: "reboot",
						detail: "A new kernel waits for a reboot",
					},
					{
						what: "openssh-server",
						reason: "restart",
						detail: "Restarting sshd is not allowed",
					},
				],
				steps: [step("Install")],
			}),
		);
		const parts = within(await body.findByTestId("au-held"));
		expect(parts.getByText("linux-image-amd64")).toBeTruthy();
		expect(parts.getByText("A new kernel waits for a reboot")).toBeTruthy();
		expect(parts.getByText("openssh-server")).toBeTruthy();
		expect(parts.getByText("Restarting sshd is not allowed")).toBeTruthy();
		expect(body.getByText(/A reboot is still needed/)).toBeTruthy();
		// the plain statement about kernels, where a host run's held parts show
		expect(body.getByText(/Kernel updates stay manual/)).toBeTruthy();
	});

	it("no kernel note when no held part is a kernel (review-4 M-5)", async () => {
		const { body } = await openRun(
			detail({
				itemId: ids.host,
				itemName: "host",
				kind: "host",
				outcome: "updated",
				summary: "Installed 3 packages",
				held: [
					{
						what: "openssh-server",
						reason: "restart",
						detail: "Restarting sshd is not allowed",
					},
					{
						what: "Reboot",
						reason: "reboot",
						detail: "A reboot is needed and is not allowed",
					},
				],
				steps: [step("Install")],
			}),
		);
		await body.findByTestId("au-held");
		expect(body.queryByText(/Kernel updates stay manual/)).toBeNull();
	});

	it("the kernel note shows when a held part needs a new package, as a new kernel image does (review-4 M-5)", async () => {
		const { body } = await openRun(
			detail({
				itemId: ids.host,
				itemName: "host",
				kind: "host",
				outcome: "updated",
				summary: "Installed 3 packages",
				held: [
					{
						what: "libfoo",
						reason: "other",
						detail:
							"Held back: it needs a new package that is not on this host yet (a new kernel image, for example).",
					},
				],
				steps: [step("Install")],
			}),
		);
		await body.findByTestId("au-held");
		expect(body.getByText(/Kernel updates stay manual/)).toBeTruthy();
	});

	it("opening a run that has an attention item calls markSeen once", async () => {
		const { body } = await openRun(ROLLED_BACK);
		await body.findByText("Rollback");
		await waitFor(() =>
			expect(api.autoUpdate.markSeen.mutate).toHaveBeenCalledWith({
				runId: ROLLED_BACK.id,
			}),
		);
		expect(api.autoUpdate.markSeen.mutate).toHaveBeenCalledTimes(1);
	});

	it("a run that was seen, or that has nothing for Home, calls nothing", async () => {
		const { body } = await openRun(detail({ steps: [step("Check")] }));
		await body.findByText("Check");
		expect(api.autoUpdate.markSeen.mutate).not.toHaveBeenCalled();
	});

	it("an old login keeps the item on Home until the owner confirms it", async () => {
		// the call on opening, and the first one of the button, are refused; the one after the password goes through
		api.autoUpdate.markSeen.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ ok: true });
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "x" });
		const { user, body } = await openRun(ROLLED_BACK);
		await user.click(await body.findByRole("button", { name: "Mark as seen" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.autoUpdate.markSeen.mutate).toHaveBeenCalledTimes(3),
		);
	});

	it("the drawer lists the history of its own item", async () => {
		api.autoUpdate.runs.query.mockResolvedValue([runView()]);
		wrap(`/maintenance/auto-update/${ids.jellyfin}`);
		const d = await drawer("jellyfin");
		expect(await d.findByText("Updated jellyfin/jellyfin")).toBeTruthy();
		expect(api.autoUpdate.runs.query).toHaveBeenCalledWith({
			itemId: ids.jellyfin,
			limit: 10,
		});
	});
});

/** A component on its own, in the providers and a router (the line has a link). */
function renderNode(node: ReactNode) {
	const root = createRootRoute({ component: () => node });
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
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

describe("scheduleText", () => {
	it.each<[AutoUpdateSchedule, string]>([
		[{ everyDays: 1, at: "04:00" }, "daily 04:00"],
		[{ everyDays: 3, at: "02:30" }, "every 3 days 02:30"],
		[{ everyDays: 7, at: "04:00" }, "weekly 04:00"],
		[{ everyDays: 7, at: "04:00", weekdays: [0] }, "weekly Sun 04:00"],
		[{ everyDays: 1, at: "04:00", weekdays: [1, 4] }, "weekly Mon, Thu 04:00"],
		[{ everyDays: 2, at: "04:00", weekdays: [6] }, "every 2 days Sat 04:00"],
	])("%j is %s", (schedule, text) => {
		expect(scheduleText(schedule)).toBe(text);
	});
});

describe("Auto-update: the one-line summary on item pages", () => {
	const weekly = item("stack", ids.jellyfin, "jellyfin", {
		effective: effective({
			mode: "auto",
			schedule: { everyDays: 7, at: "04:00", weekdays: [0] },
		}),
		last: {
			runId: "r1",
			at: NOW - 2 * DAY,
			outcome: "updated",
			summary: "Updated",
		},
	});

	it("says weekly Sunday 04:00 with the last run, and links to the drawer", async () => {
		api.autoUpdate.items.query.mockResolvedValue(view([weekly]));
		renderNode(<AutoUpdateLine kind="stack" itemRef={ids.jellyfin} />);
		const line = await screen.findByTestId("au-line");
		expect(line.textContent).toBe(
			"Auto-update: weekly Sun 04:00 · last: updated 2 days ago",
		);
		expect(line.closest("a")?.getAttribute("href")).toBe(
			`/maintenance/auto-update/${ids.jellyfin}`,
		);
	});

	it("says notify only and off, with no last run to tell", async () => {
		api.autoUpdate.items.query.mockResolvedValue(
			view([
				item("stack", ids.jellyfin, "jellyfin"),
				item("stack", ids.homepage, "homepage", {
					effective: effective({ mode: "off" }),
				}),
			]),
		);
		renderNode(
			<>
				<AutoUpdateLine kind="stack" itemRef={ids.jellyfin} />
				<AutoUpdateLine kind="stack" itemRef={ids.homepage} />
			</>,
		);
		const lines = await screen.findAllByTestId("au-line");
		expect(lines.map((l) => l.textContent)).toEqual([
			"Auto-update: notify only",
			"Auto-update: off",
		]);
	});

	it("says held, and the last run after it", async () => {
		api.autoUpdate.items.query.mockResolvedValue(
			view([{ ...weekly, hold: { reason: "Rolled back", at: NOW } }]),
		);
		renderNode(<AutoUpdateLine kind="stack" itemRef={ids.jellyfin} />);
		expect((await screen.findByTestId("au-line")).textContent).toBe(
			"Auto-update: held · last: updated 2 days ago",
		);
	});

	it("shows nothing when auto-update is not available, or when the item is not known", async () => {
		api.autoUpdate.items.query.mockRejectedValue(
			trpcError("Auto-update is not enabled", "UNAVAILABLE"),
		);
		const first = renderNode(
			<AutoUpdateLine kind="stack" itemRef={ids.jellyfin} />,
		);
		await waitFor(() => expect(api.autoUpdate.items.query).toHaveBeenCalled());
		expect(screen.queryByTestId("au-line")).toBeNull();
		first.unmount();
		api.autoUpdate.items.query.mockResolvedValue(view([weekly]));
		renderNode(<AutoUpdateLine kind="vm" itemRef="nobody" />);
		await waitFor(() =>
			expect(api.autoUpdate.items.query).toHaveBeenCalledTimes(2),
		);
		expect(screen.queryByTestId("au-line")).toBeNull();
	});

	it("the stack overview renders the line", async () => {
		api.autoUpdate.items.query.mockResolvedValue(view([weekly]));
		renderNode(<StackOverview stack={STACK} />);
		expect((await screen.findByTestId("au-line")).textContent).toContain(
			"Auto-update: weekly Sun 04:00",
		);
	});

	it("the host view of Maintenance renders the line", async () => {
		api.autoUpdate.items.query.mockResolvedValue(
			view([
				item("host", ids.host, "host", {
					ref: "host",
					effective: effective({ mode: "auto", hostScope: "security" }),
				}),
			]),
		);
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
		renderNode(<TargetDetail row={HOST_ROW} />);
		expect((await screen.findByTestId("au-line")).textContent).toContain(
			"Auto-update: weekly 04:00",
		);
	});

	it("a VM page renders the line", async () => {
		api.autoUpdate.items.query.mockResolvedValue(
			view([
				item("vm", ids.dev, "dev-debian", {
					ref: MACHINE_ID,
					effective: effective({ mode: "notify" }),
				}),
			]),
		);
		renderNode(<MachineOverview m={MACHINE} />);
		expect((await screen.findByTestId("au-line")).textContent).toBe(
			"Auto-update: notify only",
		);
	});
});
