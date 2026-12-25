import {
	MEMORY_TEXT_MAX,
	type MemoryViewRow,
	removeSecrets,
} from "@neo/shared";
import { markedText } from "../../assistant/pasted.js";
import { createStore } from "../../assistant/store.js";
import type { Db } from "../../db/open.js";

// What of an Assistant chat goes into a call that draws facts: the owner's messages and the answers, nothing else. No
// context note, no tool call or result, no reasoning, no attachment. Who wrote a row comes from the message's role, never
// from its text.

/** A call of a memory tool, in the parts of a message. */
const looked = (part: { type: string } & Record<string, unknown>) =>
	part.type.startsWith("tool-memory_") ||
	String(part.toolName ?? "").startsWith("memory_");

/**
 * The messages after `since` of the branch the chat shows, numbered from 1; `uuid` is the message. Empty while an answer
 * is still being written.
 */
export function chatRows(
	db: Db,
	chatId: string,
	since: number,
	/** For drawing: what was pasted into the owner's message stands inside `<pasted_content>`. */
	marked = false,
): MemoryViewRow[] {
	const chats = createStore(db);
	const leaf = chats.getChat(chatId)?.leafId;
	if (!leaf) return [];
	const line = chats.path(chatId, leaf);
	if (line.some((message) => message.status === "streaming")) return [];
	const rows: MemoryViewRow[] = [];
	for (const message of line) {
		const { role } = message;
		if (message.createdAt <= since) continue;
		if (role !== "user" && role !== "assistant") continue;
		// an answer that looked in Memory repeats what neod knows, and may repeat what is deleted later
		if (message.content.some(looked)) continue;
		const all = message.content
			.filter((part) => part.type === "text")
			.map((part) =>
				marked && role === "user" ? markedText(part) : String(part.text ?? ""),
			)
			.join("\n\n")
			.trim();
		const text = removeSecrets(all).text;
		if (text === "") continue;
		const cut = text.length > MEMORY_TEXT_MAX;
		rows.push({
			number: rows.length + 1,
			uuid: message.id,
			at: message.createdAt,
			kind: role === "user" ? "message" : "answer",
			text: cut ? text.slice(0, MEMORY_TEXT_MAX) : text,
			...(cut ? { cut: true as const } : {}),
			...(role === "user" ? { typed: true as const } : {}),
		});
	}
	return rows;
}
