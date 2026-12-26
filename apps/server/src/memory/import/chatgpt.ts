import { z } from "zod";
import {
	type Chat,
	type ChatMessage,
	checked,
	missing,
	Refused,
} from "./chat.js";

// One chat of a ChatGPT export (`conversations.json`, or `conversations-NNN.json` since 2026). OpenAI documents no schema;
// this is what public readers of the export describe: `mapping` is a tree of messages, `current_node` the end of the branch the
// app shows. Only that branch is taken, and of it what was typed and answered: no hidden instructions, no tools, no files.

const Message = z.looseObject({
	id: z.string().min(1),
	author: z.looseObject({ role: z.string() }),
	create_time: z.number().nullish(),
	content: z.looseObject({
		content_type: z.string(),
		parts: z.array(z.unknown()).nullish(),
	}),
	metadata: z
		.looseObject({
			attachments: z.array(z.unknown()).nullish(),
			is_visually_hidden_from_conversation: z.boolean().nullish(),
		})
		.nullish(),
	recipient: z.string().nullish(),
	weight: z.number().nullish(),
});
type Message = z.infer<typeof Message>;

const Conversation = z.looseObject({
	id: z.string().nullish(),
	conversation_id: z.string().nullish(),
	title: z.string().nullish(),
	create_time: z.number().nullish(),
	update_time: z.number().nullish(),
	current_node: z.string().nullish(),
	// checked node by node (`checked`)
	mapping: z.record(z.string(), z.unknown()),
});

const Node = z.looseObject({
	parent: z.string().nullish(),
	message: Message.nullish(),
});

/** Content types that are what a person typed or read. */
const SPOKEN = new Set(["text", "multimodal_text"]);

/** Whether the message is part of the chat as the person sees it: theirs, or an answer to them. */
const shown = (message: Message) =>
	(message.author.role === "user" || message.author.role === "assistant") &&
	(message.recipient ?? "all") === "all" &&
	message.weight !== 0 &&
	message.metadata?.is_visually_hidden_from_conversation !== true &&
	SPOKEN.has(message.content.content_type);

/** A tool call, a tool's output or reasoning: left out and counted. Instructions of the service are not counted. */
const working = (message: Message) =>
	message.author.role !== "system" &&
	message.metadata?.is_visually_hidden_from_conversation !== true &&
	message.weight !== 0 &&
	!shown(message);

/** The words of a message, and how many of its parts were files (pictures, sound). */
function read(message: Message): { text: string; files: number } {
	const { parts } = message.content;
	if (!parts) throw missing("chatgpt", "parts");
	const words: string[] = [];
	let files = 0;
	for (const part of parts) {
		if (typeof part === "string") words.push(part);
		else if (part !== null && typeof part === "object") {
			const { content_type: type, text } = part as {
				content_type?: unknown;
				text?: unknown;
			};
			// what was said aloud, written down
			if (type === "audio_transcription" && typeof text === "string")
				words.push(text);
			else if (typeof type === "string" && type.includes("asset_pointer"))
				files++;
		}
	}
	return { text: words.filter((w) => w !== "").join("\n\n"), files };
}

export function readChatgpt(value: unknown): Chat {
	const chat = checked("chatgpt", Conversation, value);
	const id = chat.conversation_id || chat.id;
	if (!id) throw missing("chatgpt", "id");
	const created = chat.create_time ?? chat.update_time;
	if (created == null) throw missing("chatgpt", "create_time");
	const mapping = new Map(
		Object.entries(chat.mapping).map(([key, node]) => [
			key,
			checked("chatgpt", Node, node, "mapping"),
		]),
	);
	const nodes = [...mapping];
	if (chat.current_node == null && nodes.some(([, node]) => node.message))
		throw missing("chatgpt", "current_node");

	// from the end of the shown branch up to the root
	const path: string[] = [];
	const on = new Set<string>();
	for (let at = chat.current_node ?? null; at !== null; ) {
		const node = mapping.get(at);
		if (!node || on.has(at))
			throw new Refused(
				"The messages of a chat in this ChatGPT export do not fit together. Nothing was imported.",
			);
		on.add(at);
		path.push(at);
		at = node.parent ?? null;
	}
	path.reverse();

	const messages: ChatMessage[] = [];
	let attachments = 0;
	let otherParts = 0;
	let last = Math.round(created * 1000);
	for (const key of path) {
		const message = mapping.get(key)?.message;
		if (!message) continue;
		if (!shown(message)) {
			if (working(message)) otherParts++;
			continue;
		}
		const { text, files } = read(message);
		// a file stands in the parts, in the metadata, or both
		attachments += Math.max(files, message.metadata?.attachments?.length ?? 0);
		if (text.trim() === "") continue;
		if (message.create_time != null)
			last = Math.round(message.create_time * 1000);
		messages.push({
			id: message.id,
			role: message.author.role as "user" | "assistant",
			at: last,
			text,
		});
	}
	let otherVersions = 0;
	for (const [key, node] of nodes)
		if (!on.has(key) && node.message && shown(node.message)) otherVersions++;
	return {
		id,
		title: chat.title ?? "",
		messages,
		attachments,
		otherVersions,
		otherParts,
	};
}
