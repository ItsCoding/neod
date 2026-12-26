import { createHash } from "node:crypto";
import {
	blankAssignments,
	MEMORY_TEXT_MAX,
	MEMORY_TITLE_MAX,
	type MemoryChatSource,
	type MemoryImportPreview,
	type MemoryRow,
	memoryLine,
} from "@neo/shared";
import { cleanRow, cleanTitle } from "../clean.js";
import { type Chat, Refused } from "./chat.js";
import { readChatgpt } from "./chatgpt.js";
import { readClaudeWeb } from "./claude-web.js";
import { openExport } from "./export-zip.js";
import { type ElementLimits, listElements } from "./json-list.js";

// Reads a staged export: a first time to check all of it and count (`check`), a second time to hand out its chats (`import`).
// So a file that is wrong anywhere is refused before anything is stored. It runs in a worker (`reader.ts`).

export interface ReadRequest {
	/** The staged ZIP. */
	path: string;
	mode: "check" | "import";
	/** A time later than this is taken as this. */
	now: number;
}

/** A chat as it is stored: every text has been through the cutting of secrets. */
export interface CutChat {
	/** What the chat is known again by, for one service. */
	key: string;
	title: string;
	rows: MemoryRow[];
	lastAt: number;
}

export type ReadEvent =
	| { type: "progress"; percent: number }
	| { type: "chat"; chat: CutChat; percent: number }
	| { type: "done"; preview: MemoryImportPreview }
	| { type: "refused"; message: string };

/**
 * The most one chat of the file may hold; a larger one is left out and counted. A real chat nests about eight deep and has
 * some ten objects for a message.
 */
export const CHAT_LIMITS: ElementLimits = {
	chars: 16 * 1024 ** 2,
	depth: 100,
	containers: 500_000,
};
const CHATS_MAX = 100_000;
const MESSAGES_MAX = 2_000_000;

const TOO_MANY =
	"This export holds more chats than neod takes at once. Nothing was imported.";
const UNKNOWN =
	"This is not an export of ChatGPT or Claude that neod can read. Nothing was imported.";

const hash = (...parts: string[]) =>
	createHash("sha256").update(JSON.stringify(parts)).digest("base64url");

/** Which service a chat is of, by the field only that one has. */
function sourceOf(value: unknown): MemoryChatSource {
	if (value !== null && typeof value === "object") {
		if (Object.hasOwn(value, "mapping")) return "chatgpt";
		if (Object.hasOwn(value, "chat_messages")) return "claude-web";
	}
	throw new Refused(UNKNOWN);
}

const READERS = { chatgpt: readChatgpt, "claude-web": readClaudeWeb };

/** Every text of a chat through the second pass; neod's is the only one these texts get. */
function cutChat(source: MemoryChatSource, chat: Chat, now: number): CutChat {
	const rows: MemoryRow[] = [];
	for (const message of chat.messages) {
		const row = cleanRow(
			{
				uuid: hash("message", source, chat.id, message.id),
				at: Math.max(0, message.at),
				kind: message.role === "user" ? "message" : "answer",
				// no `typed`: nothing of an import is ever the owner's word
				text: message.text,
			},
			now,
		);
		// pasted files of names and values, which the pass keeps for what commands printed
		const text = blankAssignments(row.text).slice(0, MEMORY_TEXT_MAX);
		if (text.trim() !== "") rows.push({ ...row, text });
	}
	const title = blankAssignments(cleanTitle(memoryLine(chat.title)));
	return {
		key: hash("chat", source, chat.id),
		title: memoryLine(title).slice(0, MEMORY_TITLE_MAX),
		rows,
		lastAt: rows.reduce((last, row) => Math.max(last, row.at), 0),
	};
}

export async function* readExport(
	request: ReadRequest,
): AsyncGenerator<ReadEvent> {
	try {
		const zip = await openExport(request.path);
		try {
			const total = zip.entries.reduce((sum, e) => sum + e.size, 0);
			let done = 0;
			const percent = () =>
				total === 0 ? 100 : Math.min(100, Math.floor((done * 100) / total));
			let source: MemoryChatSource | undefined;
			const preview = {
				chats: 0,
				messages: 0,
				firstAt: Number.MAX_SAFE_INTEGER,
				lastAt: 0,
				attachments: 0,
				empty: 0,
				tooLarge: 0,
				otherVersions: 0,
				otherParts: 0,
			};
			let seen = 0;
			let said = 0;
			for (const entry of zip.entries) {
				const counted = async function* () {
					for await (const chunk of zip.stream(entry)) {
						done += chunk.length;
						yield chunk;
					}
				};
				for await (const element of listElements(counted(), CHAT_LIMITS)) {
					if (++seen > CHATS_MAX) throw new Refused(TOO_MANY);
					if (element === null) {
						preview.tooLarge++;
						continue;
					}
					let value: unknown;
					try {
						value = JSON.parse(element);
					} catch {
						throw new Refused(
							"A chat in this file is not valid JSON. Nothing was imported.",
						);
					}
					const found = sourceOf(value);
					if (source && found !== source) throw new Refused(UNKNOWN);
					source = found;
					const chat = READERS[found](value);
					preview.messages += chat.messages.length;
					if (preview.messages > MESSAGES_MAX) throw new Refused(TOO_MANY);
					if (request.mode === "import") {
						yield {
							type: "chat",
							chat: cutChat(found, chat, request.now),
							percent: percent(),
						};
						continue;
					}
					preview.attachments += chat.attachments;
					preview.otherVersions += chat.otherVersions;
					preview.otherParts += chat.otherParts;
					if (chat.messages.length === 0) preview.empty++;
					else preview.chats++;
					for (const message of chat.messages) {
						const at = Math.max(0, Math.min(message.at, request.now));
						preview.firstAt = Math.min(preview.firstAt, at);
						preview.lastAt = Math.max(preview.lastAt, at);
					}
					// by the bytes read: a few large chats say how far it is as well as many small ones
					if (percent() > said) {
						said = percent();
						yield { type: "progress", percent: said };
					}
				}
			}
			if (!source || (request.mode === "check" && preview.chats === 0))
				throw new Refused(
					preview.tooLarge === 0
						? "This export holds no chat with a message. Nothing was imported."
						: preview.empty === 0
							? "Every chat in this export is too large to import. Nothing was imported."
							: "No chat in this export could be imported: each holds no message or is too large. Nothing was imported.",
				);
			yield {
				type: "done",
				preview: {
					source,
					...preview,
					firstAt: Math.min(preview.firstAt, preview.lastAt),
				},
			};
		} finally {
			await zip.close();
		}
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		yield { type: "refused", message: error.message };
	}
}
