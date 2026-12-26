import { randomUUID } from "node:crypto";
import { memoryFactTold, memoryLine, NeoError } from "@neo/shared";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import {
	createMemory,
	type Memory as Notes,
	oneLine,
} from "../../assistant/memory.js";
import type { Db } from "../../db/open.js";
import { assistantChat, assistantMemory, memoryFact } from "../../db/schema.js";
import type { Facts, NoteMirror } from "./store.js";

// The Assistant's notes while Memory is on. The facts are the truth; `assistant_memory` stays as their exact mirror of the
// current facts of no project that a person or the Assistant wrote, so the pane, the context note and the two tools work as
// before, and switching Memory off loses nothing. At every start what was changed in the table while Memory was off is
// taken over.

/** Writes the old table as the fact store says. */
export function createNoteMirror(db: Db): NoteMirror {
	const rowOf = (id: string) =>
		db.select().from(assistantMemory).where(eq(assistantMemory.id, id)).get();
	return {
		put(noteId, fact) {
			const manual = memoryFactTold(fact.level);
			const have = rowOf(noteId);
			if (have) {
				// the note as it was written stays as it is while it says the same
				if (memoryLine(have.text) === fact.text && have.manual === manual)
					return;
				db.update(assistantMemory)
					.set({ text: fact.text, manual })
					.where(eq(assistantMemory.id, noteId))
					.run();
				return;
			}
			const chat =
				fact.source.type === "chat"
					? db
							.select({ id: assistantChat.id, title: assistantChat.title })
							.from(assistantChat)
							.where(eq(assistantChat.id, fact.source.chat))
							.get()
					: undefined;
			db.insert(assistantMemory)
				.values({
					id: noteId,
					text: fact.text,
					manual,
					sourceChatId: chat?.id ?? null,
					sourceTitle: chat?.title ? chat.title.slice(0, 200) : null,
					createdAt: fact.happenedAt,
				})
				.run();
		},
		drop(noteId) {
			db.delete(assistantMemory).where(eq(assistantMemory.id, noteId)).run();
		},
	};
}

export interface NotesDeps {
	db: Db;
	facts: Facts;
	clock: () => number;
	/** Whether facts can be sealed. Without that the notes work as before and nothing is moved. */
	ready(): boolean;
	newId?: () => string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

/** The notes with their facts: the same methods and limits as before. */
export type FactNotes = Notes & {
	/** Takes over what the table holds that the facts do not, and the other way round for what was removed. */
	sync(): { added: number; changed: number; removed: number };
};

export function createNotes(deps: NotesDeps): FactNotes {
	const { db, facts, clock, log } = deps;
	const plain = createMemory(db, clock, deps.newId ?? randomUUID);

	/** The current fact behind a note. */
	const factOf = (noteId: string) =>
		db
			.select({ id: memoryFact.id })
			.from(memoryFact)
			.where(
				and(eq(memoryFact.noteId, noteId), eq(memoryFact.state, "current")),
			)
			.get()?.id;

	const secret = () =>
		new NeoError(
			"INVALID",
			"It looks like a key or password, so it was not stored.",
		);

	/** An entry as the pane shows it: with the fact it can be opened by. */
	const shown = <T extends { id: string }>(entry: T) => {
		const fact = factOf(entry.id);
		return fact ? { ...entry, fact } : entry;
	};

	return {
		list: () => plain.list().map(shown),
		get(id) {
			const entry = plain.get(id);
			return entry && shown(entry);
		},
		prepare: plain.prepare,
		findOwn: plain.findOwn,
		unconfirmed: plain.unconfirmed,

		add(input) {
			if (!deps.ready()) return plain.add(input);
			const { text, known } = plain.prepare(input);
			if (known) return { entry: known, created: false };
			const made = facts.add({
				project: null,
				kind: "fact",
				text,
				level: input.manual ? "owner" : "guess",
				origin: input.manual ? "note" : "assistant",
				source: { type: "none" },
				happenedAt: clock(),
			});
			if (made.outcome === "secret") throw secret();
			if (made.outcome === "refused-wrong")
				throw new NeoError("CONFLICT", "The owner marked that as wrong.");
			if (made.outcome === "refused-deleted")
				throw new NeoError("CONFLICT", "The owner deleted that.");
			const noteId = db
				.select({ noteId: memoryFact.noteId })
				.from(memoryFact)
				.where(eq(memoryFact.id, made.fact?.id ?? ""))
				.get()?.noteId;
			if (!noteId || !plain.get(noteId)) return plain.add(input);
			const chat = input.sourceChatId
				? db
						.select({ id: assistantChat.id, title: assistantChat.title })
						.from(assistantChat)
						.where(eq(assistantChat.id, input.sourceChatId))
						.get()
				: undefined;
			if (chat)
				db.update(assistantMemory)
					.set({
						sourceChatId: chat.id,
						sourceTitle: chat.title ? chat.title.slice(0, 200) : null,
					})
					.where(eq(assistantMemory.id, noteId))
					.run();
			return { entry: shown(plain.get(noteId) as never), created: true };
		},

		update(id, textIn) {
			const fact = deps.ready() ? factOf(id) : undefined;
			if (!fact) return plain.update(id, textIn);
			facts.correct(fact, plain.checkEdit(textIn));
			return shown(plain.get(id) as never);
		},
		checkEdit: plain.checkEdit,

		remove(id) {
			const fact = deps.ready() ? factOf(id) : undefined;
			if (!fact) return plain.remove(id);
			// its earlier wordings go too: the owner deletes the note, not one version of it
			const history = facts.get(fact)?.history.map((f) => f.id) ?? [];
			facts.delete([fact, ...history]);
		},

		forgetOwn(idOrPrefix) {
			const entry = plain.findOwn(idOrPrefix);
			const fact = deps.ready() ? factOf(entry.id) : undefined;
			// it stays in the history of the facts
			if (fact) facts.end(fact);
			else plain.remove(entry.id);
			return entry;
		},

		sync() {
			const done = { added: 0, changed: 0, removed: 0 };
			if (!deps.ready()) return done;
			const failed = () => log?.("memory: a note could not be taken over", {});
			const notes = db.select().from(assistantMemory).all();
			for (const note of notes) {
				try {
					const have = db
						.select({ id: memoryFact.id, state: memoryFact.state })
						.from(memoryFact)
						.where(eq(memoryFact.noteId, note.id))
						.get();
					if (!have) {
						const made = facts.add({
							project: null,
							kind: "fact",
							text: note.text,
							level: note.manual ? "owner" : "guess",
							origin: "note",
							source: { type: "none" },
							happenedAt: note.createdAt,
							noteId: note.id,
						});
						if (made.fact) done.added += 1;
					} else if (
						have.state === "current" &&
						facts.get(have.id)?.fact.text !== oneLine(note.text)
					) {
						facts.correct(have.id, note.text);
						done.changed += 1;
					}
				} catch {
					failed();
				}
			}
			// removed from the table while Memory was off
			const there = new Set(notes.map((n) => n.id));
			const gone = db
				.select({ id: memoryFact.id, noteId: memoryFact.noteId })
				.from(memoryFact)
				.where(
					and(
						isNotNull(memoryFact.noteId),
						isNull(memoryFact.projectId),
						eq(memoryFact.state, "current"),
					),
				)
				.all()
				.filter((f) => !there.has(f.noteId as string));
			for (const { id } of gone) {
				try {
					const history = facts.get(id)?.history.map((f) => f.id) ?? [];
					facts.delete([id, ...history]);
					done.removed += 1;
				} catch {
					failed();
				}
			}
			return done;
		},
	};
}
