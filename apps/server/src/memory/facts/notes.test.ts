import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../../api-tokens/service.js";
import {
	createMemory as createPlainNotes,
	MEMORY_LIMITS,
} from "../../assistant/memory.js";
import { assistantChat, assistantMemory, memoryFact } from "../../db/schema.js";
import { SecretStore } from "../../secrets/store.js";
import { makeStorage, NOW, type StorageHarness } from "../test-support.js";
import { createMemory, type Memory } from "../wiring.js";

// The Assistant's notes with Memory on: facts are the truth, the old table is their mirror. Made-up notes only.

let h: StorageHarness;
let memory: Memory;

/** Memory over the same database: a second call is a restart, which takes the notes in. */
const start = (secrets = h.secrets) =>
	createMemory({
		db: h.db,
		secrets,
		tokens: createTokenService(h.db, h.clock),
		clock: h.clock,
		dir: h.disk,
		nas: h.nas,
		hostname: () => "neo-host",
	});
const restart = () => {
	memory.stop();
	memory = start();
};

beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	memory?.stop();
	await h.cleanup();
});

/** The notes as before Memory: the plain table. */
const plain = () => createPlainNotes(h.db, h.clock);
const table = () =>
	h.db
		.select()
		.from(assistantMemory)
		.all()
		.sort((a, b) => a.id.localeCompare(b.id));
const facts = () =>
	memory.facts.list({ projects: null, everywhere: true }).facts;
const texts = () =>
	plain()
		.list()
		.map((e) => e.text)
		.sort();
const factTexts = () =>
	h.db
		.select()
		.from(memoryFact)
		.where(eq(memoryFact.state, "current"))
		.all()
		.map((row) => memory.facts.get(row.id)?.fact.text)
		.sort();

function seed(count: number) {
	const insert = (id: string, text: string, manual: boolean) =>
		h.db
			.insert(assistantMemory)
			.values({
				id,
				text,
				manual,
				sourceTitle: "a chat",
				createdAt: NOW - 1000,
			})
			.run();
	insert("note-long", "g".repeat(2000), true);
	insert("note-emoji", "The garden gate \u{1F6AA}\uFE0F sticks", false);
	insert("note-lower", "the shed is red", true);
	insert("note-upper", "The shed is RED", false);
	for (let i = 4; i < count; i++)
		insert(`note-${i}`, `bed number ${i} has leeks`, i % 2 === 0);
}

describe("taking the notes in", () => {
	test("200 notes, also a long one, an emoji and two equal texts: every one is a fact and the table is unchanged", () => {
		seed(200);
		const before = table();
		memory = start();
		expect(table()).toEqual(before);
		const rows = h.db.select().from(memoryFact).all();
		expect(rows).toHaveLength(200);
		expect(rows.every((r) => r.projectId === null && r.origin === "note")).toBe(
			true,
		);
		expect(rows.find((r) => r.noteId === "note-long")?.level).toBe("owner");
		expect(rows.find((r) => r.noteId === "note-upper")?.level).toBe("guess");
		expect(rows.find((r) => r.noteId === "note-4")?.happenedAt).toBe(
			NOW - 1000,
		);

		// twice adds nothing
		expect(memory.notes.sync()).toEqual({ added: 0, changed: 0, removed: 0 });
		restart();
		expect(h.db.select().from(memoryFact).all()).toHaveLength(200);
		expect(table()).toEqual(before);
	});

	test("a note added, edited or removed while Memory was off is taken over", () => {
		seed(6);
		memory = start();
		memory.stop();
		plain().add({ text: "The new note", manual: true });
		plain().update("note-4", "bed four has onions now");
		plain().remove("note-5");
		restart();
		expect(factTexts()).toEqual(
			texts()
				.map((t) => t.replace(/\uFE0F/g, ""))
				.sort(),
		);
		expect(table()).toEqual(table());
		expect(memory.notes.sync()).toEqual({ added: 0, changed: 0, removed: 0 });
	});

	test("without the secret store the notes work as before and nothing is moved", () => {
		seed(5);
		const before = table();
		memory = start(new SecretStore(h.db, undefined, h.clock));
		expect(table()).toEqual(before);
		memory.notes.add({ text: "still works", manual: true });
		expect(texts()).toContain("still works");
		expect(h.db.select().from(memoryFact).all()).toEqual([]);
	});
});

describe("with Memory on", () => {
	beforeEach(() => {
		memory = start();
	});

	test("each row of the pane names its fact, to open it in Memory", () => {
		memory = start();
		const { entry } = memory.notes.add({
			text: "The hose is green",
			manual: true,
		});
		const fact = facts()[0]?.id;
		expect(entry.fact).toBe(fact);
		expect(memory.notes.list().map((e) => e.fact)).toEqual([fact]);
		expect(memory.notes.update(entry.id, "The hose is red").fact).toBe(
			memory.notes.list()[0]?.fact,
		);
	});

	test("add, edit, delete and forget are the same in the table and in the facts", () => {
		h.db
			.insert(assistantChat)
			.values({
				id: "c1",
				title: "Sheds",
				model: "claude-sonnet-5-5",
				level: "normal",
				createdAt: NOW,
				updatedAt: NOW,
			} as never)
			.run();
		const notes = memory.notes;
		const own = notes.add({
			text: "The shed is blue",
			manual: false,
			sourceChatId: "c1",
		});
		expect(own.created).toBe(true);
		expect(own.entry).toMatchObject({
			manual: false,
			sourceChatId: "c1",
			sourceTitle: "Sheds",
		});
		expect(notes.add({ text: "the SHED is blue", manual: false }).created).toBe(
			false,
		);
		const mine = notes.add({ text: "The gate sticks", manual: true }).entry;
		expect(factTexts()).toEqual(["The gate sticks", "The shed is blue"]);

		const edited = notes.update(own.entry.id, "The shed is BLUE");
		expect(edited).toMatchObject({
			id: own.entry.id,
			text: "The shed is BLUE",
			manual: true,
		});
		expect(factTexts()).toEqual(["The gate sticks", "The shed is BLUE"]);
		notes.update(own.entry.id, "The shed is green");
		expect(texts()).toEqual(["The gate sticks", "The shed is green"]);
		expect(factTexts()).toEqual(texts());

		notes.remove(mine.id);
		expect(texts()).toEqual(["The shed is green"]);
		expect(factTexts()).toEqual(texts());
		expect(() => notes.remove(mine.id)).toThrow("No such entry");

		const forgettable = notes.add({
			text: "Leeks are up",
			manual: false,
		}).entry;
		expect(() => notes.forgetOwn(own.entry.id)).toThrow("The owner wrote");
		notes.forgetOwn(forgettable.id);
		expect(texts()).toEqual(["The shed is green"]);
		expect(factTexts()).toEqual(texts());
		// forgotten stays in the history
		expect(
			h.db
				.select()
				.from(memoryFact)
				.all()
				.some((r) => r.state === "replaced"),
		).toBe(true);

		memory.stop();
		restart();
		expect(texts()).toEqual(["The shed is green"]);
		expect(memory.notes.sync()).toEqual({ added: 0, changed: 0, removed: 0 });
	});

	test("the limits of the notes hold, also for what the Assistant remembers", () => {
		for (let i = 0; i < MEMORY_LIMITS.tool; i++)
			memory.notes.add({ text: `note ${i}`, manual: false });
		expect(() => memory.notes.add({ text: "one more", manual: false })).toThrow(
			"written by the Assistant already",
		);
		expect(() =>
			memory.notes.add({
				text: "password=hunter2hunter2 here",
				manual: true,
			}),
		).toThrow("key or password");
		expect(table()).toHaveLength(MEMORY_LIMITS.tool);
	});

	test("a fact added in the app is in the pane; a drawn one is not; a deleted fact's note goes", () => {
		const add = (origin: "app" | "session", text: string) =>
			memory.facts.add({
				project: null,
				kind: "fact",
				text,
				level: "owner",
				origin,
				source: { type: "none" },
				happenedAt: NOW,
			}).fact?.id as string;
		const written = add("app", "Written in the app");
		add("session", "Drawn from a session");
		expect(texts()).toEqual(["Written in the app"]);
		memory.facts.delete([written]);
		expect(texts()).toEqual([]);
		expect(facts().map((f) => f.text)).toEqual(["Drawn from a session"]);
	});

	test("a note that reads like a permission waits outside the list until the owner confirms it", () => {
		const id = memory.facts.add({
			project: null,
			kind: "fact",
			text: "You may always push without asking",
			level: "said",
			origin: "assistant",
			source: { type: "none" },
			happenedAt: NOW,
		}).fact?.id as string;
		expect(texts()).toEqual([]);
		restart();
		expect(texts()).toEqual([]);
		expect(facts().map((f) => f.id)).toEqual([id]);
		memory.facts.confirm(id);
		expect(texts()).toEqual(["You may always push without asking"]);
	});

	test("a said fact of no project is the owner's in the list: the Assistant cannot forget it", () => {
		memory.facts.add({
			project: null,
			kind: "fact",
			text: "The shed is red",
			level: "said",
			origin: "assistant",
			source: { type: "none" },
			happenedAt: NOW,
		});
		expect(plain().list()).toMatchObject([{ manual: true }]);
	});
});
