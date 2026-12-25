import { z } from "zod";
import {
	MemoryAnswer,
	MemoryId,
	MemoryLocalId,
	MemoryTitle,
} from "./memory.js";
import { MemoryFactKind, MemoryFactLevel } from "./memory-facts.js";
import { MemoryZone } from "./memory-timeline.js";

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
	/** What this request added to the session's estimated cost; left out where Claude Code gives no price for it. */
	cost: z.number().min(0).max(1e6).optional(),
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
	/** When it was written (git's author time), which a rebase or an amend keep. */
	at: At,
	/** The first 16 hex digits of the SHA-256 of the author's address. */
	author: z.string().regex(/^[0-9a-f]{16}$/),
	/**
	 * Which one of that author's commits of that second it is, counted from 0 in the order of the history: a rebase keeps it.
	 * `at`, `author` and this say which work a commit is.
	 */
	nth: z.number().int().min(0).max(99_999),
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
	/** The `yesAt` the computer goes by, as with rows: reports under another one are not taken. */
	yesAt: z.number().int().nonnegative().optional(),
	events: z.array(MemoryActivityEvent).min(1).max(MEMORY_ACTIVITY_MAX),
	/** How many reports the computer had no room for since it last said so: neod's numbers are lower by these. */
	dropped: z.number().int().positive().max(1e9).optional(),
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

// What the Memory app asks: the timeline, the limits, what was spent. The server counts in ms; days are the browser's.

/** The longest range of one answer. */
export const MEMORY_RANGE_MAX_MS = 62 * 24 * MEMORY_HOUR_MS;
export const MEMORY_ENTRIES_MAX = 2000;

export const MemoryTimelineSettings = z.strictObject({
	/** The hour a day ends at. */
	dayEnds: z.union([z.literal(0), z.literal(4)]),
	/** 1: Monday. */
	weekStarts: z.union([z.literal(0), z.literal(1)]),
	/** What the forecast goes on from. */
	basis: z.enum(["average", "recent"]),
	warn: z.enum(["off", "runs-out", "80", "90"]),
	/** Show the estimated cost. */
	cost: z.boolean(),
	collect: z.strictObject({
		usage: z.boolean(),
		git: z.boolean(),
		prs: z.boolean(),
		/** Computers whose tokens and limits are not collected. */
		usageOff: z.array(MemoryId).max(1000),
	}),
	/** The Assistant's model may write the short answer. */
	answer: z.boolean(),
});
export type MemoryTimelineSettings = z.infer<typeof MemoryTimelineSettings>;

export const MEMORY_TIMELINE_DEFAULTS: MemoryTimelineSettings = {
	dayEnds: 0,
	weekStarts: 1,
	basis: "average",
	warn: "runs-out",
	cost: true,
	collect: { usage: true, git: true, prs: true, usageOff: [] },
	answer: true,
};

const inRange = (range: { from: number; to: number }) =>
	range.to > range.from && range.to - range.from <= MEMORY_RANGE_MAX_MS;

export const MemoryTimelineRequest = z
	.strictObject({
		from: At,
		to: At,
		project: MemoryId.optional(),
		device: MemoryId.optional(),
		kinds: z.array(MemoryTimelineKind).max(10).optional(),
		/** The browser's time zone, for what neod says by day; without it, the server's. */
		zone: MemoryZone.optional(),
	})
	.refine(inRange);
export type MemoryTimelineRequest = z.infer<typeof MemoryTimelineRequest>;

/** The week the answer is about. */
export const MemoryWeekRequest = z
	.strictObject({ from: At, to: At, zone: MemoryZone.optional() })
	.refine((range) => inRange(range) && range.to - range.from <= 8 * 86_400_000);
export type MemoryWeekRequest = z.infer<typeof MemoryWeekRequest>;

/** `late`: when neod got it, where that was more than a day after it happened and is less than a day ago. */
const Late = At.nullable();

export const MemoryTimelineEntry = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("session"),
		at: At,
		lastAt: At,
		project: MemoryId,
		device: MemoryId,
		/** The stored conversation; null where none is kept. */
		session: MemoryId.nullable(),
		/** Claude Code's session id: what its commits and pull requests name. */
		key: z.string(),
		/** "" where no conversation is kept. */
		title: z.string(),
		tokens: Count,
		/** The model that used most of them; null without usage. */
		model: z.string().nullable(),
		late: Late,
	}),
	z.strictObject({
		kind: z.literal("commit"),
		at: At,
		project: MemoryId,
		device: MemoryId,
		session: MemoryId.nullable(),
		key: z.string().nullable(),
		sha: z.string(),
		added: Count,
		removed: Count,
		files: Count,
		subject: z.string().nullable(),
		branch: z.string().nullable(),
		byClaude: z.boolean(),
		late: Late,
	}),
	z.strictObject({
		kind: z.literal("pr"),
		at: At,
		project: MemoryId,
		device: MemoryId.nullable(),
		session: MemoryId.nullable(),
		key: z.string().nullable(),
		number: z.number().int().positive(),
		url: z.string().nullable(),
		title: z.string().nullable(),
		state: z.enum(["open", "merged", "closed"]),
		late: Late,
	}),
	z.strictObject({
		kind: z.literal("note"),
		at: At,
		id: MemoryId,
		project: MemoryId.nullable(),
		text: z.string(),
	}),
	/** A fact neod keeps of a project, at the time it is about. */
	z.strictObject({
		kind: z.literal("fact"),
		at: At,
		id: MemoryId,
		project: MemoryId,
		factKind: MemoryFactKind,
		level: MemoryFactLevel,
		text: z.string(),
		/** It reads like a permission and the owner has not confirmed it: shown to the owner, told to no model. */
		held: z.literal(true).optional(),
	}),
]);
export type MemoryTimelineEntry = z.infer<typeof MemoryTimelineEntry>;

export const MemoryTimeline = z.strictObject({
	/** Newest first. */
	entries: z.array(MemoryTimelineEntry).max(MEMORY_ENTRIES_MAX),
	/** There is more in the range than one answer holds. */
	more: z.boolean(),
	late: z.array(z.strictObject({ device: MemoryId, count: Count })),
	/** Reports computers could not keep while neod was out of reach, as told in the last week. */
	lost: z.array(z.strictObject({ device: MemoryId, count: Count })),
	/** Computers not heard from for a day that were in use in the last week. */
	silent: z.array(z.strictObject({ device: MemoryId, since: At })),
	/** The oldest thing on the timeline; null: there is none. */
	first: At.nullable(),
});
export type MemoryTimeline = z.infer<typeof MemoryTimeline>;

// "What did I do last week?": counts neod made itself, and sentences a model wrote from the timeline, each with its sources.

/** What one project (null: the owner's notes of none) had in the range. */
export const MemoryWeekCount = z.strictObject({
	project: MemoryId.nullable(),
	sessions: Count,
	commits: Count,
	added: Count,
	removed: Count,
	prs: Count,
	facts: Count,
	notes: Count,
});
export type MemoryWeekCount = z.infer<typeof MemoryWeekCount>;

/** One thing of the timeline a sentence rests on. `title` is words of others: text only. */
export const MemoryWeekSource = z.strictObject({
	kind: MemoryTimelineKind,
	project: MemoryId.nullable(),
	at: At,
	/** For a session that stands on several days: the first of them. `at` is then on the last. */
	since: At.optional(),
	title: z.string(),
	/** The stored conversation it can be opened in. */
	session: MemoryId.nullable(),
	url: z.string().nullable(),
});
export type MemoryWeekSource = z.infer<typeof MemoryWeekSource>;

export const MemoryWeekText = z.strictObject({
	project: MemoryId.nullable(),
	text: z.string(),
	/** Numbers into `sources`, counted from 1. */
	sources: z.array(z.number().int().positive()).min(1),
});
export type MemoryWeekText = z.infer<typeof MemoryWeekText>;

export const MemoryWeek = z.strictObject({
	counts: z.array(MemoryWeekCount),
	/** With `written`: what it cites. Without: the newest things of each project, as a plain list. */
	sources: z.array(MemoryWeekSource),
	written: z
		.strictObject({
			parts: z.array(MemoryWeekText),
			open: z.array(MemoryWeekText),
		})
		.nullable(),
	/** Why no model wrote anything; null where one did. */
	why: z
		.enum(["empty", "off", "no-key", "limit", "failed", "withheld"])
		.nullable(),
	/** Something of the week was not sent to the model, or not its words: a computer's answer does not allow it now. */
	leftOut: z.boolean(),
});
export type MemoryWeek = z.infer<typeof MemoryWeek>;

export const MemoryNoteAdd = z.strictObject({
	project: MemoryId.nullable(),
	at: At,
	text: z.string().trim().min(1).max(2000),
});

export const MemoryLimitForecast = z.strictObject({
	verdict: z.enum(["early", "ok", "tight", "runs-out", "reached"]),
	percent: z.number(),
	asOf: At,
	resetsAt: At,
	rate: z.number(),
	projected: z.number(),
	hitsAt: z.number().nullable(),
	safeRate: z.number(),
});

export const MemoryLimit = z.strictObject({
	window: MemoryLimitWindow,
	/** How much is used now; null: not known, the window of the last reading is over. */
	percent: z.number().nullable(),
	resetsAt: At.nullable(),
	/** The newest reading, and the computer that made it. */
	asOf: At,
	device: MemoryId,
	forecast: MemoryLimitForecast.nullable(),
	samples: z.array(z.strictObject({ at: At, percent: z.number() })),
	drops: z.array(z.strictObject({ at: At, from: z.number(), to: z.number() })),
	/** There is a window before this one. */
	earlier: z.boolean(),
});
export type MemoryLimit = z.infer<typeof MemoryLimit>;

export const MemoryLimits = z.strictObject({
	/** One per Claude account; empty: no computer has reported a limit. */
	accounts: z.array(
		z.strictObject({
			devices: z.array(MemoryId),
			limits: z.array(MemoryLimit),
		}),
	),
});
export type MemoryLimits = z.infer<typeof MemoryLimits>;

export const MemoryUsageBy = z.enum(["computer", "project", "model"]);
export type MemoryUsageBy = z.infer<typeof MemoryUsageBy>;

export const MemorySpendRequest = z.strictObject({
	period: z.enum(["five_hour", "week", "30d"]),
	by: MemoryUsageBy,
	project: MemoryId.optional(),
});
export type MemorySpendRequest = z.infer<typeof MemorySpendRequest>;

const Spent = {
	/** Input, output and what was written to the cache. */
	tokens: Count,
	cacheRead: Count,
	/** An estimate at list prices; null: not known, or switched off. */
	costUsd: z.number().nullable(),
};

export const MemorySpend = z.strictObject({
	from: At,
	to: At,
	rows: z.array(
		z.strictObject({
			/** A computer, project or model; null: the folders answered No. */
			key: z.string().nullable(),
			...Spent,
			/** This row's part of the limit, in percent; an estimate. Null: not known. */
			limitPart: z.number().nullable(),
		}),
	),
	/** `unpriced`: the tokens `costUsd` does not cover, as neod has no price for them; 0 where no cost is shown. */
	total: z.strictObject({ ...Spent, unpriced: Count }),
});
export type MemorySpend = z.infer<typeof MemorySpend>;

export const MemoryDaysRequest = z
	.strictObject({
		from: At,
		to: At,
		by: MemoryUsageBy,
		project: MemoryId.optional(),
	})
	.refine(inRange);
export type MemoryDaysRequest = z.infer<typeof MemoryDaysRequest>;

export const MemoryDays = z.strictObject({
	/** Tokens per hour; the browser makes days of them in its own time zone. */
	rows: z.array(
		z.strictObject({ at: At, key: z.string().nullable(), tokens: Count }),
	),
	/** Times nothing is known of: before the first report and after the last delivery. */
	noReport: z.array(z.strictObject({ from: At, to: At })),
});
export type MemoryDays = z.infer<typeof MemoryDays>;

/** A GitHub account or organisation name. */
export const MemoryGithubOwner = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);

/** Why neod could not ask about a repository the last time. */
export const MemoryGithubProblem = z.enum([
	"no-key",
	"no-access",
	"refused",
	"limited",
	"unreachable",
]);
export type MemoryGithubProblem = z.infer<typeof MemoryGithubProblem>;

/** Pull requests asked from GitHub. No answer holds a key. */
export const MemoryGithubStatus = z.strictObject({
	on: z.boolean(),
	keys: z.array(
		z.strictObject({
			owner: z.string(),
			/** The last four characters, to tell keys apart. */
			endsIn: z.string(),
			addedAt: At,
			refusedSince: At.optional(),
		}),
	),
	repos: z.array(
		z.strictObject({
			/** `owner/name`. */
			repository: z.string(),
			via: z.enum(["stack", "key"]).nullable(),
			/** The stack whose token is used. */
			stack: z.string().optional(),
			checkedAt: At.optional(),
			problem: MemoryGithubProblem.optional(),
		}),
	),
});
export type MemoryGithubStatus = z.infer<typeof MemoryGithubStatus>;
