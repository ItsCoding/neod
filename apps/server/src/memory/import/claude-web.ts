import { z } from "zod";
import { type Chat, type ChatMessage, checked, missing } from "./chat.js";

// One chat of a claude.ai export (`conversations.json`). Anthropic documents no schema; this is what public readers of the
// export describe: `chat_messages` in the order they were written, each with `sender`, `content` blocks and its files. Only
// the text blocks are taken: no thinking, no tools, and nothing of a file, not even the text taken out of it.

// The lists are checked entry by entry (`checked`).
const Block = z.looseObject({ type: z.string(), text: z.string().nullish() });

const Message = z.looseObject({
	uuid: z.string().min(1),
	sender: z.string(),
	created_at: z.string(),
	text: z.string().nullish(),
	content: z.array(z.unknown()).nullish(),
	attachments: z.array(z.unknown()).nullish(),
	files: z.array(z.unknown()).nullish(),
});

const Conversation = z.looseObject({
	uuid: z.string().min(1),
	name: z.string().nullish(),
	created_at: z.string(),
	chat_messages: z.array(z.unknown()),
});

function time(value: string, field: string): number {
	const at = Date.parse(value);
	if (!Number.isFinite(at) || at < 0) throw missing("claude-web", field);
	return at;
}

export function readClaudeWeb(value: unknown): Chat {
	const chat = checked("claude-web", Conversation, value);
	time(chat.created_at, "created_at");
	const messages: ChatMessage[] = [];
	let attachments = 0;
	let otherParts = 0;
	for (const entry of chat.chat_messages) {
		const message = checked("claude-web", Message, entry, "chat_messages");
		if (message.content === undefined && message.text === undefined)
			throw missing("claude-web", "content");
		const at = time(message.created_at, "created_at");
		attachments +=
			(message.attachments?.length ?? 0) + (message.files?.length ?? 0);
		const role =
			message.sender === "human"
				? "user"
				: message.sender === "assistant"
					? "assistant"
					: undefined;
		if (!role) {
			otherParts++;
			continue;
		}
		const blocks = (message.content ?? []).map((block) =>
			checked("claude-web", Block, block, "content"),
		);
		otherParts += blocks.filter((block) => block.type !== "text").length;
		// without blocks the message's own text; with them that text repeats the tools' places
		const text =
			blocks.length === 0
				? (message.text ?? "")
				: blocks
						.filter((block) => block.type === "text")
						.map((block) => block.text ?? "")
						.filter((words) => words !== "")
						.join("\n\n");
		if (text.trim() === "") continue;
		messages.push({ id: message.uuid, role, at, text });
	}
	return {
		id: chat.uuid,
		title: chat.name ?? "",
		messages,
		attachments,
		otherVersions: 0,
		otherParts,
	};
}
