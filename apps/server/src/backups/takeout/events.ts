import {
	RefusalReason,
	TakeoutCounts,
	TakeoutErrorCode,
	TakeoutIcloudStatus,
	TakeoutPlanCounts,
	TakeoutSurvey,
} from "@neo/shared";
import { z } from "zod";

// What the worker says, one JSON object per line (`apps/server/takeout/report.py`), and the result file it leaves in `/job`.
// `tests/takeout-worker/events.jsonl` and `result-import.json` hold what the worker's own tests wrote; the test next to this
// file reads both. Nothing here carries a name from the owner's folder: the job never parses archive bytes, only these.

const Count = z.number().int().nonnegative();

/** A code or reason this build does not know is shown as something unexpected. */
const Code = z
	.string()
	.transform((code) => TakeoutErrorCode.catch("internal").parse(code));
const Reason = z
	.string()
	.transform((reason) => RefusalReason.catch("name").parse(reason));

/** A line longer than this is not read at all (the worker keeps its own to 64 KiB). */
export const MAX_EVENT_LINE = 64 * 1024;

export const WorkerEvent = z.discriminatedUnion("event", [
	z.object({ event: z.literal("stage"), name: z.string().max(40) }),
	z.object({
		event: z.literal("progress"),
		done: Count,
		total: Count.nullable(),
		bytes: Count,
		part: Count.nullable(),
		parts: Count.nullable(),
		refused: Count,
	}),
	z.object({
		event: z.literal("count"),
		name: z.string().max(40),
		value: Count,
	}),
	z.object({ event: z.literal("refused"), reason: Reason }),
	z.object({
		event: z.literal("warning"),
		code: z.string().max(40),
		count: Count.optional(),
		part: Count.optional(),
		limit: Count.optional(),
	}),
	z.object({ event: z.literal("log"), message: z.string().max(1000) }),
	z.object({
		event: z.literal("archive"),
		id: z.string().regex(/^[0-9a-f]{20}$/),
	}),
	z.object({
		event: z.literal("error"),
		code: Code,
		detail: z.string().max(1000),
	}),
	z.object({
		event: z.literal("done"),
		result: z.string().max(100).optional(),
	}),
]);
export type WorkerEvent = z.infer<typeof WorkerEvent>;

/** The event of a line of the worker's output; null for anything else (a traceback, a library's warning, an unknown event). */
export function parseEvent(line: string): WorkerEvent | null {
	if (!line.startsWith("{") || line.length > MAX_EVENT_LINE) return null;
	try {
		const parsed = WorkerEvent.safeParse(JSON.parse(line));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** What the audit says of itself: in the result of an import and of an audit run. */
export const AuditResult = z.object({
	icloud: TakeoutIcloudStatus,
	copying: z.boolean(),
	zoneFallback: z.boolean(),
});
export type AuditResult = z.infer<typeof AuditResult>;

/** `result.json` of an audit run. */
export const AuditRunResult = z.object({
	audit: AuditResult,
	counts: TakeoutCounts,
	seconds: Count,
});
export type AuditRunResult = z.infer<typeof AuditRunResult>;

/** `result.json` of a survey is a `TakeoutSurvey`; of an import this. The names in it are the panel's only. */
export const ImportResult = z.object({
	audit: AuditResult,
	survey: TakeoutSurvey,
	counts: TakeoutCounts,
	partsRead: Count,
	damagedParts: Count,
	incompleteParts: Count,
	seconds: Count,
	archiveId: z.string().regex(/^[0-9a-f]{20}$/),
});
export type ImportResult = z.infer<typeof ImportResult>;

/** The biggest result file read: 10,000 parts of a few hundred bytes. */
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;

// ---- the repair (M3) ----

const PlanId = z.string().regex(/^[0-9a-f]{20}$/);
const Tally = z.record(z.string().max(40), Count);

/** `result.json` of `plan`: what the preview holds. Counts only. */
export const PlanRunResult = z.object({
	planId: PlanId,
	digest: z.string().regex(/^[0-9a-f]{64}$/),
	rows: Count,
	counts: TakeoutPlanCounts,
	auditAt: Count,
	seconds: Count,
});
export type PlanRunResult = z.infer<typeof PlanRunResult>;

/** `result.json` of `apply-files`. */
export const ApplyFilesResult = z.object({
	applyId: PlanId,
	planned: Count,
	total: Count,
	unchanged: Count,
	written: Count,
	links: Count,
	copies: Count,
	bytes: Count,
	skipped: Tally,
	seconds: Count,
});
export type ApplyFilesResult = z.infer<typeof ApplyFilesResult>;

/** `result.json` of `undo-files`. */
export const UndoFilesResult = z.object({
	applyId: PlanId,
	restored: Count,
	already: Count,
	left: Count,
	damaged: Count,
	restored_overrides: Count.default(0),
	journalDamaged: z.boolean(),
	/** The files are taken back but Immich still holds what neo set there: the repair is not undone yet. */
	immichPending: z.boolean().default(false),
	seconds: Count,
});
export type UndoFilesResult = z.infer<typeof UndoFilesResult>;

/** `result.json` of `duplicates`: what Immich says (`check`), the stacks made (`stack`) or taken apart (`unstack`). */
export const DuplicatesCheckResult = z.object({
	files: Count,
	have: Count,
	neo: Count,
	other: Count,
	unclassified: Count,
	duplicateGroups: Count.nullable(),
	duplicateAssets: Count.nullable(),
	seconds: Count,
});
export type DuplicatesCheckResult = z.infer<typeof DuplicatesCheckResult>;

export const DuplicatesStackResult = z.object({
	groups: Count,
	stacked: Count,
	assets: Count,
	alreadyStacked: Count,
	notInImmich: Count,
	tooMany: Count,
	refused: Count,
	/** Groups left alone because nothing said whether the photos are in a stack already. */
	undecided: Count,
	seconds: Count,
});
export type DuplicatesStackResult = z.infer<typeof DuplicatesStackResult>;

export const DuplicatesUnstackResult = z.object({
	unstacked: Count,
	left: Count,
	gone: Count,
	already: Count,
	/** Stacks neo could not tell whether it made: the run is not marked taken apart while there are any. */
	unknown: Count,
	journalDamaged: z.boolean(),
	seconds: Count,
});
export type DuplicatesUnstackResult = z.infer<typeof DuplicatesUnstackResult>;

/** `result.json` of `close`. */
export const CloseResult = z.object({
	applyId: PlanId,
	/** False: the repair was taken back or closed already. */
	closed: z.boolean(),
	seconds: Count,
});
export type CloseResult = z.infer<typeof CloseResult>;

/** `result.json` of `immich`. */
export const ImmichApplyResult = z.object({
	rows: Count,
	refreshed: Count,
	favourites: Count,
	albumsMade: Count,
	albumed: Count,
	archived: Count,
	applied: Count,
	pending: Count,
	notImported: Count,
	seconds: Count,
});
export type ImmichApplyResult = z.infer<typeof ImmichApplyResult>;

/** `result.json` of `immich-undo`. */
export const ImmichUndoResult = z.object({
	applyId: PlanId,
	unfavourited: Count,
	removed: Count,
	albumsDeleted: Count,
	restored: Count,
	refreshed: Count,
	left: Count,
	/** Assets the owner deleted from Immich since: nothing of neo's is left on them. */
	gone: Count.default(0),
	journalDamaged: z.boolean(),
	seconds: Count,
});
export type ImmichUndoResult = z.infer<typeof ImmichUndoResult>;
