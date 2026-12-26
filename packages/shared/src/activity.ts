import { z } from "zod";
import { BoxId } from "./ids.js";

// The Activity app (docs/superpowers/specs/2026-11-07-activity-monitoring-design.md, lane AC): what uses the host, as
// one series model. CPU is a percent of the whole host (all cores = 100), so rows of one kind add up.

const EpochMs = z.number().int().nonnegative();
const Bytes = z.number().nonnegative();
const Rate = z.number().nonnegative();

/** What a row is about: the host as a whole, a VM (key: its uuid), a container (its name), a Docker stack or compose project (its name), a systemd unit (its name), a mounted disk (its mount point). */
export const ACTIVITY_KINDS = [
	"host",
	"vm",
	"container",
	"stack",
	"unit",
	"disk",
] as const;
export const ActivityKind = z.enum(ACTIVITY_KINDS);
export type ActivityKind = z.infer<typeof ActivityKind>;

/** A series key: printable, no control characters, short. Keys are always bound as SQL parameters, never built into a statement. */
export const ActivityKey = z
	.string()
	.min(1)
	.max(200)
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them
	.regex(/^[^\u0000-\u001f\u007f]+$/);

/** One entity's numbers at one moment (live), with the name to show. */
export const ActivityRow = z.object({
	kind: ActivityKind,
	key: ActivityKey,
	/** What to show: a VM's name, a container's name, a stack's name, a unit's name, a mount point. */
	name: z.string().max(200),
	/** Containers: the stack (or compose project) and the service they belong to. */
	stack: z.string().nullable().default(null),
	service: z.string().nullable().default(null),
	cpuPct: z.number().min(0).max(100),
	memBytes: Bytes,
	ioReadBps: Rate,
	ioWriteBps: Rate,
	netRxBps: Rate,
	netTxBps: Rate,
	/** Disks: used and total bytes. Containers and VMs: the memory limit in `totalBytes` when there is one. */
	usedBytes: Bytes.nullable().default(null),
	totalBytes: Bytes.nullable().default(null),
	/** Processes and tasks in the scope, when the cgroup says. */
	pids: z.number().int().nonnegative().nullable().default(null),
	/** Containers: Docker's state; VMs: the libvirt state name. */
	state: z.string().max(40).nullable().default(null),
});
export type ActivityRow = z.infer<typeof ActivityRow>;

/** Which sources answered in the last round: a false one turns its panels into an explanation. */
export const ActivitySources = z.object({
	cgroups: z.object({
		ok: z.boolean(),
		reason: z.string().nullable(),
	}),
	docker: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
	libvirt: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
	/** Summary of the hardware sources (the per-source detail is `HardwareFacts.sources`). Absent in older snapshots. */
	hardware: z
		.object({ ok: z.boolean(), reason: z.string().nullable() })
		.optional(),
});
export type ActivitySources = z.infer<typeof ActivitySources>;

export const ActivitySnapshot = z.object({
	at: EpochMs,
	hostCpuCount: z.number().int().nonnegative(),
	memTotalBytes: Bytes,
	sources: ActivitySources,
	rows: z.array(ActivityRow),
});
export type ActivitySnapshot = z.infer<typeof ActivitySnapshot>;

export const ActivityLiveEvent = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("snapshot"),
		latest: ActivitySnapshot.nullable(),
	}),
	z.object({ kind: z.literal("delta"), snapshot: ActivitySnapshot }),
]);
export type ActivityLiveEvent = z.infer<typeof ActivityLiveEvent>;

// ---- history ----

export const ACTIVITY_RANGES = ["15m", "1h", "6h", "24h", "7d", "30d"] as const;
export const ActivityRange = z.enum(ACTIVITY_RANGES);
export type ActivityRange = z.infer<typeof ActivityRange>;

export const ActivityPoint = z.object({
	at: EpochMs,
	cpuPct: z.number().min(0).max(100),
	memBytes: Bytes,
	ioReadBps: Rate,
	ioWriteBps: Rate,
	netRxBps: Rate,
	netTxBps: Rate,
	usedBytes: Bytes.nullable(),
	totalBytes: Bytes.nullable(),
});
export type ActivityPoint = z.infer<typeof ActivityPoint>;

export const ActivityHistoryInput = z.object({
	kind: ActivityKind,
	key: ActivityKey,
	range: ActivityRange,
});
export type ActivityHistoryInput = z.infer<typeof ActivityHistoryInput>;

/** Many series of one kind over a short range, for the sparklines of a table. */
export const ActivitySeriesInput = z.object({
	kind: z.enum(["vm", "container", "stack", "unit"]),
	range: z.enum(["15m", "1h", "6h"]),
});
export type ActivitySeriesInput = z.infer<typeof ActivitySeriesInput>;

export const ActivitySeries = z.object({
	kind: ActivityKind,
	key: ActivityKey,
	points: z.array(ActivityPoint),
});
export type ActivitySeries = z.infer<typeof ActivitySeries>;

// ---- system facts ----

export const DiskForecast = z.object({
	/** Bytes per day the disk has been filling (negative: emptying). */
	bytesPerDay: z.number(),
	/** UTC epoch ms the disk is predicted to be full, or null. */
	fullAt: EpochMs.nullable(),
	/** Why there is no date: too little history, or the disk is not filling. */
	reason: z.enum(["none", "short-history", "not-filling"]),
	basedOnHours: z.number().nonnegative(),
});
export type DiskForecast = z.infer<typeof DiskForecast>;

export const DiskFact = z.object({
	mount: z.string(),
	fstype: z.string(),
	totalBytes: Bytes,
	usedBytes: Bytes,
	forecast: DiskForecast,
});
export type DiskFact = z.infer<typeof DiskFact>;

export const PressureFact = z.object({
	/** Share of the last 10 seconds some task waited (percent), or null when the kernel has no pressure files. */
	cpu: z.number().nullable(),
	memory: z.number().nullable(),
	io: z.number().nullable(),
});
export type PressureFact = z.infer<typeof PressureFact>;

export const SensorFact = z.object({
	chip: z.string(),
	label: z.string(),
	kind: z.enum(["temp", "fan"]),
	/** Celsius or rpm. */
	value: z.number(),
	/** Celsius; a temperature sensor may carry its own warning level. */
	high: z.number().nullable(),
});
export type SensorFact = z.infer<typeof SensorFact>;

export const FailedUnit = z.object({
	unit: z.string(),
	description: z.string(),
});
export type FailedUnit = z.infer<typeof FailedUnit>;

export const SystemFacts = z.object({
	at: EpochMs,
	cpuCount: z.number().int().nonnegative(),
	load: z.object({ one: z.number(), five: z.number(), fifteen: z.number() }),
	memory: z.object({ totalBytes: Bytes, usedBytes: Bytes }),
	swap: z.object({ totalBytes: Bytes, usedBytes: Bytes }),
	pressure: PressureFact,
	uptimeSeconds: z.number().nonnegative(),
	disks: z.array(DiskFact),
	sensors: z.array(SensorFact),
	failedUnits: z.object({
		/** false: systemctl could not be asked, so the list means nothing. */
		known: z.boolean(),
		units: z.array(FailedUnit),
	}),
});
export type SystemFacts = z.infer<typeof SystemFacts>;

// ---- events ----

export const ACTIVITY_EVENT_KINDS = [
	"deploy",
	"container",
	"vm",
	"backup",
	"upgrade",
	"outage",
	"other",
] as const;
export const ActivityEventKind = z.enum(ACTIVITY_EVENT_KINDS);
export type ActivityEventKind = z.infer<typeof ActivityEventKind>;

export const ActivityEventSeverity = z.enum(["info", "warn", "error"]);
export type ActivityEventSeverity = z.infer<typeof ActivityEventSeverity>;

const EventFields = z.object({
	at: EpochMs,
	kind: ActivityEventKind,
	severity: ActivityEventSeverity.default("info"),
	title: z.string().min(1).max(160),
	detail: z.string().max(400).nullable().default(null),
	/** The entity the event is about, so a stack or machine page can show its own strip. */
	subjectKind: ActivityKind.nullable().default(null),
	subjectKey: ActivityKey.nullable().default(null),
	/** Who pushed it (`stacks`, `backups`, `docker`, `libvirt`, `connectivity`). */
	source: z.string().min(1).max(40),
	/** The same key twice is one event: a source that polls can push every round. */
	dedupeKey: z.string().min(1).max(200).nullable().default(null),
});

/** What a module pushes into the events registry (`apps/server/src/activity/events.ts`). Text is one plain line. */
export const ActivityEventInput = EventFields;
export type ActivityEventInput = z.input<typeof EventFields>;

export const ActivityEvent = EventFields.omit({ dedupeKey: true }).extend({
	id: z.number().int().nonnegative(),
});
export type ActivityEvent = z.infer<typeof ActivityEvent>;

export const ActivityEventsInput = z.object({
	/** Only events at or after this time (UTC epoch ms). */
	since: EpochMs.optional(),
	limit: z.number().int().min(1).max(200).default(50),
	subjectKind: ActivityKind.optional(),
	subjectKey: ActivityKey.optional(),
});
export type ActivityEventsInput = z.input<typeof ActivityEventsInput>;

// ---- which computer a read is about ----

/**
 * Every read of the Activity app takes `box`: a second box's id, or `local` (this server) when it is left out. An id there
 * is no box of answers NOT_FOUND.
 */
export const ActivityForBox = { box: BoxId.default("local") };
export const ActivityBoxInput = z.strictObject(ActivityForBox);
export type ActivityBoxInput = z.input<typeof ActivityBoxInput>;

export const ActivityHistoryQuery = ActivityHistoryInput.extend(ActivityForBox);
export type ActivityHistoryQuery = z.input<typeof ActivityHistoryQuery>;

export const ActivitySeriesQuery = ActivitySeriesInput.extend(ActivityForBox);
export type ActivitySeriesQuery = z.input<typeof ActivitySeriesQuery>;

/** Events are about the panel: with a box the answer is empty. */
export const ActivityEventsQuery = ActivityEventsInput.extend(ActivityForBox);
export type ActivityEventsQuery = z.input<typeof ActivityEventsQuery>;
