// What the native Maintenance tests feed the mocked `maintenance.*`, `updates.apt.*` and `docker.images.*` procedures with.
import type {
	AptCheckResult,
	AptRun,
	AptStatusView,
	ChangelogReport,
	ImageInfo,
	JobView,
	OverviewRow,
	VulnDetailView,
	VulnListRow,
	VulnListView,
	VulnScanStatus,
} from "@neo/shared";

export const NOW = Date.now();
export const VM_ID = "11111111-1111-4111-8111-111111111111";
export const STOPPED_ID = "22222222-2222-4222-8222-222222222222";
export const WIN_ID = "33333333-3333-4333-8333-333333333333";

export const pkg = (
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

export const CHECK: AptCheckResult = {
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

export const status = (over: Partial<AptStatusView> = {}): AptStatusView => ({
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

export const run = (over: Partial<AptRun> = {}): AptRun => ({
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

export const job = (over: Partial<JobView> = {}): JobView => ({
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

export const image = (over: Partial<ImageInfo> = {}): ImageInfo => ({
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

export const HOST_ROW: OverviewRow = {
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

export const VM_ROW: OverviewRow = {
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

export const IMAGE_ROW: OverviewRow = {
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

export const NEO_ROW: OverviewRow = {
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

/** A VM that cannot be looked into until it is enrolled for terminal access. */
export const ENROL_ROW: OverviewRow = {
	kind: "vm",
	ref: STOPPED_ID,
	name: "haos",
	summary: "Not covered: no terminal access",
	state: "not-covered",
	exposure: null,
	updates: null,
	reason: "no terminal access",
	action: "enrol",
};

/** A VM that is stopped. */
export const STOPPED_ROW: OverviewRow = {
	kind: "vm",
	ref: WIN_ID,
	name: "testvm",
	summary: "Not covered: the machine is stopped",
	state: "not-covered",
	exposure: null,
	updates: null,
	reason: "the machine is stopped",
	action: "start",
};

// ---- findings and changelog reports ------------------------------------------------------------------------------

export const finding = (over: Partial<VulnListRow> = {}): VulnListRow => ({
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

/** Findings in the five tiers (`rows` by tier name). */
export const findingsView = (
	rows: Partial<Record<string, VulnListRow[]>> = {},
): VulnListView => ({
	groups: (
		["public", "public-access", "lan", "tailnet", "internal"] as const
	).map((tier) => ({ tier, rows: rows[tier] ?? [] })),
	fixedSince: [],
});

export const scanStatus = (
	over: Partial<VulnScanStatus> = {},
): VulnScanStatus => ({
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
	findings: 2,
	targets: 2,
	...over,
});

export const cveDetail = (cve = "CVE-2026-0001"): VulnDetailView => ({
	cve,
	severity: "critical",
	detail: {
		cve,
		title: "Heap overflow in libssl",
		description: "A crafted certificate overflows a heap buffer.",
		cvssScore: 9.8,
		cvssVector: "CVSS:3.1/AV:N/AC:L",
		publishedAt: Date.UTC(2026, 9, 3),
		primaryUrl: `https://nvd.nist.gov/vuln/detail/${cve}`,
		references: [],
		updatedAt: NOW,
	},
	target: { kind: "host", ref: "host", name: "neo-host", tier: "lan" },
	affected: [
		{
			pkg: "libssl3t64",
			installed: "3.0.1-1",
			fixed: "3.0.2-1",
			status: "fixed",
			severity: "critical",
		},
	],
	fix: {
		kind: "apt-waiting",
		fixedIn: "3.0.2-1",
		candidate: "3.0.2-1",
		waiting: 1,
		restarts: null,
	},
	ignored: false,
	ignoreNote: null,
	alsoOn: [],
	firstSeen: NOW - 86_400_000,
	lastSeen: NOW,
});

export const report = (
	over: Partial<ChangelogReport> = {},
): ChangelogReport => ({
	id: "r1",
	targetKind: "vm",
	targetRef: VM_ID,
	title: "dev: 2 Debian packages",
	updateHash: "a".repeat(64),
	status: "ok",
	risk: "high",
	summary: "The kernel needs a reboot.",
	breaking: ["The reboot stops running machines."],
	actions: ["Install in the window.", "Reboot."],
	sources: [{ url: "https://example.org/notes", note: "release notes" }],
	read: { items: 3, bytes: 4096, notes: [] },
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

/** The newer of two reports: the host's, low risk. */
export const NEW_REPORT = report({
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

export const changelogStatus = (over: Record<string, unknown> = {}) => ({
	keyAvailable: true,
	model: "claude-sonnet-5-5",
	schedule: { enabled: true, weekday: "sun", time: "06:00" },
	nextRunAt: Date.now() + 3 * 86_400_000,
	running: null,
	monthMicros: 0,
	...over,
});
