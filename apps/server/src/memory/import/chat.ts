import type { MemoryChatSource } from "@neo/shared";
import type { z } from "zod";

// What both readers give: the messages of one chat as the owner last saw it, without files and tools.

/**
 * The file is not taken. The message is one plain sentence for the owner; it never holds a word of the file (names of fields
 * the readers ask for are ours).
 */
export class Refused extends Error {
	constructor(sentence: string) {
		super(sentence);
		this.name = "Refused";
	}
}

export interface ChatMessage {
	/** The service's id of the message. */
	id: string;
	role: "user" | "assistant";
	at: number;
	text: string;
}

export interface Chat {
	/** The service's id of the chat. */
	id: string;
	title: string;
	messages: ChatMessage[];
	/** Files that were part of the chat. */
	attachments: number;
	/** Messages of versions of the chat that are not shown. */
	otherVersions: number;
	/** Tool calls, tool results, reasoning. */
	otherParts: number;
}

export const SERVICE: Record<MemoryChatSource, string> = {
	chatgpt: "ChatGPT",
	"claude-web": "Claude",
};

export const missing = (source: MemoryChatSource, field: string) =>
	new Refused(
		`A chat in this file has no readable "${field}", so neod cannot read this ${SERVICE[source]} export. Nothing was imported.`,
	);

/** A chat checked against what is read of it; more fields may be there. */
export function checked<T>(
	source: MemoryChatSource,
	schema: z.ZodType<T>,
	value: unknown,
): T {
	const result = schema.safeParse(value);
	if (result.success) return result.data;
	// the last part of the path that is a field's name: the others are ids of the file
	const field = result.error.issues[0]?.path
		.filter(
			(part): part is string =>
				typeof part === "string" && /^[a-z_]{1,40}$/.test(part),
		)
		.at(-1);
	throw missing(source, field ?? "chat");
}
