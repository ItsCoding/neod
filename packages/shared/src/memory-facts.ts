// Memory's facts: short things neod keeps from earlier work, with how far each is trusted and where it comes from. Shared by
// the server and the app.

import { z } from "zod";
import { ASSISTANT_DEFAULT_MODEL, ChosenModel } from "./assistant.js";
import {
	MemoryId,
	MemoryLocalId,
	MemorySearchReply,
	MemoryStop,
	MemoryTitle,
	Passage,
} from "./memory.js";
import {
	MEMORY_NOTE_FILE_MAX,
	MEMORY_NOTE_QUOTE_MAX,
	MEMORY_NOTE_TITLE_MAX,
} from "./memory-note-clean.js";
import {
	MemoryNote,
	MemoryNoteKind,
	MemoryRunningSummary,
} from "./memory-notes.js";

/** What the owner writes, and the Assistant's notes. Characters are code points, as for a note. */
export const MEMORY_FACT_TEXT_MAX = 2000;
/** What a model writes. */
export const MEMORY_FACT_DRAWN_MAX = 500;
export const MEMORY_FACT_QUOTE_MAX = 200;
export const MEMORY_FACTS_PAGE = 50;
/** The start summary of a session: characters, about 1,000 tokens. */
export const MEMORY_SUMMARY_MAX = 4000;
/** The most a session is told at its start, and again after a compaction: the facts and the running notes together. */
export const MEMORY_TOLD_MAX = 8000;
/** The most decisions of the developer a session is told, and the most lines of facts in its one block. */
const TOLD_DECISIONS = 20;
const TOLD_LINES = 200;
const TOLD_FILES = 100;
const TOLD_FILE_NOTES = 3;

export const MemoryFactKind = z.enum([
	"decision",
	"preference",
	"lesson",
	"open",
	"fact",
]);
export type MemoryFactKind = z.infer<typeof MemoryFactKind>;
/**
 * How far a fact is trusted. Set by neod's code, never by a model or by a request, and stored: it does not change when the
 * quote goes. `seen`: a sentence in a conversation says it, but not one the owner typed; trusted no more than a guess.
 */
export const MemoryFactLevel = z.enum(["owner", "said", "seen", "guess"]);
export type MemoryFactLevel = z.infer<typeof MemoryFactLevel>;

/** Whether a fact counts as the owner's: only such a one is told at a session's start and speaks against another. */
export const memoryFactTold = (level: MemoryFactLevel): boolean =>
	level === "owner" || level === "said";
export const MemoryFactState = z.enum(["current", "replaced", "wrong"]);
export type MemoryFactState = z.infer<typeof MemoryFactState>;
/**
 * The way a fact came in: written on the page (`app`), typed as `/neo-remember` (`command`), noted by the Assistant or by
 * Claude Code with its memory tool (`assistant`, `claude`), drawn from a session, a chat or the notes imported from
 * claude-mem (`import`), or a note moved over.
 */
export const MemoryFactOrigin = z.enum([
	"app",
	"command",
	"claude",
	"assistant",
	"session",
	"chat",
	"note",
	"import",
]);
export type MemoryFactOrigin = z.infer<typeof MemoryFactOrigin>;

const At = z.number().int().nonnegative();
const chars = (max: number) =>
	z.string().refine((value) => [...value].length <= max, "Too long");

/** Where a fact comes from. `stored` false: the conversation is not kept ("Only facts"). */
export const MemoryFactSource = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("session"),
		session: MemoryId,
		number: z.number().int().positive(),
		device: MemoryId,
		stored: z.boolean(),
	}),
	z.strictObject({
		type: z.literal("chat"),
		chat: z.string().min(1),
		message: z.string().min(1),
	}),
	z.strictObject({ type: z.literal("none"), device: MemoryId.optional() }),
]);
export type MemoryFactSource = z.infer<typeof MemoryFactSource>;

export const MemoryFact = z.strictObject({
	id: MemoryId,
	/** Null: a fact of no project. */
	project: MemoryId.nullable(),
	kind: MemoryFactKind,
	text: chars(MEMORY_FACT_TEXT_MAX).refine((text) => text !== "", "Empty"),
	quote: chars(MEMORY_FACT_QUOTE_MAX).nullable(),
	/**
	 * How a model worded a `said` fact, whose `text` is the sentence the owner typed. Only a title beside it on the screen:
	 * nothing is told or matched by it.
	 */
	title: chars(MEMORY_FACT_DRAWN_MAX).optional(),
	level: MemoryFactLevel,
	state: MemoryFactState,
	origin: MemoryFactOrigin,
	pinned: z.boolean(),
	happenedAt: At,
	/** Since when it is no longer current. */
	endedAt: At.nullable(),
	replaces: MemoryId.nullable(),
	replacedBy: MemoryId.nullable(),
	/** The fact it speaks against and could not replace. */
	contradicts: MemoryId.nullable(),
	source: MemoryFactSource,
	createdAt: At,
	/** With `said`: facts that say the same have the same one. */
	group: MemoryId.optional(),
	/** How many facts in its state say this, when more than one does. */
	said: z.number().int().optional(),
	/** It was only true for a while, and that is over: not told at a session's start. */
	faded: z.literal(true).optional(),
	/** The owner brought it back: it does not fade. */
	kept: z.literal(true).optional(),
});
export type MemoryFact = z.infer<typeof MemoryFact>;

export const MemoryDrawSettings = z.strictObject({
	on: z.boolean().default(false),
	model: ChosenModel.default(ASSISTANT_DEFAULT_MODEL),
	/** Dollars a month for drawing facts. */
	limitUsd: z.number().min(0).max(1000).default(10),
	/** Facts from Assistant chats too. */
	chats: z.boolean().default(true),
});
export type MemoryDrawSettings = z.infer<typeof MemoryDrawSettings>;

/** The name in the secret store of the key a project's facts are sealed with. */
export const memoryFactKeyName = (project: string | null) =>
	`memory/facts/${project ?? "everywhere"}`;

export {
	beginsWithMemory,
	fencedMemory,
	memoryLine,
	memoryProjectsOf,
	quotedName,
} from "./memory-fence.js";

//------------------------------------------------------------------------------------------------- what a computer asks

/** The most ids of notes and summaries one request asks about. */
export const MEMORY_HAD_MAX = 600;

/**
 * What a session of this folder is told at its start, and again after a compaction. `had`: the notes and the summary of
 * this conversation the computer still holds, so that it hears which of them the owner deleted.
 */
export const SummaryRequest = z.strictObject({
	v: z.literal(1),
	localId: MemoryLocalId,
	had: z
		.strictObject({
			session: MemoryId,
			ids: z.array(z.uuid()).max(MEMORY_HAD_MAX),
		})
		.optional(),
	/**
	 * A note call's: only what that needs, which is what was deleted, the decisions and the files' notes. No text is built.
	 * Sent to a neod that says `noteQuotes`.
	 */
	brief: z.literal(true).optional(),
});
export type SummaryRequest = z.infer<typeof SummaryRequest>;

/** `text` empty: nothing to tell. `project`: given when the folder is answered Yes or Only facts. */
export const SummaryReply = z.strictObject({
	/** The facts. */
	text: z.string().max(MEMORY_SUMMARY_MAX),
	project: MemoryId.optional(),
	/** With `project`: the folder's answer now. */
	answer: z.enum(["yes", "facts"]).optional(),
	/**
	 * The last sessions and the recent notes, while running notes are on: a block of its own, told after `text` (also when that
	 * is empty). A plugin from before the notes reads `text` alone.
	 */
	notes: z.string().max(MEMORY_TOLD_MAX).optional(),
	/**
	 * The facts of this computer alone, as `text` would hold them: what the computer may give again after a compaction while
	 * neod cannot be asked.
	 */
	own: z.string().max(MEMORY_SUMMARY_MAX).optional(),
	/** Of the request's `had`: what the owner deleted. */
	gone: z.array(z.uuid()).max(MEMORY_HAD_MAX).optional(),
	/**
	 * With the running notes of a folder answered Yes: the one block a current plugin gives at a session's start, in place of
	 * `text` and `notes`, and what it builds the block after a compaction of.
	 */
	form: z
		.strictObject({
			text: z.string().max(MEMORY_TOLD_MAX),
			/** How many notes and decisions stand in `text`. */
			notes: z.number().int().nonnegative(),
			decisions: z.number().int().nonnegative(),
			/** What the developer decided, in their words, newest first. */
			said: z
				.array(
					z.strictObject({
						at: z.number(),
						quote: z.string().max(MEMORY_NOTE_QUOTE_MAX),
						number: z.number().int().positive().optional(),
						/** Of a note the asking computer sent itself: its id there, so that a later note can take its place. */
						note: z.uuid().optional(),
					}),
				)
				.max(TOLD_DECISIONS),
			/** The lines of the facts that are told, and of those of this computer alone. */
			facts: z.array(z.string().max(MEMORY_SUMMARY_MAX)).max(TOLD_LINES),
			own: z.array(z.string().max(MEMORY_SUMMARY_MAX)).max(TOLD_LINES),
			/** The files the newest notes name, for the line a session gets when it opens one. */
			files: z
				.array(
					z.strictObject({
						/** Relative to the project's folder. */
						file: z.string().max(MEMORY_NOTE_FILE_MAX),
						notes: z
							.array(
								z.strictObject({
									n: z.number().int().positive(),
									kind: MemoryNoteKind,
									title: z.string().max(MEMORY_NOTE_TITLE_MAX),
								}),
							)
							.max(TOLD_FILE_NOTES),
					}),
				)
				.max(TOLD_FILES)
				.optional(),
		})
		.optional(),
});
export type SummaryReply = z.infer<typeof SummaryReply>;

/**
 * What a session of this folder asks neod to remember. `command`: the owner typed `/neo-remember`, and `text` is theirs.
 * Anything else is the model's `memory_remember`: `quote` is the sentence the plugin found in what the owner typed, `text`
 * the model's wording.
 */
export const RememberRequest = z.strictObject({
	v: z.literal(1),
	localId: MemoryLocalId,
	session: MemoryId.optional(),
	text: z.string().min(1).max(MEMORY_FACT_DRAWN_MAX),
	kind: MemoryFactKind.optional(),
	by: z.enum(["command", "claude"]).optional(),
	quote: z.string().min(1).max(MEMORY_FACT_QUOTE_MAX).optional(),
	/** With a quote: the typed paragraph it stands in, and how many milliseconds ago it was typed. */
	around: z.string().min(1).max(MEMORY_FACT_DRAWN_MAX).optional(),
	typedAgo: z.number().int().nonnegative().optional(),
});
export type RememberRequest = z.infer<typeof RememberRequest>;

export const RememberReply = z.union([
	z.strictObject({
		id: MemoryId.nullable(),
		outcome: z.enum(["added", "known", "contradiction", "secret", "deleted"]),
	}),
	MemoryStop,
]);
export type RememberReply = z.infer<typeof RememberReply>;

/** A fact as the app lists it: with why the owner is asked to look at it, and where it comes from. */
const FoundFact = MemoryFact.extend({
	/** Found by meaning alone: none of the words stands in it. */
	nearest: z.literal(true).optional(),
	doubt: z.enum(["contradicts", "permission"]).nullable(),
	against: z
		.strictObject({ text: z.string(), happenedAt: z.number().int() })
		.optional(),
	/** The title of the conversation or chat it comes from; null: it is no longer kept. */
	sourceTitle: z.string().nullable().optional(),
});

/** The app's search: the conversations, and for the owner alone the facts and Assistant chats that match. */
export const MemoryAppSearchReply = MemorySearchReply.extend({
	/** Pages neod wrote, for the owner alone: the best paragraph of each. */
	pages: z
		.array(
			z.strictObject({
				page: MemoryId,
				noteId: z.string(),
				title: z.string().nullable(),
				/** A paragraph is no row of a conversation: its text and what to mark in it, no address. */
				best: z.strictObject({
					text: z.string(),
					marks: z.array(z.tuple([At, At])).max(200),
				}),
			}),
		)
		.max(10)
		.optional(),
	/** How many there are in all; `facts` and `chats` hold the best of them. */
	factsTotal: z.number().int().nonnegative().optional(),
	chatsTotal: z.number().int().nonnegative().optional(),
	facts: z.array(FoundFact).max(10).optional(),
	/** Running notes and summaries that match: written by a model. `notesTotal`: of both together. */
	notesTotal: z.number().int().nonnegative().optional(),
	notes: z.array(MemoryNote).max(20).optional(),
	summaries: z.array(MemoryRunningSummary).max(20).optional(),
	chats: z
		.array(
			z.strictObject({
				chat: z.string().min(1),
				title: MemoryTitle,
				at: At,
				best: Passage,
				more: z.array(Passage).max(20),
			}),
		)
		.max(20)
		.optional(),
});
export type MemoryAppSearchReply = z.infer<typeof MemoryAppSearchReply>;
