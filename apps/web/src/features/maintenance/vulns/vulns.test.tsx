import type {
	AptStatusView,
	FixState,
	ImageInfo,
	JobView,
	OverviewRow,
	VulnDetailView,
	VulnListRow,
	VulnListView,
	VulnScanStatus,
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
import { mockViewport } from "@/test/media";
import { MaintenancePage } from "../MaintenancePage";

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
		vulns: {
			list: { query: vi.fn() },
			detail: { query: vi.fn() },
			ignore: { mutate: vi.fn() },
			unignore: { mutate: vi.fn() },
		},
		scan: { status: { query: vi.fn() }, run: { mutate: vi.fn() } },
		image: { check: { mutate: vi.fn() } },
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

const row = (over: Partial<VulnListRow> = {}): VulnListRow => ({
	pkg: "libssl3t64",
	installed: "3.0.1-1",
	fixed: "3.0.2-1",
	cve: "CVE-2026-0001",
	severity: "critical",
	status: "fixed",
	targetKind: "host",
	targetRef: "host",
	targetName: "neo-host",
	firstSeen: NOW - 86_400_000,
	lastSeen: NOW,
	ignored: false,
	ignoreNote: null,
	score: 9.8,
	title: "Heap overflow in libssl",
	...over,
});
const view = (
	rows: Partial<Record<string, VulnListRow[]>> = {},
	fixedSince: VulnListView["fixedSince"] = [],
): VulnListView => ({
	groups: (
		["public", "public-access", "lan", "tailnet", "internal"] as const
	).map((tier) => ({ tier, rows: rows[tier] ?? [] })),
	fixedSince,
});
const scanStatus = (over: Partial<VulnScanStatus> = {}): VulnScanStatus => ({
	db: { state: "ok", dbDate: NOW - 3_600_000, ageDays: 0, message: null },
	lastRun: {
		id: "r1",
		startedAt: NOW - 3_600_000,
		endedAt: NOW - 3_500_000,
		dbDate: NOW - 7_200_000,
		result: "ok",
		scope: "all",
		jobId: "j1",
		targets: 3,
		packages: 1284,
	},
	failures: [],
	notCovered: [],
	active: null,
	queued: 0,
	findings: 4,
	targets: 3,
	...over,
});
const detail = (
	fix: FixState,
	over: Partial<VulnDetailView> = {},
	target: Partial<VulnDetailView["target"]> = {},
): VulnDetailView => ({
	cve: "CVE-2026-0001",
	severity: "critical",
	detail: {
		cve: "CVE-2026-0001",
		title: "Heap overflow in libssl",
		description: "A crafted certificate overflows a heap buffer.",
		cvssScore: 9.8,
		cvssVector: "CVSS:3.1/AV:N/AC:L",
		publishedAt: Date.UTC(2026, 9, 3),
		primaryUrl: "https://nvd.nist.gov/vuln/detail/CVE-2026-0001",
		references: [
			"https://security-tracker.debian.org/tracker/CVE-2026-0001",
			// the server never sends these; the page must not make links of them anyway
			"http://insecure.example/x",
			"javascript:alert(1)",
		],
		updatedAt: NOW,
	},
	target: {
		kind: "host",
		ref: "host",
		name: "neo-host",
		tier: "lan",
		...target,
	},
	affected: [
		{
			pkg: "libssl3t64",
			installed: "3.0.1-1",
			fixed: "3.0.2-1",
			status: "fixed",
			severity: "critical",
		},
	],
	fix,
	ignored: false,
	ignoreNote: null,
	alsoOn: [{ kind: "vm", ref: VM_ID, name: "dev" }],
	firstSeen: NOW - 86_400_000,
	lastSeen: NOW,
	...over,
});

const aptStatus = (): AptStatusView =>
	({
		available: true,
		running: null,
		lastCheck: {
			checkedAt: NOW - 60_000,
			packages: [
				{
					name: "libssl3t64",
					from: "3.0.1-1",
					to: "3.0.2-1",
					origin: "Debian-Security:13/stable-security",
					security: true,
					sizeBytes: 1024,
					restarts: null,
				},
			],
			keptBack: [],
			downloadBytes: 1024,
		},
		lastCheckError: null,
		reboot: { required: false, packages: [] },
		securityUpdates: {
			enabled: false,
			byNeo: false,
			installed: false,
			lastRun: null,
		},
	}) as AptStatusView;

const VM_ROW: OverviewRow = {
	kind: "vm",
	ref: VM_ID,
	name: "dev",
	summary: "1 update",
	state: "security",
	exposure: "internal",
	updates: [
		{
			name: "libssl3t64",
			from: "3.0.1-1",
			to: "3.0.2-1",
			origin: "Debian-Security:13/stable-security",
			security: true,
			sizeBytes: 1,
			restarts: null,
		},
	],
	reason: null,
	action: null,
	collectedAt: NOW,
	dataAt: NOW,
	listsAgeMs: 1000,
	rebootRequired: false,
	upgrade: null,
};

const image = (): ImageInfo => ({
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
});

function wrap() {
	const root = createRootRoute();
	const page = () => <MaintenancePage tab="vulnerabilities" />;
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/maintenance/vulnerabilities",
				component: page,
			}),
		]),
		history: createMemoryHistory({
			initialEntries: ["/maintenance/vulnerabilities"],
		}),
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

const watchers = new Map<string, Handlers[]>();
const emitJob = (id: string, state: JobView["state"], message = "") =>
	act(() => {
		for (const w of watchers.get(id) ?? [])
			w.onData({
				id,
				kind: "vuln.image.check",
				state,
				progress: null,
				message,
				steps: [],
				target: "nginx:1",
				createdAt: NOW,
				updatedAt: NOW,
				result: null,
			} satisfies JobView);
	});

/** The open `jobs.logTail` subscriptions by job id, so a test can push the lines the server would. */
const tails = new Map<string, { onData: (tail: unknown) => void }>();
const emitLines = (id: string, lines: string[]) =>
	act(() =>
		tails.get(id)?.onData({ lines, nextLine: lines.length, final: false }),
	);

const SEL = { cve: "CVE-2026-0001", kind: "host", ref: "host" };

beforeEach(() => {
	mockViewport(true);
	reset(api);
	watchers.clear();
	api.jobs.watch.subscribe.mockImplementation(
		(input: { id: string }, handlers: Handlers) => {
			watchers.set(input.id, [...(watchers.get(input.id) ?? []), handlers]);
			return { unsubscribe: () => {} };
		},
	);
	tails.clear();
	api.jobs.logTail.subscribe.mockImplementation(
		(input: { id: string }, handlers: { onData: (tail: unknown) => void }) => {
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
	api.maintenance.overview.query.mockResolvedValue([VM_ROW]);
	api.maintenance.status.query.mockResolvedValue({
		checking: false,
		checkedAt: NOW,
	});
	api.maintenance.runs.query.mockResolvedValue([]);
	api.maintenance.scan.status.query.mockResolvedValue(scanStatus());
	api.maintenance.vulns.list.query.mockResolvedValue(
		view({
			lan: [row()],
			internal: [
				row({
					cve: "CVE-2026-0002",
					severity: "low",
					pkg: "zlib1g",
					targetKind: "vm",
					targetRef: VM_ID,
					targetName: "dev",
					fixed: null,
					status: "will_not_fix",
				}),
			],
		}),
	);
	api.maintenance.vulns.detail.query.mockResolvedValue(
		detail({
			kind: "apt-waiting",
			fixedIn: "3.0.2-1",
			candidate: "3.0.2-1",
			waiting: 1,
			restarts: null,
		}),
	);
	api.updates.apt.status.query.mockResolvedValue(aptStatus());
	api.updates.apt.runs.query.mockResolvedValue([]);
	api.updates.apt.rebootImpact.query.mockResolvedValue({
		machines: [],
		containers: 0,
	});
	api.docker.images.list.query.mockResolvedValue([image()]);
});

/** Opens the finding of a CVE on a target by its CVE button. */
async function openFinding(label = /Open CVE-2026-0001 on neo-host/) {
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: label }));
	return { user, pane: await screen.findByTestId("mx-cve-detail") };
}

describe("Vulnerabilities: the list", () => {
	it("opens from the tab, with the scan line, the five groups and the rows", async () => {
		wrap();
		expect(await screen.findByText(/Last scan/)).toBeTruthy();
		expect(screen.getByTestId("mx-scanline").textContent).toContain(
			"database from today",
		);
		expect(screen.getByTestId("mx-scanline").textContent).toContain(
			"1,284 packages in 3 targets",
		);
		for (const name of [
			"Public",
			"Public + Access",
			"LAN",
			"Tailnet",
			"Internal",
		])
			expect(screen.getByRole("region", { name })).toBeTruthy();
		const lan = within(screen.getByRole("region", { name: "LAN" }));
		expect(lan.getByText("CVE-2026-0001")).toBeTruthy();
		expect(lan.getByText("3.0.1-1 to 3.0.2-1")).toBeTruthy();
		const internal = within(screen.getByRole("region", { name: "Internal" }));
		expect(internal.getByText("no fix yet")).toBeTruthy();
		expect(
			within(screen.getByRole("region", { name: "Public" })).getByText(
				"No findings with these filters.",
			),
		).toBeTruthy();
	});

	it("starts with Fix available on; the filters go to the server", async () => {
		const user = userEvent.setup();
		wrap();
		await screen.findByText(/Last scan/);
		expect(api.maintenance.vulns.list.query).toHaveBeenLastCalledWith({
			fixOnly: true,
			severities: [],
			showIgnored: false,
		});
		await user.click(screen.getByRole("button", { name: "Fix available" }));
		await user.click(screen.getByRole("button", { name: "Critical" }));
		await user.click(screen.getByRole("button", { name: "Show ignored" }));
		await waitFor(() =>
			expect(api.maintenance.vulns.list.query).toHaveBeenLastCalledWith({
				fixOnly: false,
				severities: ["critical"],
				showIgnored: true,
			}),
		);
		expect(
			screen
				.getByRole("button", { name: "Critical" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("lists what was fixed since the last scan", async () => {
		api.maintenance.vulns.list.query.mockResolvedValue(
			view({}, [
				{
					targetKind: "host",
					targetRef: "host",
					targetName: "neo-host",
					pkg: "curl",
					cve: "CVE-2026-0099",
					severity: "high",
					at: NOW - 3_600_000,
				},
			]),
		);
		wrap();
		const section = await screen.findByRole("region", {
			name: "Fixed since the last scan",
		});
		expect(within(section).getByText("CVE-2026-0099")).toBeTruthy();
		expect(within(section).getByText(/on neo-host/)).toBeTruthy();
	});

	it("shows an amber banner for an old database and failed targets are never clean", async () => {
		api.maintenance.scan.status.query.mockResolvedValue(
			scanStatus({
				db: {
					state: "old",
					dbDate: NOW - 5 * 86_400_000,
					ageDays: 5,
					message: null,
				},
				lastRun: {
					...(scanStatus().lastRun as NonNullable<VulnScanStatus["lastRun"]>),
					result: "partial",
				},
				failures: [
					{
						kind: "vm",
						ref: VM_ID,
						name: "dev",
						error: "its OS is not detected",
					},
				],
			}),
		);
		wrap();
		expect(
			await screen.findByText("The vulnerability database is 5 days old"),
		).toBeTruthy();
		expect(screen.getByText("1 target could not be scanned")).toBeTruthy();
		expect(screen.getByText(/dev: its OS is not detected/)).toBeTruthy();
	});

	it("a failure of an earlier scan stays on the tab although a later scan of one target is the newest run", async () => {
		api.maintenance.scan.status.query.mockResolvedValue(
			scanStatus({
				failures: [
					{
						kind: "vm",
						ref: VM_ID,
						name: "dev",
						error: "The scanner took too long",
					},
				],
			}),
		);
		wrap();
		expect(
			await screen.findByText("1 target could not be scanned"),
		).toBeTruthy();
		expect(screen.getByText(/dev: The scanner took too long/)).toBeTruthy();
		// the scan line is the full scan's
		expect(screen.getByTestId("mx-scanline").textContent).toMatch(
			/1,284 packages in 3 targets/,
		);
	});

	it("lists the targets that are not covered, with the reason, under the scan line", async () => {
		api.maintenance.scan.status.query.mockResolvedValue(
			scanStatus({
				notCovered: [
					{
						kind: "vm",
						ref: VM_ID,
						name: "dev-ubuntu",
						reason: "Ubuntu is not scanned",
					},
				],
			}),
		);
		wrap();
		expect((await screen.findByTestId("mx-notcovered")).textContent).toBe(
			"Not covered: dev-ubuntu (Ubuntu is not scanned)",
		);
	});

	it("only failures and no run at all still show the tab", async () => {
		api.maintenance.scan.status.query.mockResolvedValue(
			scanStatus({
				lastRun: null,
				findings: 0,
				targets: 0,
				failures: [
					{ kind: "image", ref: "bad:1", name: "bad:1", error: "no answer" },
				],
			}),
		);
		wrap();
		expect(
			await screen.findByText("1 target could not be scanned"),
		).toBeTruthy();
		expect(screen.queryByText("No scan has run yet")).toBeNull();
	});

	it("says the scanner is not installed, and that no scan has run yet", async () => {
		api.maintenance.scan.status.query.mockResolvedValue(
			scanStatus({
				db: {
					state: "not-installed",
					dbDate: null,
					ageDays: null,
					message: "Scanner not installed; run the installer",
				},
				lastRun: null,
				findings: 0,
				targets: 0,
			}),
		);
		const first = wrap();
		expect(await screen.findByText("Scanner not installed")).toBeTruthy();
		first.unmount();
		api.maintenance.scan.status.query.mockResolvedValue(
			scanStatus({ lastRun: null, findings: 0, targets: 0 }),
		);
		wrap();
		expect(await screen.findByText("No scan has run yet")).toBeTruthy();
	});

	it("Scan now asks the server for every target, and a refusal is shown", async () => {
		const user = userEvent.setup();
		api.maintenance.scan.run.mutate.mockResolvedValueOnce({
			jobId: "s1",
			queued: false,
			withDbUpdate: false,
		});
		wrap();
		await user.click(await screen.findByRole("button", { name: "Scan now" }));
		await waitFor(() =>
			expect(api.maintenance.scan.run.mutate).toHaveBeenCalledWith({}),
		);
		api.maintenance.scan.run.mutate.mockRejectedValueOnce(
			new Error("Scanner not installed; run the installer"),
		);
		await user.click(await screen.findByRole("button", { name: "Scan now" }));
		expect(await screen.findByText(/run the installer/)).toBeTruthy();
	});

	it("while a scan runs the line says so and the button is off", async () => {
		api.maintenance.scan.status.query.mockResolvedValue(
			scanStatus({ active: { jobId: "s1", kind: "vuln.scan" } }),
		);
		wrap();
		expect(await screen.findByText(/Scanning…/)).toBeTruthy();
		await waitFor(() =>
			expect(
				(screen.getByRole("button", { name: "Scan now" }) as HTMLButtonElement)
					.disabled,
			).toBe(true),
		);
	});
});

describe("Vulnerabilities: the finding", () => {
	it("opens beside the list, drops the Installed to fixed column and shows what it is", async () => {
		wrap();
		const { pane } = await openFinding();
		const d = within(pane);
		expect(await d.findByText("Heap overflow in libssl")).toBeTruthy();
		expect(d.getByText("Critical 9.8")).toBeTruthy();
		expect(d.getByText(/A crafted certificate/)).toBeTruthy();
		expect(d.getByText(/Published/)).toBeTruthy();
		expect(d.getByText("LAN")).toBeTruthy();
		expect(d.getByText(/libssl3t64 3.0.1-1 installed/)).toBeTruthy();
		expect(d.getByText("dev")).toBeTruthy();
		expect(
			d.getByRole("link", { name: "Open in Overview" }).getAttribute("href"),
		).toBe("/maintenance?open=host%3Ahost");
		expect(screen.queryByText("Installed to fixed")).toBeNull();
		// the same click again closes it, and the column comes back
		await userEvent.click(
			screen.getByRole("button", { name: /Open CVE-2026-0001 on neo-host/ }),
		);
		await waitFor(() =>
			expect(screen.queryByTestId("mx-cve-detail")).toBeNull(),
		);
		expect(screen.getAllByText("Installed to fixed").length).toBeGreaterThan(0);
	});

	it("sources are https links that open in a new tab without the opener; other schemes are dropped", async () => {
		wrap();
		const { pane } = await openFinding();
		const links = within(pane)
			.getAllByRole("link")
			.filter((a) => a.classList.contains("mx-link-src"));
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"https://nvd.nist.gov/vuln/detail/CVE-2026-0001",
			"https://security-tracker.debian.org/tracker/CVE-2026-0001",
		]);
		for (const a of links) {
			expect(a.getAttribute("target")).toBe("_blank");
			expect(a.getAttribute("rel")).toBe("noopener noreferrer");
		}
	});

	it("a finding that cannot be loaded says so", async () => {
		api.maintenance.vulns.detail.query.mockRejectedValue(
			new Error("No such finding"),
		);
		wrap();
		await userEvent.click(
			await screen.findByRole("button", {
				name: /Open CVE-2026-0001 on neo-host/,
			}),
		);
		expect(await screen.findByText(/Could not load this finding/)).toBeTruthy();
	});

	describe("the fix box", () => {
		const fixes: Array<[string, FixState, RegExp, string | null]> = [
			[
				"apt-waiting",
				{
					kind: "apt-waiting",
					fixedIn: "3.0.2-1",
					candidate: "3.0.2-1",
					waiting: 1,
					restarts: "restarts the web server",
				},
				/Fixed in 3\.0\.2-1\. The waiting update installs 3\.0\.2-1, which restarts the web server\./,
				"Install updates…",
			],
			[
				"upstream-only",
				{ kind: "upstream-only", fixedIn: "3.0.9-1" },
				/Fixed in 3\.0\.9-1, which is not in this release's updates yet/,
				null,
			],
			[
				"none",
				{ kind: "none", status: "will_not_fix" },
				/The maintainers will not fix this\./,
				null,
			],
			[
				"image-unchecked",
				{ kind: "image-unchecked", remoteDigest: "sha256:new" },
				/A newer image is waiting\. Check what it fixes/,
				"Check new image",
			],
			[
				"image-private",
				{ kind: "image-private" },
				/needs a registry login/,
				null,
			],
			[
				"image-fixed",
				{ kind: "image-fixed", remoteDigest: "sha256:new", checkedAt: NOW },
				/The newer image fixes this\./,
				"Update image…",
			],
			[
				"image-still",
				{ kind: "image-still", remoteDigest: "sha256:new", checkedAt: NOW },
				/still has this vulnerability/,
				null,
			],
			["image-none", { kind: "image-none" }, /no newer image yet/, null],
		];
		for (const [name, fix, text, button] of fixes)
			it(`${name}: says where the fix is${button ? ` and offers ${button}` : " and offers no action"}`, async () => {
				api.maintenance.vulns.detail.query.mockResolvedValue(
					detail(
						fix,
						{},
						name.startsWith("image")
							? { kind: "image", ref: "nginx:1", name: "nginx:1" }
							: {},
					),
				);
				wrap();
				const { pane } = await openFinding();
				const d = within(pane);
				expect(await d.findByText(text)).toBeTruthy();
				for (const label of [
					"Install updates…",
					"Check new image",
					"Update image…",
				]) {
					const present = d.queryByRole("button", { name: label }) !== null;
					expect(present, label).toBe(label === button);
				}
			});
	});

	it("Install updates… for the host opens the host's install dialog", async () => {
		wrap();
		const { user, pane } = await openFinding();
		await user.click(
			await within(pane).findByRole("button", { name: "Install updates…" }),
		);
		expect(await screen.findByRole("dialog")).toBeTruthy();
		expect(
			within(screen.getByRole("dialog")).getByText("Install 1 update"),
		).toBeTruthy();
	});

	it("Install updates… for a VM opens the VM's install dialog", async () => {
		api.maintenance.vulns.list.query.mockResolvedValue(
			view({
				internal: [
					row({ targetKind: "vm", targetRef: VM_ID, targetName: "dev" }),
				],
			}),
		);
		api.maintenance.vulns.detail.query.mockResolvedValue(
			detail(
				{
					kind: "apt-waiting",
					fixedIn: "3.0.2-1",
					candidate: "3.0.2-1",
					waiting: 1,
					restarts: null,
				},
				{},
				{ kind: "vm", ref: VM_ID, name: "dev", tier: "internal" },
			),
		);
		wrap();
		const { user, pane } = await openFinding(/Open CVE-2026-0001 on dev/);
		await user.click(
			await within(pane).findByRole("button", { name: "Install updates…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/dev/)).toBeTruthy();
	});
});

describe("Vulnerabilities: live logs", () => {
	const running = scanStatus({
		active: { jobId: "s1", kind: "vuln.scan" },
	});

	it("shows the log of the scan that runs, under the scan line, and keeps it until it is hidden", async () => {
		api.maintenance.scan.status.query.mockResolvedValue(running);
		wrap();
		const log = await screen.findByTestId("mx-runlog");
		await waitFor(() => expect(tails.has("s1")).toBe(true));
		emitLines("s1", [
			"Trivy 0.76.2, database from 2026-11-22",
			"This host: 12 findings",
		]);
		expect(await within(log).findByText("This host: 12 findings")).toBeTruthy();
		expect(within(log).getByText("Scanning")).toBeTruthy();
		// the scan ends: the log stays, with its lines
		api.maintenance.scan.status.query.mockResolvedValue(scanStatus());
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole(
				"button",
				{ name: "Hide log" },
				{ timeout: 6000 },
			),
		);
		expect(screen.queryByTestId("mx-runlog")).toBeNull();
	});

	it("Scan now shows the log of the job it started", async () => {
		api.maintenance.scan.run.mutate.mockResolvedValue({
			jobId: "s9",
			queued: false,
			withDbUpdate: false,
		});
		wrap();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Scan now" }));
		await waitFor(() => expect(tails.has("s9")).toBe(true));
		emitLines("s9", ["Checking the vulnerability database"]);
		expect(
			await screen.findByText("Checking the vulnerability database"),
		).toBeTruthy();
	});

	it("on a phone the log opens in a sheet from the scan line", async () => {
		mockViewport(false);
		api.maintenance.scan.status.query.mockResolvedValue(running);
		wrap();
		const user = userEvent.setup();
		expect(screen.queryByTestId("mx-runlog")).toBeNull();
		await user.click(await screen.findByRole("button", { name: "Log" }));
		const sheet = await screen.findByRole("dialog", { name: "Scanning" });
		await waitFor(() => expect(tails.has("s1")).toBe(true));
		emitLines("s1", ["registry:3: 4 findings"]);
		expect(
			await within(sheet).findByText("registry:3: 4 findings"),
		).toBeTruthy();
	});
});

describe("Vulnerabilities: Check new image", () => {
	const checkSetup = () => {
		api.maintenance.vulns.list.query.mockResolvedValue(
			view({
				public: [
					row({
						targetKind: "image",
						targetRef: "nginx:1",
						targetName: "nginx:1",
					}),
				],
			}),
		);
		api.maintenance.vulns.detail.query.mockResolvedValue(
			detail(
				{ kind: "image-unchecked", remoteDigest: "sha256:new" },
				{},
				{ kind: "image", ref: "nginx:1", name: "nginx:1", tier: "public" },
			),
		);
	};

	it("scans the new image, shows the wait, and reads the result when the job is done", async () => {
		checkSetup();
		api.maintenance.image.check.mutate.mockResolvedValue({
			jobId: "c1",
			queued: false,
			withDbUpdate: false,
		});
		wrap();
		const { user, pane } = await openFinding(/Open CVE-2026-0001 on nginx:1/);
		await user.click(
			await within(pane).findByRole("button", { name: "Check new image" }),
		);
		await waitFor(() =>
			expect(api.maintenance.image.check.mutate).toHaveBeenCalledWith({
				ref: "nginx:1",
			}),
		);
		expect(
			await within(pane).findByText(/Scanning the new image/),
		).toBeTruthy();
		// the server now knows the answer
		api.maintenance.vulns.detail.query.mockResolvedValue(
			detail(
				{ kind: "image-fixed", remoteDigest: "sha256:new", checkedAt: NOW },
				{},
				{ kind: "image", ref: "nginx:1", name: "nginx:1", tier: "public" },
			),
		);
		await waitFor(() => expect(watchers.has("c1")).toBe(true));
		// the check's log is in the pane while it runs
		await waitFor(() => expect(tails.has("c1")).toBe(true));
		emitLines("c1", ["Scanning the registry's nginx:1"]);
		expect(
			await within(pane).findByText("Scanning the registry's nginx:1"),
		).toBeTruthy();
		emitJob("c1", "succeeded");
		expect(
			await within(screen.getByTestId("mx-cve-detail")).findByText(
				"The newer image fixes this.",
			),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Update image…" })).toBeTruthy();
	});

	it("a check that fails says so and leaves the button", async () => {
		checkSetup();
		api.maintenance.image.check.mutate.mockResolvedValue({
			jobId: "c2",
			queued: false,
			withDbUpdate: false,
		});
		wrap();
		const { user, pane } = await openFinding(/Open CVE-2026-0001 on nginx:1/);
		await user.click(
			await within(pane).findByRole("button", { name: "Check new image" }),
		);
		await waitFor(() => expect(watchers.has("c2")).toBe(true));
		emitJob("c2", "failed", "the registry did not answer");
		expect(await screen.findByText("The check did not finish")).toBeTruthy();
		expect(screen.getByText(/the registry did not answer/)).toBeTruthy();
		expect(
			await within(pane).findByRole("button", { name: "Check new image" }),
		).toBeTruthy();
	});

	it("a refusal of the server is shown", async () => {
		checkSetup();
		api.maintenance.image.check.mutate.mockRejectedValue(
			new Error("There is no newer version of this image waiting"),
		);
		wrap();
		const { user, pane } = await openFinding(/Open CVE-2026-0001 on nginx:1/);
		await user.click(
			await within(pane).findByRole("button", { name: "Check new image" }),
		);
		expect(await screen.findByText("The check did not start")).toBeTruthy();
		expect(screen.getByText(/no newer version/)).toBeTruthy();
	});

	it("Update image… for a fixed image opens the image update dialog", async () => {
		api.maintenance.vulns.list.query.mockResolvedValue(
			view({
				public: [
					row({
						targetKind: "image",
						targetRef: "nginx:1",
						targetName: "nginx:1",
					}),
				],
			}),
		);
		api.maintenance.vulns.detail.query.mockResolvedValue(
			detail(
				{ kind: "image-fixed", remoteDigest: "sha256:new", checkedAt: NOW },
				{},
				{ kind: "image", ref: "nginx:1", name: "nginx:1", tier: "public" },
			),
		);
		wrap();
		const { user, pane } = await openFinding(/Open CVE-2026-0001 on nginx:1/);
		await user.click(
			await within(pane).findByRole("button", { name: "Update image…" }),
		);
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});
});

describe("Vulnerabilities: ignore", () => {
	it("Ignore asks for a note, sends it, and brings the list up to date", async () => {
		const user = userEvent.setup();
		api.maintenance.vulns.ignore.mutate.mockResolvedValue({ ok: true });
		wrap();
		const lan = within(await screen.findByRole("region", { name: "LAN" }));
		await user.click(lan.getByRole("button", { name: "Ignore" }));
		const dialog = await screen.findByRole("dialog", {
			name: /Ignore finding/,
		});
		await user.type(
			within(dialog).getByLabelText(/Note/),
			"not reachable from outside",
		);
		const before = api.maintenance.vulns.list.query.mock.calls.length;
		await user.click(within(dialog).getByRole("button", { name: "Ignore" }));
		await waitFor(() =>
			expect(api.maintenance.vulns.ignore.mutate).toHaveBeenCalledWith({
				...SEL,
				note: "not reachable from outside",
			}),
		);
		await waitFor(() =>
			expect(
				api.maintenance.vulns.list.query.mock.calls.length,
			).toBeGreaterThan(before),
		);
		expect(
			await screen.findByText("Ignored. Show ignored brings it back."),
		).toBeTruthy();
	});

	it("an empty note is not sent, and a refusal stays in the dialog", async () => {
		const user = userEvent.setup();
		api.maintenance.vulns.ignore.mutate.mockRejectedValueOnce(
			new Error("No such finding"),
		);
		wrap();
		const lan = within(await screen.findByRole("region", { name: "LAN" }));
		await user.click(lan.getByRole("button", { name: "Ignore" }));
		const dialog = await screen.findByRole("dialog", {
			name: /Ignore finding/,
		});
		await user.click(within(dialog).getByRole("button", { name: "Ignore" }));
		await waitFor(() =>
			expect(api.maintenance.vulns.ignore.mutate).toHaveBeenCalledWith(SEL),
		);
		expect(await within(dialog).findByText("No such finding")).toBeTruthy();
	});

	it("Show ignored lists the ignored finding struck through, with Restore", async () => {
		const user = userEvent.setup();
		api.maintenance.vulns.unignore.mutate.mockResolvedValue({ ok: true });
		api.maintenance.vulns.list.query.mockImplementation(
			async (input: { showIgnored: boolean }) =>
				view({
					lan: input.showIgnored
						? [row({ ignored: true, ignoreNote: "not reachable" })]
						: [],
				}),
		);
		wrap();
		await screen.findByText(/Last scan/);
		expect(screen.queryByText("CVE-2026-0001")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Show ignored" }));
		const tr = (await screen.findByTestId(
			"mx-finding-CVE-2026-0001",
		)) as HTMLElement;
		expect(tr.classList.contains("is-ign")).toBe(true);
		await user.click(within(tr).getByRole("button", { name: "Restore" }));
		await waitFor(() =>
			expect(api.maintenance.vulns.unignore.mutate).toHaveBeenCalledWith(SEL),
		);
	});

	it("an ignored finding's pane shows its note and Restore", async () => {
		api.maintenance.vulns.list.query.mockResolvedValue(
			view({ lan: [row({ ignored: true, ignoreNote: "not reachable" })] }),
		);
		api.maintenance.vulns.detail.query.mockResolvedValue(
			detail(
				{ kind: "none", status: "affected" },
				{ ignored: true, ignoreNote: "not reachable" },
			),
		);
		wrap();
		const { pane } = await openFinding();
		const d = within(pane);
		expect(await d.findByText(/Note: not reachable/)).toBeTruthy();
		expect(d.getByRole("button", { name: "Restore" })).toBeTruthy();
		expect(d.queryByRole("button", { name: "Ignore…" })).toBeNull();
	});

	it("Ignore… in the pane opens the same dialog", async () => {
		wrap();
		const { user, pane } = await openFinding();
		await user.click(
			await within(pane).findByRole("button", { name: "Ignore…" }),
		);
		expect(
			await screen.findByRole("dialog", { name: /Ignore finding/ }),
		).toBeTruthy();
	});
});

describe("Vulnerabilities: on a phone", () => {
	it("the finding opens as a bottom sheet instead of a pane", async () => {
		mockViewport(false);
		wrap();
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("button", {
				name: /Open CVE-2026-0001 on neo-host/,
			}),
		);
		const sheet = await screen.findByRole("dialog", { name: "CVE-2026-0001" });
		expect(
			await within(sheet).findByText("Heap overflow in libssl"),
		).toBeTruthy();
		expect(document.querySelector(".mx-vsplit")).toBeNull();
	});
});
