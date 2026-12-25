import { memoryProjectsOf } from "@neo/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantMessage } from "../db/schema.js";

// What a memory tool gave the Assistant stays in its chat: a copy of Memory. When a project's data is deleted, that copy
// goes too. The call and its result stay, because the API wants one for the other; only what they held is replaced. The
// model's reasoning from there on goes with it: it may repeat what was read, and the API checks it against the messages
// before it. An answer that says a fact in its own words stays.

export const MEMORY_REMOVED = "(removed from Memory)";

type Part = { type: string } & Record<string, unknown>;

const isMemoryCall = (part: Part) => part.type.startsWith("tool-memory_");

/** A memory call whose content was taken out. */
export const isRemovedMemory = (part: Part): boolean =>
	isMemoryCall(part) &&
	(part.input as { removed?: unknown } | undefined)?.removed === MEMORY_REMOVED;

/** Replaces what memory calls about `projects` held, in every chat. Returns how many. */
export function scrubMemory(db: Db, projects: string[]): number {
	if (projects.length === 0) return 0;
	const gone = new Set(projects);
	const holds = (part: Part) => {
		if (!isMemoryCall(part) || isRemovedMemory(part)) return false;
		const asked = (part.input as { project?: unknown } | undefined)?.project;
		if (typeof asked === "string" && gone.has(asked)) return true;
		const text = (part.output as { text?: unknown } | undefined)?.text;
		return (
			typeof text === "string" &&
			memoryProjectsOf(text).some((id) => gone.has(id))
		);
	};
	const without = (part: Part): Part => {
		const { errorText, callProviderMetadata, ...kept } = part;
		return {
			...(kept as Part),
			...(callProviderMetadata !== undefined && { callProviderMetadata }),
			input: { removed: MEMORY_REMOVED },
			...(part.output !== undefined && { output: { text: MEMORY_REMOVED } }),
			...(errorText !== undefined && { errorText: MEMORY_REMOVED }),
		};
	};
	const chats = db
		.selectDistinct({ id: assistantMessage.chatId })
		.from(assistantMessage)
		.where(sql`instr(${assistantMessage.content}, '"tool-memory_') > 0`)
		.all()
		.map((chat) => chat.id);
	if (chats.length === 0) return 0;
	let removed = 0;
	db.transaction(() => {
		for (const chat of chats) {
			let after = false;
			const messages = db
				.select()
				.from(assistantMessage)
				.where(eq(assistantMessage.chatId, chat))
				// in the order they were stored: a message comes after the one it answers
				.orderBy(asc(sql`rowid`))
				.all();
			for (const message of messages) {
				const content: Part[] = [];
				let changed = false;
				for (const part of message.content) {
					if (holds(part)) {
						content.push(without(part));
						removed += 1;
						after = true;
						changed = true;
					} else if (after && part.type === "reasoning") changed = true;
					else content.push(part);
				}
				if (changed)
					db.update(assistantMessage)
						.set({ content })
						.where(eq(assistantMessage.id, message.id))
						.run();
			}
		}
	});
	// the log of the database holds the old pages until here
	if (removed > 0) db.$client.pragma("wal_checkpoint(TRUNCATE)");
	return removed;
}
