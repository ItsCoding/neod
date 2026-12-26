import { z } from "zod";
import { MemoryId, MemoryLocalId, MemoryStop } from "./memory.js";
import {
	MEMORY_NOTE_FILE_MAX,
	MEMORY_NOTE_FILES_MAX,
	MEMORY_NOTE_KINDS,
	MEMORY_NOTE_QUOTE_MAX,
	MEMORY_NOTE_SUMMARY_MAX,
	MEMORY_NOTE_TEXT_MAX,
	MEMORY_NOTE_TITLE_MAX,
} from "./memory-note-clean.js";

// Running notes: short notes of what happened in a session, and one summary per session. A model wrote every one of them: a
// note is never the owner's word, never a fact by itself, and is labelled so wherever a model reads it. Strict objects and a
// maximum for every text and list, as in `memory.ts`.

export {
	MEMORY_NOTE_FILE_MAX,
	MEMORY_NOTE_FILES_MAX,
	MEMORY_NOTE_QUOTE_MAX,
	MEMORY_NOTE_SUMMARY_MAX,
	MEMORY_NOTE_TEXT_MAX,
	MEMORY_NOTE_TITLE_MAX,
};

export const MemoryNoteKind = z.enum(MEMORY_NOTE_KINDS);
export type MemoryNoteKind = z.infer<typeof MemoryNoteKind>;

/** Which model wrote it: the computer's own, or the one neod asks when it draws facts. */
export const MemoryNoteBy = z.enum(["computer", "neod"]);
export type MemoryNoteBy = z.infer<typeof MemoryNoteBy>;

/** The id Claude Code gives a subagent. */
export const MemoryAgentId = z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/);

const At = z.number().int().nonnegative();
const Number_ = z.number().int().positive().nullable();
const from = {
	id: MemoryId,
	project: MemoryId,
	/** The conversation it is of; null: an imported one whose conversation neod does not hold. */
	session: MemoryId.nullable(),
	/** The computer whose conversation it is of. */
	device: MemoryId,
	by: MemoryNoteBy,
	/** Set on what was imported; `at` is then its time there. */
	imported: z.literal("claude-mem").optional(),
};

/** A note as neod shows it. `first`, `last`: row numbers of its conversation, null when not known. */
export const MemoryNote = z.strictObject({
	...from,
	/** Set when a finished subagent made it. */
	agent: MemoryAgentId.optional(),
	kind: MemoryNoteKind,
	title: z.string().max(MEMORY_NOTE_TITLE_MAX),
	text: z.string().max(MEMORY_NOTE_TEXT_MAX),
	files: z
		.array(z.string().max(MEMORY_NOTE_FILE_MAX))
		.max(MEMORY_NOTE_FILES_MAX),
	first: Number_,
	last: Number_,
	at: At,
	/** Of a decision: the sentence the developer typed, in their own words. */
	quote: z.string().max(MEMORY_NOTE_QUOTE_MAX).optional(),
	/** The id of a newer note that took this one's place. */
	replacedBy: z.string().optional(),
});
export type MemoryNote = z.infer<typeof MemoryNote>;

const part = z.string().max(MEMORY_NOTE_SUMMARY_MAX);
export const summaryParts = {
	asked: part,
	done: part,
	learned: part,
	next: part,
};

/**
 * The summary of one session, replaced when the session goes on. (`MemorySessionSummary` is something else: a session as a
 * project's page lists it.)
 */
export const MemoryRunningSummary = z.strictObject({
	...from,
	...summaryParts,
	at: At,
});
export type MemoryRunningSummary = z.infer<typeof MemoryRunningSummary>;

// ------------------------------------------------------------------------------------- what a computer sends to `notes`

/** The most notes of one delivery. */
export const MEMORY_NOTES_PER_REQUEST = 20;

/** The most notes one note takes the place of. */
export const MEMORY_NOTE_REPLACES_MAX = 3;

/** The id of a row in the transcript, as `MemoryRow.uuid`. */
const RowId = z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/);

/** One note as a computer sends it. */
export const MemoryNoteInput = z.strictObject({
	/** Made on the computer; neod takes it once. */
	id: z.uuid(),
	at: At,
	kind: MemoryNoteKind,
	title: z.string().min(1).max(MEMORY_NOTE_TITLE_MAX),
	text: z.string().min(1).max(MEMORY_NOTE_TEXT_MAX),
	/** Paths inside the project. */
	files: z
		.array(z.string().max(MEMORY_NOTE_FILE_MAX))
		.max(MEMORY_NOTE_FILES_MAX)
		.optional(),
	/** The subagent whose run it is of: one note for each. */
	agent: MemoryAgentId.optional(),
	/** The first and the last row it is about, by the `uuid` they were sent with. */
	first: RowId.optional(),
	last: RowId.optional(),
	/**
	 * Earlier notes of this computer, by their `id`, that do not hold any more because of this one. Only where `hello` said
	 * `noteFields: 2`.
	 */
	replaces: z.array(z.uuid()).max(MEMORY_NOTE_REPLACES_MAX).optional(),
	/**
	 * Of a decision: the whole sentence the developer typed, in their words, and the row it stands in (`uuid`). neod keeps it
	 * only where that row, as neod has it, is one they typed and holds the sentence. Only where `hello` said `noteQuotes`.
	 */
	quote: z.string().max(MEMORY_NOTE_QUOTE_MAX).optional(),
	quoteRow: RowId.optional(),
});
export type MemoryNoteInput = z.infer<typeof MemoryNoteInput>;

export const MemorySummaryInput = z.strictObject({
	/** Made on the computer, a new one for every new wording. */
	id: z.uuid(),
	/** When it was made: a newer one takes the place of an older one. */
	at: At,
	...summaryParts,
});
export type MemorySummaryInput = z.infer<typeof MemorySummaryInput>;

/** Notes of one conversation. `session`, `localId`, `yesAt`: as with its rows, which go first. */
export const NotesRequest = z.strictObject({
	v: z.literal(1),
	localId: MemoryLocalId,
	session: MemoryId,
	yesAt: At.optional(),
	notes: z.array(MemoryNoteInput).max(MEMORY_NOTES_PER_REQUEST).optional(),
	summary: MemorySummaryInput.optional(),
});
export type NotesRequest = z.infer<typeof NotesRequest>;

const Count = z.number().int().nonnegative();

/**
 * What became of a delivery. In every case but an error the computer is done with what it sent. `refused`: dropped by neod.
 * `stop`: the folder is not answered Yes. `gone`: the owner deleted this conversation: none of its notes are kept, the
 * waiting ones go. `off`: this computer writes no notes.
 */
export const NotesReply = z.union([
	z.strictObject({
		stored: Count,
		known: Count,
		refused: Count,
		/** Of the notes handed in that neod holds: the short number of each within its project. */
		numbers: z
			.array(
				z.strictObject({
					id: z.string().max(64),
					number: z.number().int().positive(),
				}),
			)
			.max(MEMORY_NOTES_PER_REQUEST)
			.optional(),
	}),
	MemoryStop,
	z.strictObject({ gone: z.literal(true) }),
	z.strictObject({ off: z.literal(true) }),
]);
export type NotesReply = z.infer<typeof NotesReply>;

// ------------------------------------------------------------------------------------ what a computer sends to `note-status`

// Why notes are paused or stopped on a computer and since when, and what its calls took: numbers and fixed words only, no
// text of any kind. Times are how long ago, so that a computer's clock does not matter.

/**
 * Paused: `plan` (a limit of the plan is nearly used up), `limited` (too many requests), `busy` (the service is
 * overloaded), `failing` (calls failed twice), `away` (neod could not be reached). Stopped for a session: `refused` (the
 * sign-in may not), `model` (the model is not to be had), `agents` (no more notes of helper agents in that session: it
 * has had its twenty).
 */
export const MEMORY_NOTE_WHY = [
	"plan",
	"limited",
	"busy",
	"failing",
	"away",
	"refused",
	"model",
	"agents",
] as const;
export const MemoryNoteWhy = z.enum(MEMORY_NOTE_WHY);
export type MemoryNoteWhy = z.infer<typeof MemoryNoteWhy>;

export const MEMORY_NOTE_CALLS_PER_REQUEST = 200;
export const MEMORY_NOTE_PAUSES_PER_REQUEST = 50;

/** One call of the model for a note or a summary, answered or not. */
export const MemoryNoteCallInput = z.strictObject({
	/** Made on the computer; neod counts it once. */
	id: z.uuid(),
	localId: MemoryLocalId,
	/** How many milliseconds ago. */
	ago: Count,
	/** Tokens, as the answer itself counts them: read (also from and into the cache) and written. */
	input: Count,
	output: Count,
	/** Whether Claude Code showed limits of a plan then: else the call is billed some other way. */
	plan: z.boolean(),
});
export type MemoryNoteCallInput = z.infer<typeof MemoryNoteCallInput>;

export const MemoryNotePauseInput = z.strictObject({
	/** Sent again when its end is known: the newer word takes the place of the older one. */
	id: z.uuid(),
	/** The folder of the session it stopped; absent: it holds for the whole computer. */
	localId: MemoryLocalId.optional(),
	why: MemoryNoteWhy,
	/** How many milliseconds ago it began. */
	ago: Count,
	/** How long it lasts from its beginning, as planned or as it was; absent: until a later call is answered. */
	lasts: Count.optional(),
});
export type MemoryNotePauseInput = z.infer<typeof MemoryNotePauseInput>;

export const NoteStatusRequest = z.strictObject({
	v: z.literal(1),
	calls: z.array(MemoryNoteCallInput).max(MEMORY_NOTE_CALLS_PER_REQUEST),
	pauses: z.array(MemoryNotePauseInput).max(MEMORY_NOTE_PAUSES_PER_REQUEST),
});
export type NoteStatusRequest = z.infer<typeof NoteStatusRequest>;

/** `refused`: of a folder neod does not take from, or past a day's limit; dropped. */
export const NoteStatusReply = z.strictObject({
	stored: Count,
	refused: Count,
});
export type NoteStatusReply = z.infer<typeof NoteStatusReply>;

// ------------------------------------------------------------------------------------------------- what the screens show of it

/** A pause or stop of one computer. `until` null: until a call of it is answered again. */
export const MemoryNotePause = z.strictObject({
	device: MemoryId,
	/** Null: of the computer, not of one project. */
	project: MemoryId.nullable(),
	why: MemoryNoteWhy,
	since: At,
	until: At.nullable(),
});
export type MemoryNotePause = z.infer<typeof MemoryNotePause>;

/** The most days one question of usage covers. */
export const MEMORY_NOTE_USAGE_DAYS = 92;

export const MemoryNoteUsageRequest = z.strictObject({
	/** Days as the owner's browser counts them, both included. */
	from: z.iso.date(),
	to: z.iso.date(),
});
export type MemoryNoteUsageRequest = z.infer<typeof MemoryNoteUsageRequest>;

export const MemoryNoteUsage = z.strictObject({
	/** One for each day, computer, project and way of paying that had calls, the oldest day first. */
	calls: z.array(
		z.strictObject({
			day: z.iso.date(),
			device: MemoryId,
			project: MemoryId,
			plan: z.boolean(),
			calls: Count,
			input: Count,
			output: Count,
		}),
	),
	/** The pauses and stops that reach into these days, the newest first. */
	pauses: z.array(MemoryNotePause),
	/** Notes computers wrote in these days that neod still has, and of how many conversations. */
	notes: Count,
	sessions: Count,
});
export type MemoryNoteUsage = z.infer<typeof MemoryNoteUsage>;

// ------------------------------------------------------------------------------------------------------------- the setting

/** Who writes running notes: nobody (at first), the computers while you work, or neod after a session. */
export const MemoryNotesWho = z.enum(["off", "computer", "neod"]);
export type MemoryNotesWho = z.infer<typeof MemoryNotesWho>;

/** One setting for all computers; no note is made of the conversations of a computer in `except`. */
export const MemoryNotesSettings = z.strictObject({
	who: MemoryNotesWho,
	except: z.array(MemoryId).max(1000),
});
export type MemoryNotesSettings = z.infer<typeof MemoryNotesSettings>;

/** The setting, and whether neod can make notes at all: "Draw facts" is on and there is an API key. */
export const MemoryNotesStatus = MemoryNotesSettings.extend({
	draws: z.boolean(),
	/** The computers whose notes are paused or stopped now, as they last said: at most one of each. */
	paused: z.array(MemoryNotePause),
});
export type MemoryNotesStatus = z.infer<typeof MemoryNotesStatus>;

/**
 * The notes of one conversation, as its page shows them: the oldest first. `notTold`: the lines that are kept and never
 * told again at a session's start or after a compaction, because they read like an order.
 */
export const MemoryConversationNotes = z.strictObject({
	summary: MemoryRunningSummary.extend({
		notTold: z.array(z.enum(["asked", "done", "learned", "next"])).optional(),
	}).nullable(),
	notes: z.array(
		MemoryNote.extend({
			notTold: z.array(z.enum(["title", "text"])).optional(),
		}),
	),
});
export type MemoryConversationNotes = z.infer<typeof MemoryConversationNotes>;

/** The name in the secret store of the key a project's notes are sealed with. */
export const memoryNoteKeyName = (projectId: string) =>
	`memory/notes/${projectId}`;
