import type {
	AptCheckResult,
	AptRun,
	AptStatusView,
	ImageInfo,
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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { MaintenancePage } from "./MaintenancePage";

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
			groups: { query: vi.fn().mockResolvedValue([]) },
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

const pkg = (
	name: string,
	over: Partial<AptCheckResult["packages"][number]> = {},
) => ({
	name,
	from: "1.0",
	to: "1.1",
	origin: "Debian:13/stable",
	security: false,
	sizeBytes: 1024 * 1024,
	restarts: null,
	...over,
});
const CHECK: AptCheckResult = {
	checkedAt: NOW - 3_600_000,
	packages: [
		pkg("libssl3t64", {
			security: true,
			origin: "Debian-Security:13/stable-security",
		}),
		pkg("openssh-server", { restarts: "restarts the SSH service" }),
		pkg("base-files"),
	],
	keptBack: ["linux-image-amd64"],
	downloadBytes: 3 * 1024 * 1024,
};
const status = (over: Partial<AptStatusView> = {}): AptStatusView => ({
	available: true,
	running: null,
	lastCheck: CHECK,
	lastCheckError: null,
	reboot: { required: false, packages: [] },
	securityUpdates: {
		enabled: false,
		byNeo: false,
		installed: false,
		lastRun: null,
	},
	...over,
});
const run = (over: Partial<AptRun> = {}): AptRun => ({
	id: "r1",
	kind: "check",
	state: "succeeded",
	startedAt: NOW - 3_600_000,
	endedAt: NOW - 3_590_000,
	exitStatus: 0,
	actor: "owner",
	summary: "3 updates found (1 security)",
	...over,
});
const job = (over: Partial<JobView> = {}): JobView => ({
	id: "j1",
	kind: "maintenance.vm.upgrade",
	state: "running",
	progress: null,
	message: "",
	steps: [
		{ label: "Check sudo", state: "running" },
		{ label: "Start the upgrade", state: "pending" },
	],
	target: "dev",
	createdAt: NOW - 60_000,
	updatedAt: NOW - 30_000,
	result: null,
	...over,
});
const image = (over: Partial<ImageInfo> = {}): ImageInfo => ({
	id: "sha256:aaa",
	repo: "nginx",
	tag: "1",
	digest: "sha256:old",
	sizeBytes: 1,
	createdAt: null,
	usedBy: ["web"],
	containers: 1,
	update: {
		checkedAt: NOW - 600_000,
		available: true,
		remoteDigest: "sha256:new",
		error: null,
	},
	...over,
});

const HOST_ROW: OverviewRow = {
	kind: "host",
	ref: "host",
	name: "neo-host",
	summary: "3 updates, 1 security",
	state: "security",
	exposure: "lan",
	updates: null,
	reason: null,
	action: null,
};
const VM_ROW: OverviewRow = {
	kind: "vm",
	ref: VM_ID,
	name: "dev",
	summary: "2 updates",
	state: "updates",
	exposure: "internal",
	updates: [pkg("libssl3t64", { security: true }), pkg("base-files")],
	reason: null,
	action: null,
	collectedAt: NOW - 120_000,
	dataAt: NOW - 120_000,
	listsAgeMs: 3 * 3_600_000,
	rebootRequired: false,
	upgrade: null,
};
const IMAGE_ROW: OverviewRow = {
	kind: "image",
	ref: "nginx:1",
	name: "nginx:1",
	summary: "newer version at the registry",
	state: "updates",
	exposure: "public",
	updates: {
		ref: "nginx:1",
		localDigest: "sha256:aaaaaaaaaaaaaaaaaaaa",
		remoteDigest: "sha256:bbbbbbbbbbbbbbbbbbbb",
		checkedAt: NOW - 600_000,
		error: null,
		usedBy: ["web"],
		containers: 2,
	},
	reason: null,
	action: null,
};
const NEO_ROW: OverviewRow = {
	kind: "neo",
	ref: "neo",
	name: "neo",
	summary: "Up to date (1.4.0)",
	state: "ok",
	exposure: null,
	updates: null,
	reason: null,
	action: null,
};

function wrap() {
	const root = createRootRoute();
	const page = () => <MaintenancePage />;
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

/** The open `jobs.watch` / `jobs.logTail` subscriptions by job id, so a test can push what the server would. */
const watchers = new Map<string, Handlers>();
const tails = new Map<string, Handlers>();
const emitJob = (view: JobView) =>
	act(() => watchers.get(view.id)?.onData(view));
const emitLog = (id: string, lines: string[], final = false) =>
	act(() => tails.get(id)?.onData({ lines, nextLine: lines.length, final }));

beforeEach(() => {
	mockViewport(true);
	reset(api);
	api.maintenance.changelogs.groups.query.mockResolvedValue([]);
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
		timeZone: "UTC",
	});
	api.maintenance.overview.query.mockResolvedValue([
		HOST_ROW,
		VM_ROW,
		IMAGE_ROW,
		NEO_ROW,
	]);
	api.maintenance.status.query.mockResolvedValue({
		checking: false,
		checkedAt: NOW - 120_000,
	});
	api.maintenance.runs.query.mockResolvedValue([]);
	api.updates.apt.status.query.mockResolvedValue(status());
	api.updates.apt.runs.query.mockResolvedValue([run()]);
	api.updates.apt.rebootImpact.query.mockResolvedValue({
		machines: ["web-vm"],
		containers: 4,
	});
	api.docker.images.list.query.mockResolvedValue([image()]);
});

/** Opens the row of a target and returns what is inside that row. */
async function openRow(id: string) {
	const user = userEvent.setup();
	const button = await screen.findByTestId(`mx-row-${id}`);
	await user.click(button);
	return { user, row: within(button.closest(".mx-row") as HTMLElement) };
}

describe("Maintenance: overview", () => {
	it("shows a skeleton first, then one row per target with the kind and the exposure chip", async () => {
		wrap();
		expect(await screen.findByText("Maintenance")).toBeTruthy();
		const host = await screen.findByTestId("mx-row-host:host");
		expect(within(host).getByText("neo-host")).toBeTruthy();
		expect(within(host).getByText("3 updates, 1 security")).toBeTruthy();
		expect(within(host).getByText("LAN")).toBeTruthy();
		const vm = screen.getByTestId(`mx-row-vm:${VM_ID}`);
		expect(within(vm).getByText("Machine")).toBeTruthy();
		// an internal target gets no chip
		expect(within(vm).queryByText("LAN")).toBeNull();
		expect(
			within(screen.getByTestId("mx-row-image:nginx:1")).getByText("Public"),
		).toBeTruthy();
		expect(screen.getByTestId("mx-row-neo:neo")).toBeTruthy();
		expect(await screen.findByText(/Checked 2 min ago/)).toBeTruthy();
	});

	it("says so when nothing can be maintained, and when the overview does not load", async () => {
		api.maintenance.overview.query.mockResolvedValue([]);
		const first = wrap();
		expect(await screen.findByText("Nothing to maintain yet")).toBeTruthy();
		first.unmount();
		api.maintenance.overview.query.mockRejectedValue(new Error("down"));
		wrap();
		expect(await screen.findByText("Could not load the overview")).toBeTruthy();
	});

	it("is switched off without the updates feature", async () => {
		api.features.list.query.mockResolvedValue(["home", "settings"]);
		wrap();
		expect(await screen.findByText("Maintenance is switched off")).toBeTruthy();
	});

	it("Check all asks the server, and a refusal is shown", async () => {
		const user = userEvent.setup();
		api.maintenance.checkAll.mutate.mockResolvedValueOnce(undefined);
		wrap();
		await user.click(await screen.findByRole("button", { name: "Check all" }));
		await waitFor(() =>
			expect(api.maintenance.checkAll.mutate).toHaveBeenCalledTimes(1),
		);
		await waitFor(() =>
			expect(api.maintenance.overview.query.mock.calls.length).toBeGreaterThan(
				1,
			),
		);
		api.maintenance.checkAll.mutate.mockRejectedValueOnce(
			new Error("A check ran a moment ago; wait half a minute"),
		);
		await user.click(screen.getByRole("button", { name: "Check all" }));
		expect(await screen.findByText(/wait half a minute/)).toBeTruthy();
	});

	it("while a check runs the button is off and the header says so", async () => {
		api.maintenance.status.query.mockResolvedValue({
			checking: true,
			checkedAt: null,
		});
		wrap();
		expect(await screen.findByText("Checking…")).toBeTruthy();
		await waitFor(() =>
			expect(
				(
					screen.getByRole("button", {
						name: "Check all",
					}) as HTMLButtonElement
				).disabled,
			).toBe(true),
		);
	});

	it("during Check all each row says Checking… until its own result is in, then shows its summary", async () => {
		api.maintenance.status.query.mockResolvedValue({
			checking: true,
			checkedAt: null,
		});
		wrap();
		const host = await screen.findByTestId("mx-row-host:host");
		const vm = screen.getByTestId(`mx-row-vm:${VM_ID}`);
		const image = screen.getByTestId("mx-row-image:nginx:1");
		await waitFor(() => {
			for (const row of [host, vm, image])
				expect(within(row).getByText("Checking…")).toBeTruthy();
		});
		// neo is not part of a check, and a row says nothing else while it is checked
		expect(
			within(screen.getByTestId("mx-row-neo:neo")).queryByText("Checking…"),
		).toBeNull();
		expect(within(vm).queryByText("2 updates")).toBeNull();

		// the VM's collection ends: its row is done while the host and the image are still looked at
		api.maintenance.overview.query.mockResolvedValue([
			HOST_ROW,
			{ ...VM_ROW, dataAt: Date.now() + 60_000 },
			IMAGE_ROW,
			NEO_ROW,
		]);
		await waitFor(
			() => {
				expect(within(vm).getByText("2 updates")).toBeTruthy();
				expect(within(host).getByText("Checking…")).toBeTruthy();
			},
			{ timeout: 6000 },
		);

		// the whole check ends: every row shows its summary
		api.maintenance.status.query.mockResolvedValue({
			checking: false,
			checkedAt: Date.now(),
		});
		await waitFor(
			() =>
				expect(within(host).getByText("3 updates, 1 security")).toBeTruthy(),
			{ timeout: 6000 },
		);
		expect(within(image).queryByText("Checking…")).toBeNull();
	}, 20_000);

	it("a target named by its version is shown as neod, with a grey dot for 'not checked yet'", async () => {
		api.maintenance.overview.query.mockResolvedValue([
			{ ...HOST_ROW, state: "failed", reason: "not checked yet" },
			{ ...NEO_ROW, name: "1.4.0" },
		]);
		wrap();
		const neo = await screen.findByTestId("mx-row-neo:neo");
		expect(neo.querySelector(".mx-name")?.textContent).toBe("neod");
		expect(within(neo).getByText("Version 1.4.0")).toBeTruthy();
		const host = screen.getByTestId("mx-row-host:host");
		expect(host.querySelector(".dot-neutral")).toBeTruthy();
		expect(host.querySelector(".dot-error")).toBeNull();
	});

	it("the neod row points to Settings for the self-update", async () => {
		wrap();
		const { row } = await openRow("neo:neo");
		expect(row.getByText(/stays in\s+Settings/)).toBeTruthy();
		expect(
			row.getByRole("link", { name: /Open Settings/ }).getAttribute("href"),
		).toBe("/settings/updates");
	});
});

describe("Maintenance: host packages", () => {
	it("lists the updates with the security and restart flags and the install button", async () => {
		wrap();
		const { row } = await openRow("host:host");
		expect(await row.findByText("libssl3t64")).toBeTruthy();
		expect(row.getByText("openssh-server")).toBeTruthy();
		expect(row.getAllByText("Security").length).toBeGreaterThan(0);
		expect(row.getByText("Restarts services")).toBeTruthy();
		expect(row.getByText(/1 package is held back/)).toBeTruthy();
		expect(row.getByRole("button", { name: "Install 3 updates" })).toBeTruthy();
	});

	it("no install button when nothing is waiting", async () => {
		api.updates.apt.status.query.mockResolvedValue(
			status({
				lastCheck: { ...CHECK, packages: [], keptBack: [], downloadBytes: 0 },
			}),
		);
		wrap();
		const { row } = await openRow("host:host");
		await row.findByText("Recent runs");
		expect(row.queryByRole("button", { name: /Install/ })).toBeNull();
	});

	it("while a run is going the install is off and its live log is shown", async () => {
		api.updates.apt.status.query.mockResolvedValue(
			status({
				running: { id: "r2", kind: "upgrade", startedAt: NOW - 60_000 },
			}),
		);
		api.updates.apt.run.query.mockResolvedValue({
			...run({ id: "r2", kind: "upgrade", state: "running" }),
			log: "Reading package lists...\nSetting up libssl3t64",
		});
		wrap();
		const { row } = await openRow("host:host");
		// the newest log line is in the log and in the progress banner at the top of the target
		expect((await row.findAllByText("Setting up libssl3t64")).length).toBe(2);
		const banner = row
			.getAllByRole("status")
			.find((el) => el.classList.contains("banner")) as HTMLElement;
		expect(within(banner).getByText("Installing updates")).toBeTruthy();
		expect(within(banner).getByText("Setting up libssl3t64")).toBeTruthy();
		expect(within(banner).getByRole("button", { name: "Log" })).toBeTruthy();
		expect(
			row.getByRole("log", { name: /Installing updates log/ }),
		).toBeTruthy();
		expect(row.getByText("Running…")).toBeTruthy();
		const installing = row.getByRole("button", { name: "Installing…" });
		expect(installing.getAttribute("aria-disabled") ?? "true").toBe("true");
	});

	it("when neo-helper does not answer nothing can be started", async () => {
		api.updates.apt.status.query.mockResolvedValue(
			status({ available: false }),
		);
		wrap();
		const { row } = await openRow("host:host");
		expect(await row.findByText("neo-helper does not answer")).toBeTruthy();
		expect(
			(
				row.getByRole("button", {
					name: "Install 3 updates",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it.each([
		["not-used", "The old kernel is still running"],
		["incomplete", "Do not reboot: kernel 6.12.48 has no initramfs"],
		["unreadable", "Automatic reboots are off: /boot cannot be read"],
	] as const)(
		"a kernel hold (%s): no 'reboot is waiting', the reason, and Reboot by hand with the danger in its question",
		async (why, title) => {
			api.updates.apt.status.query.mockResolvedValue(
				status({
					reboot: { required: true, packages: ["libc6"] },
					kernelHold: {
						why,
						running: "6.12.38",
						newest: why === "unreadable" ? null : "6.12.48",
					},
				}),
			);
			wrap();
			const { row, user } = await openRow("host:host");
			expect(await row.findByText(title)).toBeTruthy();
			expect(row.queryByText("A reboot is waiting")).toBeNull();
			await user.click(row.getByRole("button", { name: "Reboot…" }));
			const dialog = within(
				await screen.findByRole("dialog", {
					name:
						why === "incomplete"
							? "Reboot although kernel 6.12.48 would not start?"
							: "Reboot the host?",
				}),
			);
			expect(dialog.getByText(title)).toBeTruthy();
			// the owner may still decide to
			await user.type(
				dialog.getByLabelText("Type reboot to confirm"),
				"reboot",
			);
			expect(
				(
					dialog.getByRole("button", {
						name: "Reboot now",
					}) as HTMLButtonElement
				).disabled,
			).toBe(false);
		},
	);

	it("shows why the last check failed, and a load error", async () => {
		api.updates.apt.status.query.mockResolvedValue(
			status({ lastCheckError: "E: Failed to fetch InRelease" }),
		);
		const first = wrap();
		const opened = await openRow("host:host");
		expect(
			await opened.row.findByText("E: Failed to fetch InRelease"),
		).toBeTruthy();
		first.unmount();
		api.updates.apt.status.query.mockRejectedValue(new Error("down"));
		wrap();
		const again = await openRow("host:host");
		expect(
			await again.row.findByText("Could not load the update status"),
		).toBeTruthy();
	});

	it("a phone gets a sheet with list rows instead of a table", async () => {
		mockViewport(false);
		wrap();
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("mx-row-host:host"));
		const sheet = within(await screen.findByRole("dialog"));
		expect(await sheet.findByText("libssl3t64")).toBeTruthy();
		expect(document.querySelector("table")).toBeNull();
	});

	it("a phone's package row says the version once, in its sub line", async () => {
		mockViewport(false);
		wrap();
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("mx-row-host:host"));
		const sheet = within(await screen.findByRole("dialog"));
		await sheet.findByText("libssl3t64");
		expect(sheet.getAllByText("1.0 to 1.1")).toHaveLength(3);
	});
});

describe("Maintenance: host install", () => {
	const onePackage = () =>
		status({ lastCheck: { ...CHECK, packages: [pkg("base-files")] } });

	it("packages that restart workloads need the acknowledgement before Install enables", async () => {
		api.updates.apt.upgrade.mutate.mockResolvedValue(
			run({ kind: "upgrade", state: "running" }),
		);
		wrap();
		const { user, row } = await openRow("host:host");
		await user.click(
			await row.findByRole("button", { name: "Install 3 updates" }),
		);
		const dialog = within(await screen.findByRole("dialog"));
		expect(dialog.getByText(/restarts the SSH service/)).toBeTruthy();
		expect(dialog.queryByText(/keep running while it installs/)).toBeNull();
		const install = dialog.getByRole("button", {
			name: "Install",
		}) as HTMLButtonElement;
		expect(install.disabled).toBe(true);
		await user.click(dialog.getByRole("checkbox"));
		expect(install.disabled).toBe(false);
		await user.click(install);
		await waitFor(() =>
			expect(api.updates.apt.upgrade.mutate).toHaveBeenCalledWith({
				acknowledgeWorkloads: true,
			}),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("a list without such packages installs without the acknowledgement", async () => {
		api.updates.apt.status.query.mockResolvedValue(onePackage());
		api.updates.apt.upgrade.mutate.mockResolvedValue(
			run({ kind: "upgrade", state: "running" }),
		);
		wrap();
		const { user, row } = await openRow("host:host");
		await user.click(
			await row.findByRole("button", { name: "Install 1 update" }),
		);
		const dialog = within(await screen.findByRole("dialog"));
		expect(dialog.queryByRole("checkbox")).toBeNull();
		await user.click(dialog.getByRole("button", { name: "Install" }));
		await waitFor(() =>
			expect(api.updates.apt.upgrade.mutate).toHaveBeenCalledWith({
				acknowledgeWorkloads: false,
			}),
		);
	});

	it("an old login asks for the password and then installs once", async () => {
		api.updates.apt.status.query.mockResolvedValue(onePackage());
		api.updates.apt.upgrade.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce(run({ kind: "upgrade", state: "running" }));
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "x" });
		wrap();
		const { user, row } = await openRow("host:host");
		await user.click(
			await row.findByRole("button", { name: "Install 1 update" }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Install",
			}),
		);
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.updates.apt.upgrade.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
	});

	it("a refusal from the server stays in the dialog", async () => {
		api.updates.apt.status.query.mockResolvedValue(onePackage());
		api.updates.apt.upgrade.mutate.mockRejectedValue(
			new Error("Check for updates first: the list is missing or old"),
		);
		wrap();
		const { user, row } = await openRow("host:host");
		await user.click(
			await row.findByRole("button", { name: "Install 1 update" }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Install",
			}),
		);
		expect(await screen.findByText(/Check for updates first/)).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});
});

describe("Maintenance: host reboot", () => {
	const waiting = () =>
		status({
			reboot: { required: true, packages: ["linux-image-6.12.43-amd64"] },
		});

	it("a waiting reboot is a banner; the dialog says what stops and needs the typed word", async () => {
		api.updates.apt.status.query.mockResolvedValue(waiting());
		api.updates.apt.reboot.mutate.mockResolvedValue({ ok: true });
		wrap();
		const { user, row } = await openRow("host:host");
		expect(await row.findByText("A reboot is waiting")).toBeTruthy();
		await user.click(row.getByRole("button", { name: "Reboot…" }));
		const dialog = within(await screen.findByRole("dialog"));
		expect(
			await dialog.findByText(/Running machines are shut down: web-vm/),
		).toBeTruthy();
		expect(dialog.getByText(/4 running containers stop/)).toBeTruthy();
		const go = dialog.getByRole("button", {
			name: "Reboot now",
		}) as HTMLButtonElement;
		expect(go.disabled).toBe(true);
		await user.type(dialog.getByLabelText("Type reboot to confirm"), "reboo");
		expect(go.disabled).toBe(true);
		await user.type(dialog.getByLabelText("Type reboot to confirm"), "t");
		expect(go.disabled).toBe(false);
		await user.click(go);
		await waitFor(() =>
			expect(api.updates.apt.reboot.mutate).toHaveBeenCalledWith({
				confirm: "reboot",
			}),
		);
	});

	it("a refused reboot keeps the dialog open with the reason", async () => {
		api.updates.apt.status.query.mockResolvedValue(waiting());
		api.updates.apt.reboot.mutate.mockRejectedValue(
			new Error("An update run is in progress; wait for it to end"),
		);
		wrap();
		const { user, row } = await openRow("host:host");
		await user.click(await row.findByRole("button", { name: "Reboot…" }));
		const dialog = within(await screen.findByRole("dialog"));
		await user.type(dialog.getByLabelText("Type reboot to confirm"), "reboot");
		await user.click(dialog.getByRole("button", { name: "Reboot now" }));
		expect(await screen.findByText(/wait for it to end/)).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("no banner when no reboot is waiting", async () => {
		wrap();
		const { row } = await openRow("host:host");
		await row.findByText("Recent runs");
		expect(row.queryByText("A reboot is waiting")).toBeNull();
	});
});

describe("Maintenance: recent runs", () => {
	it("the host's history lists the runs and opens a log", async () => {
		api.updates.apt.run.query.mockResolvedValue({
			...run(),
			log: "== update ==\nHit:1 deb.debian.org",
		});
		wrap();
		const { user, row } = await openRow("host:host");
		expect(await row.findByText("Check for updates")).toBeTruthy();
		expect(row.getByText("3 updates found (1 security)")).toBeTruthy();
		await user.click(row.getByRole("button", { name: "Log" }));
		expect(await screen.findByText(/Hit:1 deb\.debian\.org/)).toBeTruthy();
		expect(api.updates.apt.run.query).toHaveBeenCalledWith({ id: "r1" });
	});

	it("an empty history says so", async () => {
		api.updates.apt.runs.query.mockResolvedValue([]);
		wrap();
		const { row } = await openRow("host:host");
		expect(
			await row.findByText("Nothing has been run from here yet."),
		).toBeTruthy();
	});

	it("a VM's runs come from the jobs and show their stored log", async () => {
		api.maintenance.runs.query.mockResolvedValue([
			job({ id: "j7", state: "failed", message: "sudo refused the password" }),
		]);
		wrap();
		const { user, row } = await openRow(`vm:${VM_ID}`);
		expect(await row.findByText("Install updates")).toBeTruthy();
		expect(row.getByText("Failed")).toBeTruthy();
		expect(row.getByText("sudo refused the password")).toBeTruthy();
		expect(api.maintenance.runs.query).toHaveBeenCalledWith({
			kind: "vm",
			ref: VM_ID,
		});
		await user.click(row.getByRole("button", { name: "Log" }));
		await waitFor(() =>
			expect(api.jobs.logTail.subscribe).toHaveBeenCalledWith(
				{ id: "j7", fromLine: 0 },
				expect.anything(),
			),
		);
		emitLog("j7", ["$ systemctl is-active neo-apt-upgrade"], true);
		expect(
			await screen.findByText("$ systemctl is-active neo-apt-upgrade"),
		).toBeTruthy();
	});
});

describe("Maintenance: VMs", () => {
	it("lists the packages of a covered VM, with the age of the machine's lists", async () => {
		wrap();
		const { row } = await openRow(`vm:${VM_ID}`);
		expect(await row.findByText("libssl3t64")).toBeTruthy();
		expect(row.getByText(/package lists are 3 h old/)).toBeTruthy();
		expect(row.getByRole("button", { name: "Install 2 updates" })).toBeTruthy();
		expect(row.getByRole("button", { name: "Check again" })).toBeTruthy();
		expect(
			row.getByRole("link", { name: "Open terminal" }).getAttribute("href"),
		).toBe("/terminal/new?target=dev");
	});

	it("Check again collects this VM and reloads the overview", async () => {
		api.maintenance.vm.collect.mutate.mockResolvedValue({});
		wrap();
		const { user, row } = await openRow(`vm:${VM_ID}`);
		const before = api.maintenance.overview.query.mock.calls.length;
		await user.click(await row.findByRole("button", { name: "Check again" }));
		await waitFor(() =>
			expect(api.maintenance.vm.collect.mutate).toHaveBeenCalledWith({
				machineId: VM_ID,
			}),
		);
		await waitFor(() =>
			expect(api.maintenance.overview.query.mock.calls.length).toBeGreaterThan(
				before,
			),
		);
	});

	it("a failed check says why and how old the shown list is, and Install is off", async () => {
		api.maintenance.overview.query.mockResolvedValue([
			{
				...VM_ROW,
				state: "failed",
				summary: "Check failed",
				reason: "ssh to dev timed out",
				dataAt: NOW - 2 * 3_600_000,
			},
		]);
		wrap();
		const { row } = await openRow(`vm:${VM_ID}`);
		expect(await row.findByText("ssh to dev timed out")).toBeTruthy();
		expect(row.getByText(/The list below is from 2 h ago/)).toBeTruthy();
		expect(
			(
				row.getByRole("button", {
					name: "Install 2 updates",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("a failed check without earlier data says there is none", async () => {
		api.maintenance.overview.query.mockResolvedValue([
			{
				...VM_ROW,
				state: "failed",
				summary: "Check failed",
				reason: "ssh to dev timed out",
				updates: null,
				dataAt: null,
			},
		]);
		wrap();
		const { row } = await openRow(`vm:${VM_ID}`);
		expect(await row.findByText("There is no earlier data.")).toBeTruthy();
	});

	it("a VM without terminal access is not covered and offers the enrolment", async () => {
		api.maintenance.overview.query.mockResolvedValue([
			{
				...VM_ROW,
				state: "not-covered",
				summary: "Not covered",
				reason: "no terminal access",
				action: "enrol",
				updates: null,
			},
		]);
		wrap();
		const { row } = await openRow(`vm:${VM_ID}`);
		expect(
			await row.findByText(/Not covered: no terminal access/),
		).toBeTruthy();
		expect(
			row
				.getByRole("link", { name: "Enroll for terminal access" })
				.getAttribute("href"),
		).toBe("/machines/dev");
	});

	it("a stopped VM offers Start", async () => {
		api.machines.power.mutate.mockResolvedValue({});
		api.maintenance.overview.query.mockResolvedValue([
			{
				...VM_ROW,
				state: "not-covered",
				summary: "Not covered",
				reason: "the machine is stopped",
				action: "start",
				updates: null,
			},
		]);
		wrap();
		const { user, row } = await openRow(`vm:${VM_ID}`);
		await user.click(await row.findByRole("button", { name: "Start dev" }));
		await waitFor(() =>
			expect(api.machines.power.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ name: "dev", action: "start" }),
			),
		);
	});

	it("a running upgrade shows its live log and keeps Install off", async () => {
		api.maintenance.overview.query.mockResolvedValue([
			{ ...VM_ROW, upgrade: { jobId: "j1", state: "running" } },
		]);
		wrap();
		const { row } = await openRow(`vm:${VM_ID}`);
		await waitFor(() =>
			expect(api.jobs.logTail.subscribe).toHaveBeenCalledWith(
				{ id: "j1", fromLine: 0 },
				expect.anything(),
			),
		);
		expect(await row.findByText("Waiting for output…")).toBeTruthy();
		emitLog("j1", ["Get:1 http://deb.debian.org trixie InRelease"]);
		expect(
			await row.findByText("Get:1 http://deb.debian.org trixie InRelease"),
		).toBeTruthy();
		expect(row.getByText("1 line")).toBeTruthy();
		expect(row.getByText("Running…")).toBeTruthy();
		// the banner at the top says what the run does now, and the button says it is installing
		expect(row.getAllByText("Installing updates in dev").length).toBe(2);
		expect(
			(
				row.getByRole("button", {
					name: "Installing…",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		emitJob(job({ state: "succeeded" }));
		emitLog("j1", ["Get:1 http://deb.debian.org trixie InRelease"], true);
		expect(await row.findByText("Done")).toBeTruthy();
	});

	it("a VM is shown in a sheet on a phone", async () => {
		mockViewport(false);
		wrap();
		const user = userEvent.setup();
		await user.click(await screen.findByTestId(`mx-row-vm:${VM_ID}`));
		const sheet = within(await screen.findByRole("dialog"));
		expect(await sheet.findByText("libssl3t64")).toBeTruthy();
		expect(
			sheet.getByRole("button", { name: "Install 2 updates" }),
		).toBeTruthy();
	});
});

describe("Maintenance: VM install dialog", () => {
	async function openDialog() {
		wrap();
		const opened = await openRow(`vm:${VM_ID}`);
		await opened.user.click(
			await opened.row.findByRole("button", { name: "Install 2 updates" }),
		);
		const dialog = within(await screen.findByRole("dialog"));
		return { ...opened, dialog };
	}

	it("starts without a password when sudo needs none, and goes on in the row once sudo accepted", async () => {
		api.maintenance.vm.upgrade.mutate.mockResolvedValue(job());
		const { user, row, dialog } = await openDialog();
		expect(dialog.getByLabelText(/sudo password/)).toBeTruthy();
		await user.click(dialog.getByRole("button", { name: "Install" }));
		await waitFor(() =>
			expect(api.maintenance.vm.upgrade.mutate).toHaveBeenCalledWith({
				machineId: VM_ID,
			}),
		);
		expect(await dialog.findByText(/Checking sudo in dev/)).toBeTruthy();
		emitJob(
			job({
				steps: [
					{ label: "Check sudo", state: "done" },
					{ label: "Start the upgrade", state: "done" },
				],
			}),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(
			await row.findByRole("log", { name: /Installing updates in dev log/ }),
		).toBeTruthy();
	});

	it("sends the password once with the request and clears the field at once", async () => {
		let resolve: (v: JobView) => void = () => {};
		api.maintenance.vm.upgrade.mutate.mockReturnValue(
			new Promise<JobView>((r) => {
				resolve = r;
			}),
		);
		const { user, dialog } = await openDialog();
		const field = dialog.getByLabelText(/sudo password/) as HTMLInputElement;
		expect(field.type).toBe("password");
		await user.type(field, "s3cret");
		await user.click(dialog.getByRole("button", { name: "Install" }));
		await waitFor(() =>
			expect(api.maintenance.vm.upgrade.mutate).toHaveBeenCalledWith({
				machineId: VM_ID,
				password: "s3cret",
			}),
		);
		// while the request is out the field is already empty: the value lived in the call only
		expect(field.value).toBe("");
		resolve(job());
	});

	it("a refused password brings the dialog back with the empty field focused, and a second try works", async () => {
		api.maintenance.vm.upgrade.mutate
			.mockResolvedValueOnce(job({ id: "j1" }))
			.mockResolvedValueOnce(job({ id: "j2" }));
		const { user, dialog } = await openDialog();
		const field = dialog.getByLabelText(/sudo password/) as HTMLInputElement;
		await user.type(field, "wrong");
		await user.click(dialog.getByRole("button", { name: "Install" }));
		await waitFor(() => expect(watchers.has("j1")).toBe(true));
		emitJob(
			job({
				id: "j1",
				state: "failed",
				message: "sudo refused the password",
				steps: [
					{ label: "Check sudo", state: "failed" },
					{ label: "Start the upgrade", state: "pending" },
				],
			}),
		);
		expect(await dialog.findByText("sudo refused the password")).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
		await waitFor(() => expect(document.activeElement).toBe(field));
		expect(field.value).toBe("");
		await user.type(field, "right");
		await user.click(dialog.getByRole("button", { name: "Install" }));
		await waitFor(() =>
			expect(api.maintenance.vm.upgrade.mutate).toHaveBeenLastCalledWith({
				machineId: VM_ID,
				password: "right",
			}),
		);
		await waitFor(() => expect(watchers.has("j2")).toBe(true));
		emitJob(
			job({
				id: "j2",
				steps: [
					{ label: "Check sudo", state: "done" },
					{ label: "Start the upgrade", state: "done" },
				],
			}),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("a refusal of the request stays in the dialog", async () => {
		api.maintenance.vm.upgrade.mutate.mockRejectedValue(
			new Error("Another upgrade is running in dev"),
		);
		const { user, dialog } = await openDialog();
		await user.click(dialog.getByRole("button", { name: "Install" }));
		expect(await dialog.findByText(/Another upgrade is running/)).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("an old login asks for the password of the account and then installs once", async () => {
		api.maintenance.vm.upgrade.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce(job());
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "x" });
		const { user, dialog } = await openDialog();
		await user.click(dialog.getByRole("button", { name: "Install" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.maintenance.vm.upgrade.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
	});
});

describe("Maintenance: images", () => {
	it("shows who uses the image and both digests, and opens the update dialog", async () => {
		wrap();
		const { user, row } = await openRow("image:nginx:1");
		expect(await row.findByText("web (2 containers)")).toBeTruthy();
		expect(row.getByText("aaaaaaaaaaaa")).toBeTruthy();
		expect(row.getByText("bbbbbbbbbbbb")).toBeTruthy();
		await user.click(await row.findByRole("button", { name: "Update image…" }));
		expect(await screen.findByText(/Update and redeploy/)).toBeTruthy();
	});

	it("a failed registry check shows its reason", async () => {
		api.maintenance.overview.query.mockResolvedValue([
			{
				...IMAGE_ROW,
				state: "failed",
				summary: "Check failed",
				reason: "the registry did not answer",
			},
		]);
		wrap();
		const { row } = await openRow("image:nginx:1");
		expect(await row.findByText("the registry did not answer")).toBeTruthy();
	});
});
