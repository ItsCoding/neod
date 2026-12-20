import type {
	BackupItemView,
	BackupRunView,
	BackupsSummary,
	RestorePointView,
	StripCell,
} from "@neo/shared";

/** Fixtures of the Backups app tests: one item, run, point and summary with the fields a test does not care about filled in. */

const NO_STRIP: StripCell[] = Array.from({ length: 28 }, () => "none");

export const strip = (cells: Partial<Record<number, StripCell>>): StripCell[] =>
	NO_STRIP.map((cell, day) => cells[day] ?? cell);

export const NOW = Date.UTC(2026, 11, 15, 12, 0);

export const item = (over: Partial<BackupItemView> = {}): BackupItemView => ({
	id: "stack-s1",
	kind: "stack",
	name: "immich",
	group: "stacks",
	state: "protected",
	running: false,
	enabled: true,
	schedule: {
		mode: "defaults",
		at: "03:30",
		days: [],
		retention: { daily: 7, weekly: 4, monthly: 6 },
	},
	nextRunAt: NOW + 15 * 3_600_000,
	newest: { at: NOW - 9 * 3_600_000, bytes: 4_000_000_000, addedBytes: 20_000 },
	repoBytes: null,
	repoBytesAt: null,
	strip: strip({ 27: "done", 26: "done" }),
	links: {},
	...over,
});

export const run = (over: Partial<BackupRunView> = {}): BackupRunView => ({
	id: "run-1",
	itemId: "stack-s1",
	kind: "backup",
	trigger: "scheduled",
	startedAt: NOW - 9 * 3_600_000,
	finishedAt: NOW - 9 * 3_600_000 + 60_000,
	result: "succeeded",
	bytes: 4_000_000_000,
	addedBytes: 20_000,
	keptBytes: null,
	snapshotId: "abcd1234",
	consistency: null,
	verifiedAt: null,
	error: null,
	pruned: false,
	jobId: null,
	...over,
});

export const point = (
	over: Partial<RestorePointView> = {},
): RestorePointView => ({
	pointId: "abcd1234",
	at: NOW - 9 * 3_600_000,
	bytes: 4_000_000_000,
	consistency: null,
	verifiedAt: null,
	snapshotId: "abcd1234",
	folder: null,
	...over,
});

export const summary = (
	over: Partial<BackupsSummary> = {},
): BackupsSummary => ({
	counts: {
		protected: 1,
		incomplete: 0,
		overdue: 0,
		failed: 0,
		never: 0,
		off: 0,
		signin: 0,
	},
	running: 0,
	nextRun: { at: NOW + 15 * 3_600_000, itemCount: 1 },
	repository: {
		state: "ready",
		share: "media",
		folder: "neo-backups",
		bytes: 1_000_000,
		snapshots: 3,
		lastCheckAt: null,
		lastCheckOk: null,
	},
	lastFailure: null,
	lastSuccess: null,
	...over,
});
