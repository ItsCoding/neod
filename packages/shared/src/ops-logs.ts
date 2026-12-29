import { z } from "zod";
import { AUDIT_CATEGORY_IDS } from "./audit.js";
import { BoxId } from "./ids.js";
import { JournalReadArgs } from "./journal.js";
import { EpochMs } from "./terminal.js";

// Settings > Logs, between the server and the page: the system's log of a computer, and the list of who did what in neod.

/** What the page asks: a computer, and what of its log (`journal.ts`). */
export const OpsJournalReadInput = z.strictObject({
	box: BoxId,
	read: JournalReadArgs,
});
export type OpsJournalReadInput = z.infer<typeof OpsJournalReadInput>;

// ---- who did what ----

export const AUDIT_PAGE_ROWS = 100;
/** A count stops here: "more than 10,000". */
export const AUDIT_COUNT_MAX = 10_000;
export const AUDIT_EXPORT_ROWS = 20_000;
export const AUDIT_EXPORT_BYTES = 8 * 1024 * 1024;
export const AUDIT_SEARCH_CHARS = 100;

export const AuditWho = z.enum(["owner", "token", "assistant", "neod"]);
export type AuditWho = z.infer<typeof AuditWho>;

export const AuditFilter = z.strictObject({
	since: EpochMs.optional(),
	until: EpochMs.optional(),
	/** None, or none given: all of them. */
	categories: z.array(z.enum(AUDIT_CATEGORY_IDS)).max(20).optional(),
	who: AuditWho.optional(),
	/** Only what failed or was refused. */
	failures: z.boolean().optional(),
	/** The computer it was about. */
	box: BoxId.optional(),
	/** Plain text in the action, the target or the address. */
	search: z.string().min(1).max(AUDIT_SEARCH_CHARS).optional(),
});
export type AuditFilter = z.infer<typeof AuditFilter>;

export const AuditListInput = z.strictObject({
	filter: AuditFilter,
	/** `id` of the last row of the page before. */
	beforeId: z.number().int().positive().optional(),
});
export type AuditListInput = z.infer<typeof AuditListInput>;

export const AuditEntryView = z.strictObject({
	id: z.number().int(),
	at: EpochMs,
	category: z.enum(AUDIT_CATEGORY_IDS),
	/** True: this network does not see the app it was in. Nothing but the time and the category is given then. */
	hidden: z.boolean(),
	who: AuditWho.nullable(),
	/** The name of an API token; whoever else it was, when it is none of `who`. */
	name: z.string().nullable(),
	action: z.string().nullable(),
	target: z.string().nullable(),
	ip: z.string().nullable(),
	network: z.enum(["lan", "tailscale", "internet"]).nullable(),
	box: BoxId.nullable(),
	failed: z.boolean(),
	/** The extras, as JSON text. */
	detail: z.string().nullable(),
});
export type AuditEntryView = z.infer<typeof AuditEntryView>;

export const AuditPage = z.strictObject({
	/** Newest first. */
	entries: z.array(AuditEntryView).max(AUDIT_PAGE_ROWS),
	more: z.boolean(),
});
export type AuditPage = z.infer<typeof AuditPage>;

export const AuditCount = z.strictObject({
	count: z.number().int().nonnegative(),
	/** There are more than were counted. */
	more: z.boolean(),
});
export type AuditCount = z.infer<typeof AuditCount>;

export const AuditExportInput = z.strictObject({
	filter: AuditFilter,
	format: z.enum(["csv", "jsonl"]),
});
export type AuditExportInput = z.infer<typeof AuditExportInput>;

export const AuditExport = z.strictObject({
	filename: z.string(),
	text: z.string(),
	rows: z.number().int().nonnegative(),
	/** Older entries that match are not in it: too many, or too large. */
	more: z.boolean(),
	/** Entries of apps this network does not see, which are not in it. */
	left: z.number().int().nonnegative(),
});
export type AuditExport = z.infer<typeof AuditExport>;

export const AUDIT_KEEP_DAYS = [90, 365, 730, 1825] as const;
export const AuditRetention = z.strictObject({
	days: z.union([
		z.literal(90),
		z.literal(365),
		z.literal(730),
		z.literal(1825),
	]),
});
export type AuditRetention = z.infer<typeof AuditRetention>;

export const AuditKept = AuditRetention.extend({
	/** When entries are deleted for the first time; null once that has been. */
	from: EpochMs.nullable(),
	/** How many go then. */
	due: z.number().int().min(0),
});
export type AuditKept = z.infer<typeof AuditKept>;
