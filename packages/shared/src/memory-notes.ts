import { z } from "zod";
import { MemoryId } from "./memory.js";

// Running notes: short notes of what happened in a session, and one summary per session. A model wrote every one of them: a
// note is never the owner's word, never a fact by itself, and is labelled so wherever a model reads it. Strict objects and a
// maximum for every text and list, as in `memory.ts`.

export const MEMORY_NOTE_TITLE_MAX = 120;
export const MEMORY_NOTE_TEXT_MAX = 600;
export const MEMORY_NOTE_FILES_MAX = 10;
/** The most characters of one path in a note. */
export const MEMORY_NOTE_FILE_MAX = 300;
/** The most characters of each part of a session's summary. */
export const MEMORY_NOTE_SUMMARY_MAX = 300;

export const MemoryNoteKind = z.enum([
	"change",
	"found",
	"decision",
	"problem",
	"how-it-works",
]);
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
	session: MemoryId,
	/** The computer whose conversation it is of. */
	device: MemoryId,
	by: MemoryNoteBy,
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
});
export type MemoryNotesStatus = z.infer<typeof MemoryNotesStatus>;

/** The name in the secret store of the key a project's notes are sealed with. */
export const memoryNoteKeyName = (projectId: string) =>
	`memory/notes/${projectId}`;
