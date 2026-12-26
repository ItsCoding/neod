import { z } from "zod";
import { MemoryId } from "./memory.js";
import {
	MEMORY_NOTE_FILE_MAX,
	MEMORY_NOTE_FILES_MAX,
	MEMORY_NOTE_TEXT_MAX,
	MEMORY_NOTE_TITLE_MAX,
	MemoryNoteKind,
	summaryParts,
} from "./memory-notes.js";

// The import from claude-mem: what its local service answers, and how that becomes running notes and session summaries. Its
// addresses are its inside and no promise, so an answer is taken when it holds every field that is read here (more may come),
// and refused as a whole when one is missing. What it holds is content that a model wrote: it goes through the same gate and
// the same second pass as any note, and is never the owner's word.

/** A list value as claude-mem keeps it: JSON in a text, or a list already. */
const Listed = z.union([z.string(), z.array(z.unknown())]).nullable();
const Words = z.string().nullable();

const Observation = z.looseObject({
	id: z.number().int(),
	memory_session_id: z.string(),
	project: Words,
	type: z.string(),
	title: Words,
	subtitle: Words,
	narrative: Words,
	text: Words,
	facts: Listed,
	files_read: Listed,
	files_modified: Listed,
	content_hash: z.string().min(1),
	created_at_epoch: z.number().nonnegative(),
});

/** `GET /api/observations`: only for the newest number. */
export const ClaudeMemObservationList = z.looseObject({
	items: z.array(z.looseObject({ id: z.number().int() })),
	hasMore: z.boolean(),
});

/** `POST /api/observations/batch`. */
export const ClaudeMemObservations = z.array(Observation);
export type ClaudeMemObservation = z.infer<typeof Observation>;

const Summary = z.looseObject({
	id: z.number().int(),
	/** Claude Code's id of the session. */
	session_id: z.string(),
	project: Words,
	request: Words,
	completed: Words,
	learned: Words,
	next_steps: Words,
	created_at_epoch: z.number().nonnegative(),
});

/** `GET /api/summaries`. */
export const ClaudeMemSummaryList = z.looseObject({
	items: z.array(Summary),
	hasMore: z.boolean(),
});
export type ClaudeMemSummary = z.infer<typeof Summary>;

/** `POST /api/sdk-sessions/batch`. */
export const ClaudeMemSessions = z.array(
	z.looseObject({
		memory_session_id: Words,
		content_session_id: z.string(),
	}),
);
export type ClaudeMemSessions = z.infer<typeof ClaudeMemSessions>;

// ---------------------------------------------------------------------------------------------------------------- what comes in

const At = z.number().int().nonnegative();

/** A note as a computer sends it from an import: who and which session it is of, neod says. */
export const MemoryImportedNote = z.strictObject({
	kind: MemoryNoteKind,
	title: z.string().min(1).max(MEMORY_NOTE_TITLE_MAX),
	text: z.string().min(1).max(MEMORY_NOTE_TEXT_MAX),
	files: z
		.array(z.string().min(1).max(MEMORY_NOTE_FILE_MAX))
		.max(MEMORY_NOTE_FILES_MAX),
	at: At,
});
export type MemoryImportedNote = z.infer<typeof MemoryImportedNote>;

export const MemoryImportedSummary = z.strictObject({
	...summaryParts,
	at: At,
});
export type MemoryImportedSummary = z.infer<typeof MemoryImportedSummary>;

// The mapping itself is in `memory-claude-mem-map.ts`: the plugin does it on the computer and takes no package.
export {
	isObservation,
	isSummary,
	type MemoryImportLeft,
	mapObservation,
	mapSummary,
} from "./memory-claude-mem-map.js";

// ------------------------------------------------------------------------------------------------------------------------- keys

/** SHA-256 in hex of the parts as a JSON list, so that no part can run into the next. */
async function keyOf(parts: (string | number)[]): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(parts)),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/** What a note of an import is known again by: the same note from any computer gives the same key. */
export const importKey = (projectId: string, contentHash: string) =>
	keyOf(["note", projectId, contentHash]);

export const summaryImportKey = (
	projectId: string,
	sessionId: string,
	createdAt: number,
) => keyOf(["summary", projectId, sessionId, createdAt]);

// ------------------------------------------------------------------------------------------------------------------- web chats

// A ZIP the owner got from ChatGPT or claude.ai. Its chats become conversations of no computer: each service stands as a
// computer of its own, which is never listed as one and has no access. So deleting "by computer" takes all chats of a
// service, and deleting by project and computer those of one project.

export const MemoryChatSource = z.enum(["chatgpt", "claude-web"]);
export type MemoryChatSource = z.infer<typeof MemoryChatSource>;

/** The device id the chats of a service are stored and deleted under. */
export const MEMORY_IMPORT_DEVICE: Record<MemoryChatSource, string> = {
	chatgpt: "import-chatgpt",
	"claude-web": "import-claude-web",
};

/** Which service a conversation's "computer" stands for; undefined: a real computer. */
export const importSourceOf = (device: string): MemoryChatSource | undefined =>
	MemoryChatSource.options.find(
		(source) => MEMORY_IMPORT_DEVICE[source] === device,
	);

/** The largest ZIP taken. */
export const MEMORY_IMPORT_ZIP_MAX = 8 * 1024 ** 3;
/**
 * Where the signed-in browser sends the ZIP (`PUT`, the bytes as the body), whole or in parts. A part: the first one to this
 * address with the size of the whole file in the total header; each next one to `<this>/<id>` with the offset header, in
 * order. Every answer is `MemoryImportReceived`. A part at a wrong offset gets 409 with `received`; a part that was cut off
 * is sent again. When all is there neod looks through the file.
 */
export const MEMORY_IMPORT_PATH = "/api/memory/import";
export const MEMORY_IMPORT_TOTAL_HEADER = "x-neo-total";
export const MEMORY_IMPORT_OFFSET_HEADER = "x-neo-offset";
/** What a browser sends at once: a Cloudflare tunnel takes about 100 MB in one request. */
export const MEMORY_IMPORT_PART_BYTES = 8 * 1024 ** 2;
/** The largest part neod takes. */
export const MEMORY_IMPORT_PART_MAX = 64 * 1024 ** 2;

export const MemoryImportReceived = z.strictObject({
	id: MemoryId,
	/** Bytes of the file neod has: where the next part starts. */
	received: z.number().int().nonnegative(),
});
export type MemoryImportReceived = z.infer<typeof MemoryImportReceived>;

const Number_ = z.number().int().nonnegative();

/** What an export holds, from a look through all of it. Nothing is stored yet. */
export const MemoryImportPreview = z.strictObject({
	source: MemoryChatSource,
	/** Chats with something to import. */
	chats: Number_,
	messages: Number_,
	/** When the oldest and the newest message were written. */
	firstAt: Number_,
	lastAt: Number_,
	/** Files that were part of chats. They are left out. */
	attachments: Number_,
	/** Chats with no message to import. */
	empty: Number_,
	/** Chats too large to read; they are left out. */
	tooLarge: Number_,
	/** Messages of earlier versions of a chat (edited or answered again); only the version shown last is imported. */
	otherVersions: Number_,
	/** Tool calls, tool results and reasoning. They are left out. */
	otherParts: Number_,
});
export type MemoryImportPreview = z.infer<typeof MemoryImportPreview>;

/** What one import did, in numbers. */
export const MemoryImportReport = z.strictObject({
	source: MemoryChatSource,
	/** New chats. */
	added: Number_,
	/** Chats that were there and got new messages. */
	updated: Number_,
	/** Chats that were there with all their messages. */
	unchanged: Number_,
	/** Messages stored. */
	messages: Number_,
	attachments: Number_,
	left: z.strictObject({
		/** The owner deleted these, or the keep time took them. */
		deleted: Number_,
		/** Older than the keep time. */
		old: Number_,
		/** Nothing to import in them. */
		empty: Number_,
		/** In a project that is blocked. */
		blocked: Number_,
		/** Too large to read. */
		tooLarge: Number_,
	}),
	/** When the import ended. */
	at: Number_,
});
export type MemoryImportReport = z.infer<typeof MemoryImportReport>;

export const MemoryImportState = z.enum([
	/** Nothing is there; `report` is the last import's. */
	"idle",
	"uploading",
	/** The ZIP is looked through. */
	"checking",
	/** `preview` is there; the owner chooses where the chats belong. */
	"ready",
	"importing",
	"done",
	/** Ended before the end; `reason` says why. Importing again adds what is missing. */
	"stopped",
	/** The file is not taken; `message` says why in one sentence. Nothing was imported. */
	"refused",
]);
export type MemoryImportState = z.infer<typeof MemoryImportState>;

export const MemoryImportStatus = z.strictObject({
	state: MemoryImportState,
	/** The upload the state is of. */
	id: MemoryId.nullable(),
	/** How far the look or the import is, 0 to 100. */
	percent: z.number().int().min(0).max(100),
	preview: MemoryImportPreview.nullable(),
	/** The project chosen for new chats; null: none, or not chosen yet. */
	project: MemoryId.nullable(),
	report: MemoryImportReport.nullable(),
	reason: z.enum(["cancelled", "deletion", "storage", "failed"]).nullable(),
	message: z.string().max(300).nullable(),
});
export type MemoryImportStatus = z.infer<typeof MemoryImportStatus>;

/** `project`: where new chats go; null: a project of their own that no computer sees ("only the owner's memory"). */
export const MemoryImportStart = z.strictObject({
	id: MemoryId,
	project: MemoryId.nullable(),
});
export type MemoryImportStart = z.infer<typeof MemoryImportStart>;

/** The monthly reminder to import web chats again: off at first; `due` while a month has passed. */
export const MemoryChatReminder = z.strictObject({
	on: z.boolean(),
	due: z.boolean(),
});
export type MemoryChatReminder = z.infer<typeof MemoryChatReminder>;
