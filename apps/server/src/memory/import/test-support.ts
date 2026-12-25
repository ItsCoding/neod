import { type BuildZipEntry, buildZip } from "../../files/zip-test-support.js";

// Made-up exports of ChatGPT and claude.ai for the tests of the import: no real chat and no real person.

/** Seconds, as ChatGPT writes times. */
export const SECOND = 1_790_000_000;

export interface Said {
	id: string;
	role?: string;
	text?: string;
	/** Seconds after `SECOND`. */
	at?: number;
	/** Further fields of the message, over the made ones. */
	more?: Record<string, unknown>;
}

/** A ChatGPT chat whose shown branch is `said`, in order; `branches` hang below the message with the id they name. */
export function chatgptChat(
	id: string,
	said: Said[],
	extra: {
		title?: string;
		branches?: { under: string; said: Said }[];
		more?: Record<string, unknown>;
	} = {},
) {
	const message = (s: Said) => ({
		id: s.id,
		author: { role: s.role ?? "user", metadata: {} },
		create_time: SECOND + (s.at ?? 0),
		content: { content_type: "text", parts: [s.text ?? `text of ${s.id}`] },
		recipient: "all",
		weight: 1,
		metadata: {},
		...s.more,
	});
	const mapping: Record<string, unknown> = {
		root: { id: "root", parent: null, message: null, children: [] },
	};
	let parent = "root";
	for (const s of said) {
		mapping[s.id] = { id: s.id, parent, message: message(s) };
		parent = s.id;
	}
	for (const branch of extra.branches ?? [])
		mapping[branch.said.id] = {
			id: branch.said.id,
			parent: branch.under,
			message: message(branch.said),
		};
	return {
		title: extra.title ?? `Chat ${id}`,
		create_time: SECOND,
		update_time: SECOND + 60,
		conversation_id: id,
		id,
		current_node: parent,
		mapping,
		brand_new_field: { anything: true },
		...extra.more,
	};
}

export const iso = (seconds: number) =>
	new Date((SECOND + seconds) * 1000).toISOString();

export function claudeChat(
	id: string,
	said: Said[],
	extra: { title?: string; more?: Record<string, unknown> } = {},
) {
	return {
		uuid: id,
		name: extra.title ?? `Chat ${id}`,
		summary: "",
		created_at: iso(0),
		updated_at: iso(60),
		account: { uuid: "account-1" },
		chat_messages: said.map((s) => ({
			uuid: s.id,
			sender: s.role === "assistant" ? "assistant" : (s.role ?? "human"),
			text: s.text ?? `text of ${s.id}`,
			content: [{ type: "text", text: s.text ?? `text of ${s.id}` }],
			created_at: iso(s.at ?? 0),
			updated_at: iso(s.at ?? 0),
			attachments: [],
			files: [],
			...s.more,
		})),
		...extra.more,
	};
}

export const json = (value: unknown) => Buffer.from(JSON.stringify(value));

/** An export ZIP with these chats, and the files an export holds beside them. */
export const exportZip = (
	chats: unknown[],
	extra: BuildZipEntry[] = [],
	name = "conversations.json",
) =>
	buildZip([
		{ name, data: json(chats), method: 8 },
		{ name: "user.json", data: json({ email: "user@example.com" }) },
		...extra,
	]);
