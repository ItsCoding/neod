import { z } from "zod";
import { PLAIN_TEXT } from "./desktop-prefs.js";
import { EpochMs } from "./terminal.js";

// The Notes app (docs/superpowers/specs/2026-11-07-notes-app-design.md): a tree of folders and pages with tags. The tree and the
// tags are plain data (tRPC); the text of a page is a Yjs document that only the sync socket carries.

/** The id of a folder or page: twelve lowercase letters and digits, chosen by the server. */
export const NoteId = z.string().regex(/^[a-z0-9]{12}$/);
export type NoteId = z.infer<typeof NoteId>;

export const NoteKind = z.enum(["folder", "page"]);
export type NoteKind = z.infer<typeof NoteKind>;

/** 1 to 200 plain characters (no control, bidi or line-separator characters): it becomes a file name in the JSON backup. */
export const NoteTitle = z
	.string()
	.trim()
	.min(1, "Give it a title")
	.max(200, "At most 200 characters")
	.regex(PLAIN_TEXT, "Use plain characters only");
export type NoteTitle = z.infer<typeof NoteTitle>;

export const MAX_TAGS_PER_NOTE = 20;

/** A tag as it is stored: lowercase, starts with a letter or digit, then letters, digits, spaces, `_` and `-`, at most 32 characters. */
export const NoteTag = z.string().regex(/^[a-z0-9][a-z0-9 _-]{0,31}$/);
export type NoteTag = z.infer<typeof NoteTag>;

/** What the owner typed, as a tag: surrounding spaces gone, lowercase, runs of spaces become one. */
export const normaliseTag = (raw: string): string =>
	raw.trim().toLowerCase().replace(/ +/g, " ");

const TagInput = z.string().transform(normaliseTag).pipe(NoteTag);

/** The tags of one note: normalised, duplicates dropped (the first one stays), at most 20. */
export const NoteTags = z
	.array(TagInput)
	.max(MAX_TAGS_PER_NOTE, `At most ${MAX_TAGS_PER_NOTE} tags`)
	.transform((tags) => [...new Set(tags)]);
export type NoteTags = z.infer<typeof NoteTags>;

export const NoteNode = z.object({
	id: NoteId,
	parentId: NoteId.nullable(),
	kind: NoteKind,
	title: NoteTitle,
	/** Position among the siblings, 0 based. */
	sort: z.number().int().nonnegative(),
	tags: z.array(NoteTag),
	createdAt: EpochMs,
	updatedAt: EpochMs,
	trashedAt: EpochMs.nullable(),
	/** This page is a database (its row in the tree; `notes.db.*`). */
	database: z.literal(true).optional(),
	/** This page belongs to an entry of that database: not shown in the tree, the move targets or the trash. */
	entryOf: NoteId.optional(),
	/** The page uses the whole width of the window. */
	fullWidth: z.boolean(),
});
export type NoteNode = z.infer<typeof NoteNode>;

/** Limits shared by the server (enforcement) and the web (messages, pre-checks). */
export const NOTES_LIMITS = {
	/** One Yjs sync or awareness message; a bigger one closes the socket with 1009. */
	maxUpdateBytes: 1024 * 1024,
	/** A document's snapshot plus the updates since; a bigger one closes the socket with 1009. */
	maxDocBytes: 32 * 1024 * 1024,
	/** The updates of a document are folded into its snapshot after this many. */
	compactAfterUpdates: 100,
	/** One attachment (N2). */
	maxFileBytes: 50 * 1024 * 1024,
	/** Uploads per minute (N2). */
	maxFilesPerMinute: 50,
	/** Sockets on one page at the same time. */
	maxClientsPerNote: 16,
	/** One awareness message (device name, cursor). */
	maxAwarenessBytes: 8 * 1024,
	/** Messages one socket may send per second; more closes it with 1008. */
	maxMessagesPerSecond: 500,
	/** The text of a page kept for the search. */
	maxSearchTextChars: 1024 * 1024,
} as const;

export const NoteCreateInput = z.object({
	parentId: NoteId.nullable(),
	kind: NoteKind,
	title: NoteTitle,
});
export type NoteCreateInput = z.infer<typeof NoteCreateInput>;

export const NoteIdInput = z.object({ id: NoteId });
export type NoteIdInput = z.infer<typeof NoteIdInput>;

export const NoteRenameInput = z.object({ id: NoteId, title: NoteTitle });
export type NoteRenameInput = z.infer<typeof NoteRenameInput>;

export const NoteSetWidthInput = z.object({
	id: NoteId,
	fullWidth: z.boolean(),
});
export type NoteSetWidthInput = z.infer<typeof NoteSetWidthInput>;

export const NoteMoveInput = z.object({
	id: NoteId,
	/** The new parent folder, or null for the top level. */
	parentId: NoteId.nullable(),
	/** Where among the new siblings; past the end means last. */
	index: z.number().int().nonnegative(),
});
export type NoteMoveInput = z.infer<typeof NoteMoveInput>;

export const NoteSetTagsInput = z.object({ id: NoteId, tags: NoteTags });
export type NoteSetTagsInput = z.infer<typeof NoteSetTagsInput>;

export const NoteSearchInput = z.object({
	/** Words that must all be found in the title, the tags or the text. May be empty when a tag is given. */
	query: z.string().max(200),
	tag: TagInput.optional(),
});
export type NoteSearchInput = z.infer<typeof NoteSearchInput>;

// The storage status (`NotesStatus`, `NotesStorageKind`) lives in notes-files.ts; `NoteStatus` there is the old name.

/**
 * The name of the Yjs shared type that holds a page's text (`ydoc.get("content", Y.XmlText)`, what Plate's Yjs plugin uses).
 * The server reads it to fill the search text and the JSON backup.
 */
export const NOTES_YJS_CONTENT_KEY = "content";

/**
 * The type of the message, beside y-websocket's sync and awareness, with which neod says whether it takes this socket's
 * changes: a 0 (they are dropped: view only on this network, an unlock that ended) or a 1.
 */
export const NOTES_ACCESS_MESSAGE = 4;

/** Close codes of `/ws/notes/:id` (the standard ones, plus 4xxx for what the client must act on). */
export const NOTES_CLOSE = {
	/** The note is too big or a message was: do not retry the same data. */
	TOO_BIG: 1009,
	/** The server is stopping or restarting: reconnect. */
	GOING_AWAY: 1001,
	/** A frame could not be read. */
	BAD_FRAME: 1007,
	/** The session ended: sign in again. */
	UNAUTHENTICATED: 4401,
	/** The access policy no longer lets this network read the page: do not connect again. */
	FORBIDDEN: 4403,
	/** The page was moved to the trash or deleted. */
	GONE: 4404,
} as const;

/** The limits with plain number types, for a caller that overrides some of them (tests). */
export type NotesLimits = {
	-readonly [K in keyof typeof NOTES_LIMITS]: number;
};
