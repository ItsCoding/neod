import { z } from "zod";
import { ClockTime, Weekday } from "./backups.js";
import { MaintenanceTargetKind } from "./maintenance.js";
import { EpochMs } from "./terminal.js";

// Changelog risk reports of the Maintenance app (docs/superpowers/specs/2026-11-22-maintenance-design.md, section 7): one report
// per group of waiting updates (the host, a VM, an image, neo), written by one model call over the collected release notes.

/** The caps the spec fixes (global constraints of the plan). Text read from outside is cut to these before it is used. */
export const CHANGELOG_LIMITS = {
	/** Per package, per group and per image: bytes of collected changelog text. */
	packageBytes: 64 * 1024,
	groupBytes: 256 * 1024,
	imageBytes: 128 * 1024,
	summaryChars: 600,
	breaking: 8,
	actions: 8,
	sources: 10,
	/** One breaking change or action. */
	itemChars: 400,
	sourceNoteChars: 200,
	urlChars: 500,
	/** Web tool uses the model call may make (per request; the call continues at most 4 times after a pause). */
	maxWebSearches: 3,
	maxWebFetches: 5,
	maxContinuations: 4,
} as const;

/** `unknown` is for a report that has no verdict: no versions to compare, an incomplete or a failed run. */
export const ChangelogRisk = z.enum(["none", "low", "medium", "high"]);
export type ChangelogRisk = z.infer<typeof ChangelogRisk>;
export const ChangelogVerdict = z.enum([
	"none",
	"low",
	"medium",
	"high",
	"unknown",
]);
export type ChangelogVerdict = z.infer<typeof ChangelogVerdict>;

/** ok: a verdict from the model; incomplete: the model call ended without one; failed: nothing could be collected or called; no-versions: only a digest changed. */
export const ChangelogStatus = z.enum([
	"ok",
	"incomplete",
	"failed",
	"no-versions",
]);
export type ChangelogStatus = z.infer<typeof ChangelogStatus>;

/** A link in a report. Only https is kept, and it is only ever rendered as a plain anchor. */
export const ChangelogSource = z.object({
	url: z
		.string()
		.max(CHANGELOG_LIMITS.urlChars)
		.regex(/^https:\/\/[^\s]+$/),
	note: z.string().max(CHANGELOG_LIMITS.sourceNoteChars),
});
export type ChangelogSource = z.infer<typeof ChangelogSource>;

/** What the model's `submit_report` tool call must say (spec 7.3). */
export const ChangelogReportBody = z.object({
	risk: ChangelogRisk,
	summary: z.string().max(CHANGELOG_LIMITS.summaryChars),
	breaking: z
		.array(z.string().max(CHANGELOG_LIMITS.itemChars))
		.max(CHANGELOG_LIMITS.breaking),
	actions: z
		.array(z.string().max(CHANGELOG_LIMITS.itemChars))
		.max(CHANGELOG_LIMITS.actions),
	sources: z.array(ChangelogSource).max(CHANGELOG_LIMITS.sources),
});
export type ChangelogReportBody = z.infer<typeof ChangelogReportBody>;

/** What was read for a report: the footer's "Read 3 changelogs", and the notes of sources that were skipped. */
export const ChangelogRead = z.object({
	items: z.number().int().nonnegative(),
	bytes: z.number().int().nonnegative(),
	notes: z.array(z.string().max(300)).max(20),
});
export type ChangelogRead = z.infer<typeof ChangelogRead>;

export const ChangelogReport = z.object({
	id: z.string().max(60),
	targetKind: MaintenanceTargetKind,
	targetRef: z.string().max(300),
	/** The name shown (the machine's name, the image reference); kept so the report outlives its target. */
	title: z.string().max(300),
	updateHash: z.string().max(64),
	status: ChangelogStatus,
	risk: ChangelogVerdict,
	/** The model's summary; for a report that is not `ok` the reason in plain words. */
	summary: z.string().max(CHANGELOG_LIMITS.summaryChars + 200),
	breaking: z
		.array(z.string().max(CHANGELOG_LIMITS.itemChars))
		.max(CHANGELOG_LIMITS.breaking),
	actions: z
		.array(z.string().max(CHANGELOG_LIMITS.itemChars))
		.max(CHANGELOG_LIMITS.actions),
	sources: z.array(ChangelogSource).max(CHANGELOG_LIMITS.sources),
	read: ChangelogRead,
	model: z.string().max(80).nullable(),
	inputTokens: z.number().int().nonnegative(),
	outputTokens: z.number().int().nonnegative(),
	webSearches: z.number().int().nonnegative(),
	webFetches: z.number().int().nonnegative(),
	costMicros: z.number().int().nonnegative(),
	createdAt: EpochMs,
	jobId: z.string().max(40).nullable(),
});
export type ChangelogReport = z.infer<typeof ChangelogReport>;

/** One group of waiting updates and the report that covers its current update set, if there is one. */
export const ChangelogGroupView = z.object({
	kind: MaintenanceTargetKind,
	ref: z.string().max(300),
	name: z.string().max(300),
	/** "12 Debian packages", "v1.120.2 to v1.124.0", "digest only". */
	title: z.string().max(300),
	updateHash: z.string().max(64),
	current: z
		.object({
			id: z.string().max(60),
			risk: ChangelogVerdict,
			status: ChangelogStatus,
			createdAt: EpochMs,
		})
		.nullable(),
});
export type ChangelogGroupView = z.infer<typeof ChangelogGroupView>;

export const ChangelogGroupRef = z.strictObject({
	kind: MaintenanceTargetKind,
	ref: z.string().min(1).max(300),
	/** Make a new report although one exists for the current update set ("Run again"). */
	force: z.boolean().optional(),
});
export type ChangelogGroupRef = z.infer<typeof ChangelogGroupRef>;

/** The groups a run covers: `pending` is every group without a report for its current update set. */
export const ChangelogGroups = z.union([
	z.literal("pending"),
	z.array(ChangelogGroupRef).min(1).max(100),
]);
export type ChangelogGroups = z.infer<typeof ChangelogGroups>;

export const ChangelogRunInput = z.strictObject({ groups: ChangelogGroups });
export type ChangelogRunInput = z.infer<typeof ChangelogRunInput>;

export const ChangelogGetInput = z.strictObject({
	id: z.string().min(1).max(60),
});
export type ChangelogGetInput = z.infer<typeof ChangelogGetInput>;

export const ChangelogEstimate = z.object({
	groups: z.number().int().nonnegative(),
	/** Groups that need no model call (only a digest changed). */
	withoutModel: z.number().int().nonnegative(),
	/** Collected text, in bytes. */
	textBytes: z.number().int().nonnegative(),
	micros: z.number().int().nonnegative(),
	model: z.string().max(80),
	/** Searches the estimate allows for. */
	searches: z.number().int().nonnegative(),
});
export type ChangelogEstimate = z.infer<typeof ChangelogEstimate>;

export const ChangelogSchedule = z.strictObject({
	enabled: z.boolean(),
	weekday: Weekday,
	time: ClockTime,
});
export type ChangelogSchedule = z.infer<typeof ChangelogSchedule>;
export const DEFAULT_CHANGELOG_SCHEDULE: ChangelogSchedule = {
	enabled: true,
	weekday: "sun",
	time: "06:00",
};

/** What the Changelogs tab shows above the list. */
export const ChangelogStatusView = z.object({
	/** Without the Assistant's API key there is nothing to run. */
	keyAvailable: z.boolean(),
	model: z.string().max(80),
	schedule: ChangelogSchedule,
	/** The next planned run (host clock); null when the schedule is off. */
	nextRunAt: EpochMs.nullable(),
	running: z.object({ jobId: z.string().max(40) }).nullable(),
	/** Maintenance model calls this month, in micro-dollars. */
	monthMicros: z.number().int().nonnegative(),
});
export type ChangelogStatusView = z.infer<typeof ChangelogStatusView>;
