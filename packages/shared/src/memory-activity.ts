import { z } from "zod";
import {
	MemoryAnswer,
	MemoryId,
	MemoryLocalId,
	MemoryTitle,
} from "./memory.js";

// Memory: what a computer reports about its work besides the conversation (tokens, limits, cost, commits, pull requests), and the
// token sums of folders answered No. Every object is strict: a field neod does not know is refused, so nothing more than what
// stands here can arrive. All times are ms since the epoch.

export const MEMORY_ACTIVITY_MAX = 500;
/** The most rows of one delivery of counts. */
export const MEMORY_COUNT_ROWS_MAX = 200;
export const MEMORY_HOUR_MS = 3_600_000;

/** The secret-store name of the key a project's subjects, titles and notes are sealed with; null: notes of no project. */
export const memoryActivityKeyName = (projectId: string | null) =>
	`memory/activity/${projectId ?? "everywhere"}`;

const At = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();

export const MemoryLimitWindow = z.enum([
	"five_hour",
	"seven_day",
	"spend_limit",
]);
export type MemoryLimitWindow = z.infer<typeof MemoryLimitWindow>;

export const MemoryModel = z.string().regex(/^[A-Za-z0-9._:@/[\]-]{1,120}$/);
/** What a folder answered No may name: a Claude model, or nothing that says more. A gateway's own model name could. */
export const MemoryCountModel = z
	.string()
	.max(80)
	.regex(/^(other|claude-[a-z0-9-]+(\[1m\])?)$/);
export const MemoryBranch = z
	.string()
	.max(200)
	.regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u);

export const MemoryPrAction = z.enum([
	"created",
	"edited",
	"merged",
	"commented",
	"closed",
	"reopened",
	"ready",
	"draft",
]);
export type MemoryPrAction = z.infer<typeof MemoryPrAction>;

export const MemoryActivityUsage = z.strictObject({
	type: z.literal("usage"),
	/** `turn:agent|main:index`: one request, so that a second delivery is known. */
	key: z.string().min(1).max(200),
	at: At,
	model: MemoryModel,
	/** A subagent's request. */
	agent: z.boolean(),
	input: Count,
	output: Count,
	cacheRead: Count,
	cacheWrite: Count,
	/** The estimated cost of the whole session so far, as Claude Code gives it. */
	costTotal: z.number().min(0).max(1e6).optional(),
});
export const MemoryActivityLimit = z.strictObject({
	type: z.literal("limit"),
	at: At,
	window: MemoryLimitWindow,
	percent: z.number().min(0).max(1000),
	resetsAt: At.optional(),
	/** The first 16 hex digits of the SHA-256 of the account's id; "" where it is not known. */
	account: z.string().regex(/^([0-9a-f]{16})?$/),
});
export const MemoryActivityCommit = z.strictObject({
	type: z.literal("commit"),
	at: At,
	sha: z.string().regex(/^[0-9a-f]{40}$/),
	branch: MemoryBranch.optional(),
	added: Count,
	removed: Count,
	files: Count,
	subject: MemoryTitle.optional(),
	byClaude: z.boolean(),
});
export const MemoryActivityPr = z.strictObject({
	type: z.literal("pr"),
	at: At,
	number: z.number().int().positive(),
	action: MemoryPrAction,
	url: z
		.url({ protocol: /^https$/ })
		.max(500)
		.optional(),
});
export const MemoryActivityEvent = z.discriminatedUnion("type", [
	MemoryActivityUsage,
	MemoryActivityLimit,
	MemoryActivityCommit,
	MemoryActivityPr,
]);
export type MemoryActivityEvent = z.infer<typeof MemoryActivityEvent>;

export const MemoryActivityRequest = z.strictObject({
	v: z.literal(1),
	localId: MemoryLocalId,
	session: MemoryId,
	events: z.array(MemoryActivityEvent).min(1).max(MEMORY_ACTIVITY_MAX),
});
export type MemoryActivityRequest = z.infer<typeof MemoryActivityRequest>;

export const MemoryActivityReply = z.union([
	z.strictObject({ stored: Count, known: Count }),
	z.strictObject({ stop: z.literal(true), answer: MemoryAnswer.nullable() }),
]);
export type MemoryActivityReply = z.infer<typeof MemoryActivityReply>;

export const MemoryCountRow = z.strictObject({
	/** The start of the hour the requests were made in. */
	hour: At.multipleOf(MEMORY_HOUR_MS),
	model: MemoryCountModel,
	input: Count,
	output: Count,
	cacheRead: Count,
	cacheWrite: Count,
});
export type MemoryCountRow = z.infer<typeof MemoryCountRow>;

export const MemoryCountsRequest = z.strictObject({
	v: z.literal(1),
	/** A fresh random id of this delivery, only against counting it twice. */
	batch: z.uuid(),
	hours: z.array(MemoryCountRow).min(1).max(MEMORY_COUNT_ROWS_MAX),
});
export type MemoryCountsRequest = z.infer<typeof MemoryCountsRequest>;

export const MemoryCountsReply = z.union([
	z.strictObject({ stored: z.literal(true) }),
	z.strictObject({ stop: z.literal(true) }),
]);
export type MemoryCountsReply = z.infer<typeof MemoryCountsReply>;

export const MemoryTimelineKind = z.enum([
	"session",
	"commit",
	"pr",
	"fact",
	"note",
]);
export type MemoryTimelineKind = z.infer<typeof MemoryTimelineKind>;
