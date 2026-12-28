import { memoryProjectsOf } from "@neo/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantMessage } from "../db/schema.js";
import { noteRef, withoutNoteLines } from "./memory.js";

// What a memory tool gave the Assistant stays in its chat: a copy of Memory. When a project's data or a fact is deleted,
// that copy goes too. The call and its result stay, because the API wants one for the other; only what they held is
// replaced. The model's reasoning from there on goes with it: it may repeat what was read, and the API checks it against
// the messages before it. What was written freely in a chat stays.

export const MEMORY_REMOVED = "(removed from Memory)";

type Part = { type: string } & Record<string, unknown>;

const isMemoryCall = (part: Part) => part.type.startsWith("tool-memory_");

/** A memory call whose content was taken out. */
export const isRemovedMemory = (part: Part): boolean =>
	isMemoryCall(part) &&
	(part.input as { removed?: unknown } | undefined)?.removed === MEMORY_REMOVED;

const withoutContent = (part: Part): Part => {
	const { errorText, callProviderMetadata, ...kept } = part;
	return {
		...(kept as Part),
		...(callProviderMetadata !== undefined && { callProviderMetadata }),
		input: { removed: MEMORY_REMOVED },
		...(part.output !== undefined && { output: { text: MEMORY_REMOVED } }),
		...(errorText !== undefined && { errorText: MEMORY_REMOVED }),
	};
};

/**
 * Rewrites the parts of every chat: `change` gives a part without what has to go, or nothing for a part that stays. Only
 * chats that hold one of `marks` are read. Returns how many parts changed.
 */
function scrub(
	db: Db,
	marks: string[],
	change: (part: Part) => Part | undefined,
): number {
	const chats = db
		.selectDistinct({ id: assistantMessage.chatId })
		.from(assistantMessage)
		.where(
			sql.join(
				marks.map(
					(mark) => sql`instr(${assistantMessage.content}, ${mark}) > 0`,
				),
				sql` OR `,
			),
		)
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
					const next = change(part);
					if (next) {
						content.push(next);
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

/** Replaces what memory calls about `projects` held, in every chat. Returns how many. */
export function scrubMemory(db: Db, projects: string[]): number {
	if (projects.length === 0) return 0;
	const gone = new Set(projects);
	return scrub(db, ['"tool-memory_'], (part) => {
		if (!isMemoryCall(part) || isRemovedMemory(part)) return undefined;
		const asked = (part.input as { project?: unknown } | undefined)?.project;
		const output = part.output as
			| { text?: unknown; projects?: unknown }
			| undefined;
		// what the text's header names, and what is named beside it (the words a view holds)
		const named = [
			...(typeof output?.text === "string"
				? memoryProjectsOf(output.text)
				: []),
			...(Array.isArray(output?.projects) ? output.projects : []),
		];
		const holds =
			(typeof asked === "string" && gone.has(asked)) ||
			named.some((id) => typeof id === "string" && gone.has(id));
		return holds ? withoutContent(part) : undefined;
	});
}

/**
 * The same for single facts: every memory call that names one of them or the note it was, and their line in the
 * Assistant's context notes (as `noteLine` wrote it).
 */
export function scrubFacts(
	db: Db,
	facts: { id: string; noteId: string | null }[],
): number {
	if (facts.length === 0) return 0;
	const notes = facts.flatMap((fact) => (fact.noteId ? [fact.noteId] : []));
	const marks = [
		...facts.map((fact) => fact.id),
		// a call that only named the note, as "Remembered (…)" does
		...notes.map(noteRef),
	];
	return scrub(
		db,
		['"tool-memory_', ...(notes.length > 0 ? ["[memory "] : [])],
		(part) => {
			if (part.type === "text") {
				const text = String(part.text);
				const next = withoutNoteLines(text, notes, MEMORY_REMOVED);
				return next === text ? undefined : { ...part, text: next };
			}
			if (!isMemoryCall(part) || isRemovedMemory(part)) return undefined;
			const held = JSON.stringify([part.input, part.output, part.errorText]);
			return marks.some((mark) => held.includes(mark))
				? withoutContent(part)
				: undefined;
		},
	);
}
