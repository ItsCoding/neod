import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryProject } from "../../db/schema.js";
import { createMemoryChanges } from "../changes.js";
import { createDecisionLog } from "../decisions.js";
import { createFactKeys } from "../keys.js";
import {
	bytesBelow,
	makeStorage,
	type StorageHarness,
} from "../test-support.js";
import { createFacts, type FactInput, type NoteMirror } from "./store.js";

// What the owner decided about a fact holds: a change of the kind alone changes nothing else, a deleted successor gives its
// forerunner back, and what was deleted or marked wrong does not come back. Made-up projects and sentences only.

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
	for (const id of ["p1", "p2"])
		h.db
			.insert(memoryProject)
			.values({ id, name: "garden-planner", createdAt: 1 })
			.run();
});
afterEach(async () => {
	await h.cleanup();
});

const listDir = () => join(h.dir, "memory-deletions");

/** A store as the server builds it, with the list of decisions on disk; a second call is a restart. */
function makeStore() {
	const log = createDecisionLog(listDir());
	const notes = new Map<string, string>();
	const mirror: NoteMirror = {
		put: (id, fact) => void notes.set(id, fact.text),
		drop: (id) => void notes.delete(id),
	};
	const facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
		record: (decision) => log.record(decision),
		marks: {
			of: (value) => h.secrets.mac("memory/forgotten", value),
			gone: log.goneFact,
		},
		mirror,
	});
	return { facts, log, notes };
}

const input = (over: Partial<FactInput> = {}): FactInput => ({
	project: "p1",
	kind: "fact",
	text: "The shed door sticks",
	level: "guess",
	origin: "session",
	source: {
		type: "session",
		session: "s1",
		number: 3,
		device: "d1",
		stored: true,
	},
	happenedAt: h.now.value,
	...over,
});

const add = (
	s: ReturnType<typeof makeStore>,
	over: Partial<FactInput> = {},
) => {
	const made = s.facts.add(input(over));
	if (!made.fact) throw new Error(made.outcome);
	return made.fact;
};
const get = (s: ReturnType<typeof makeStore>, id: string) =>
	s.facts.get(id)?.fact;

describe("a correction of the kind alone", () => {
	test("keeps the level, the origin and the fact", () => {
		const s = makeStore();
		const guess = add(s);
		const next = s.facts.correct(guess.id, guess.text, "decision");
		expect(next).toMatchObject({
			id: guess.id,
			kind: "decision",
			level: "guess",
			origin: "session",
			state: "current",
			replaces: null,
		});
	});

	test("a changed text is the owner's", () => {
		const s = makeStore();
		const guess = add(s);
		const next = s.facts.correct(guess.id, "The shed door sticks in winter");
		expect(next).toMatchObject({ level: "owner", origin: "app" });
		expect(next.id).not.toBe(guess.id);
	});
});

describe("the card of a correction", () => {
	const lines = (
		s: ReturnType<typeof makeStore>,
		change: { fact: string; text?: string; kind?: "decision" },
	) =>
		createMemoryChanges({ db: h.db, facts: s.facts }).card(
			{ type: "correct", ...change },
			"call-1",
		).lines;
	const after = (all: { label: string; text: string }[]) =>
		all.filter((line) => line.label === "Afterwards").map((line) => line.text);

	test("says that a changed text becomes the owner's and is told", () => {
		const s = makeStore();
		const seen = add(s, { quote: "the door of the shed sticks" });
		const card = lines(s, { fact: seen.id, text: "The shed door is fine" });
		expect(after(card)).toEqual([
			"After this it counts as written by you, and Claude is told it at the start of a session.",
		]);
		expect(card).toContainEqual({
			label: "Said by",
			text: "Seen in a conversation",
		});
	});

	test("says nothing of it for the kind alone", () => {
		const s = makeStore();
		const guess = add(s);
		expect(after(lines(s, { fact: guess.id, kind: "decision" }))).toEqual([]);
	});

	test("of a fact of no project claims no session start", () => {
		const s = makeStore();
		const guess = add(s, { project: null });
		expect(
			after(lines(s, { fact: guess.id, text: "The door is fine" })),
		).toEqual(["After this it counts as written by you."]);
	});
});

describe("deleting what had replaced a fact", () => {
	const said = (s: ReturnType<typeof makeStore>, text: string, at = 0) =>
		add(s, {
			text,
			level: "said",
			origin: "assistant",
			happenedAt: h.now.value + at,
		});

	test("gives the forerunner back as it was", () => {
		const s = makeStore();
		const a = said(s, "Deploy on Mondays");
		const b = add(s, {
			text: "Deploy on Tuesdays",
			level: "said",
			replaces: a.id,
			happenedAt: h.now.value + 1,
		});
		expect(get(s, a.id)?.state).toBe("replaced");
		s.facts.delete([b.id]);
		expect(get(s, a.id)).toEqual(a);
	});

	test("the note of the Assistant's list goes back with it", () => {
		const s = makeStore();
		const a = add(s, {
			project: null,
			text: "Deploy on Mondays",
			level: "owner",
			origin: "app",
			source: { type: "none" },
		});
		const before = [...s.notes];
		const b = s.facts.correct(a.id, "Deploy on Tuesdays");
		s.facts.delete([b.id]);
		expect(get(s, a.id)?.state).toBe("current");
		expect([...s.notes]).toEqual(before);
	});

	test("in a chain the links close, and a deleted chain gives its start back", () => {
		const s = makeStore();
		const a = said(s, "Deploy on Mondays");
		const b = said(s, "Deploy on Tuesdays", 1);
		const c = said(s, "Deploy on Fridays", 2);
		s.facts.replace(a.id, b.id);
		s.facts.replace(b.id, c.id);
		s.facts.delete([b.id]);
		expect(get(s, a.id)).toMatchObject({
			state: "replaced",
			replacedBy: c.id,
		});
		expect(get(s, c.id)?.replaces).toBe(a.id);
		const d = said(s, "Deploy on Sundays", 3);
		s.facts.replace(c.id, d.id);
		s.facts.delete([d.id, c.id]);
		expect(get(s, a.id)).toMatchObject({
			state: "current",
			replacedBy: null,
			endedAt: null,
		});
	});

	test("a fact that had ended gives nothing back", () => {
		const s = makeStore();
		const a = said(s, "Deploy on Mondays");
		const b = said(s, "Deploy on Tuesdays", 1);
		s.facts.replace(a.id, b.id);
		s.facts.end(b.id);
		s.facts.delete([b.id]);
		expect(get(s, a.id)?.state).toBe("replaced");
	});
});

describe("a deleted fact stays deleted", () => {
	const elsewhere = {
		source: {
			type: "session" as const,
			session: "s2",
			number: 9,
			device: "d1",
			stored: true,
		},
	};

	test("the same words are not taken again, also after a restart", () => {
		const s = makeStore();
		s.facts.delete([add(s).id]);
		const later = { ...elsewhere, happenedAt: h.now.value + 60_000 };
		for (const text of [
			"The shed door sticks",
			"the shed  door sticks.",
			"THE SHED DOOR STICKS!",
		])
			expect(s.facts.add(input({ ...later, text })).outcome, text).toBe(
				"refused-deleted",
			);
		expect(makeStore().facts.add(input(later)).outcome).toBe("refused-deleted");
		// said to a tool or drawn as said, it is still the deleted one
		expect(
			s.facts.add(input({ ...later, level: "said", origin: "assistant" }))
				.outcome,
		).toBe("refused-deleted");
		expect(s.facts.add(input({ ...later, project: "p2" })).outcome).toBe(
			"added",
		);
	});

	test("the owner can write it again", () => {
		const s = makeStore();
		s.facts.delete([add(s).id]);
		expect(
			s.facts.add(
				input({ level: "owner", origin: "app", source: { type: "none" } }),
			).outcome,
		).toBe("added");
	});

	test("its message gives no fact again, in other words either", () => {
		const s = makeStore();
		s.facts.delete([add(s).id]);
		expect(
			s.facts.add(input({ text: "A door of the shed is stuck" })).outcome,
		).toBe("refused-deleted");
		expect(
			s.facts.add(
				input({
					text: "A door of the shed is stuck",
					happenedAt: h.now.value + 1,
				}),
			).outcome,
		).toBe("added");
	});

	test("its sentence gives no fact again", () => {
		const s = makeStore();
		const quote = "we oil the shed door in spring";
		s.facts.delete([add(s, { quote }).id]);
		expect(
			s.facts.add(
				input({
					...elsewhere,
					text: "Oil the door",
					quote,
					happenedAt: h.now.value + 60_000,
				}),
			).outcome,
		).toBe("refused-deleted");
	});

	test("the list holds no word of it", async () => {
		const s = makeStore();
		s.facts.delete([add(s, { quote: "we oil the shed door in spring" }).id]);
		const bytes = await bytesBelow(listDir());
		for (const word of ["shed", "door", "spring"])
			expect(bytes.includes(word), word).toBe(false);
	});

	test("marked wrong stays wrong in an older database, until it is made current again", () => {
		const s = makeStore();
		const fact = add(s);
		s.facts.markWrong([fact.id]);
		const later = { ...elsewhere, happenedAt: h.now.value + 60_000 };
		expect(s.log.goneFact).toBeTypeOf("function");
		expect(s.log.read().decisions.at(-1)).toMatchObject({
			kind: "wrong",
			id: fact.id,
		});
		// a database that never had it: the list alone refuses it
		h.db.delete(memoryProject).run();
		h.db
			.insert(memoryProject)
			.values({ id: "p1", name: "garden-planner", createdAt: 1 })
			.run();
		expect(makeStore().facts.add(input(later)).outcome).toBe("refused-deleted");
	});

	test("what the owner corrects and makes current again is noted", () => {
		const s = makeStore();
		const fact = add(s);
		s.facts.correct(fact.id, "The shed door is fine");
		expect(s.log.read().decisions.at(-1)).toMatchObject({
			kind: "ended",
			id: fact.id,
		});
		const other = add(s, { text: "The gate is green" });
		s.facts.markWrong([other.id]);
		s.facts.restore(other.id);
		expect(s.log.read().decisions.at(-1)).toMatchObject({
			kind: "current",
			id: other.id,
		});
		h.db.delete(memoryProject).run();
		h.db
			.insert(memoryProject)
			.values({ id: "p1", name: "garden-planner", createdAt: 1 })
			.run();
		expect(
			makeStore().facts.add(
				input({ ...elsewhere, text: "The gate is green", happenedAt: 5 }),
			).outcome,
		).toBe("added");
	});
});
