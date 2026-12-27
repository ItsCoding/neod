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

// What the owner decided about a fact holds: a change of the kind alone changes nothing else, without a click nothing takes
// the place of what was said or written, and what was deleted or marked wrong does not come back. Made-up projects and
// sentences only.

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

describe("the card of a deletion", () => {
	const card = (s: ReturnType<typeof makeStore>, fact: string) =>
		createMemoryChanges({ db: h.db, facts: s.facts }).card(
			{ type: "delete", fact },
			"call-2",
		).lines;

	test("says what is deleted, and that what it replaced stays replaced", () => {
		const s = makeStore();
		const old = add(s, { level: "said", text: "deploy the shed on fridays" });
		expect(card(s, old.id).map((line) => line.label)).not.toContain("Stays");
		const next = s.facts.correct(old.id, "Never deploy the shed on Fridays");
		expect(card(s, next.id)).toEqual(
			expect.arrayContaining([
				{ label: "Now", text: "Never deploy the shed on Fridays" },
				{
					label: "Stays",
					text: "What it replaced stays in the history, as replaced.",
				},
			]),
		);
	});

	test("shows every wording of what was said more than once, and takes all", () => {
		const s = makeStore();
		const first = add(s, { text: "The shed door sticks" });
		const second = add(s, {
			text: "The door of the shed jams",
			sameAs: first.id,
		});
		const changes = createMemoryChanges({ db: h.db, facts: s.facts });
		const call = { type: "delete" as const, fact: first.id };
		expect(changes.card(call, "call-3").lines).toEqual(
			expect.arrayContaining([
				{ label: "Also said", text: "The door of the shed jams" },
				{
					label: "Change",
					text: "It was said 2 times; all of them will be deleted for good.",
				},
			]),
		);
		changes.apply(call, "call-3");
		expect([get(s, first.id), get(s, second.id)]).toEqual([
			undefined,
			undefined,
		]);
	});

	test("never calls a sentence nobody confirmed the owner's", () => {
		const s = makeStore();
		const said = add(s, { level: "said", text: "never push to main" });
		expect(card(s, said.id)).toContainEqual({
			label: "Said by",
			text: "You, in a conversation; not confirmed",
		});
	});
});

describe("without a click nothing takes the place of what was said or written", () => {
	const rule = { level: "said", origin: "assistant" } as const;

	test.each([
		["a model's tool", { level: "said", origin: "assistant" }],
		["a drawing", { level: "said", origin: "session" }],
		["Claude Code", { level: "said", origin: "claude" }],
		["the command", { level: "owner", origin: "command" }],
	] as const)("%s keeps both and lists the pair", (_who, by) => {
		const s = makeStore();
		const old = add(s, { ...rule, text: "never push to main please" });
		const made = s.facts.add(
			input({
				...by,
				text: "summarize the readme of the shed project",
				replaces: old.id,
				happenedAt: h.now.value + 1,
			}),
		);
		expect(made.outcome).toBe("contradiction");
		expect(made.fact).toMatchObject({ contradicts: old.id, replaces: null });
		expect(get(s, old.id)?.state).toBe("current");
	});

	test("what was only seen or guessed still gives way", () => {
		const s = makeStore();
		const old = add(s, { quote: "the door sticks" });
		const made = s.facts.add(
			input({
				...rule,
				text: "The shed door is fine now",
				replaces: old.id,
				happenedAt: h.now.value + 1,
			}),
		);
		expect(made.outcome).toBe("added");
		expect(get(s, old.id)?.state).toBe("replaced");
	});
});

describe("a correction that is refused", () => {
	test.each([
		["a password", "password=Sup3rSecretValue123 for the shed"],
		["too long", "x".repeat(3000)],
		["blank", "   "],
	])("leaves everything as it was: %s", (_what, text) => {
		const s = makeStore();
		const fact = add(s, { level: "said", text: "never push to main" });
		expect(() => s.facts.correct(fact.id, text)).toThrow();
		expect(s.log.read().decisions.map((d) => d.kind)).not.toContain("ended");
		expect(get(s, fact.id)).toEqual(fact);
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

	test("never brings the older one back", () => {
		const s = makeStore();
		const a = said(s, "deploy the shed on fridays");
		const b = s.facts.correct(a.id, "Never deploy the shed on Fridays");
		s.facts.delete([b.id]);
		expect(get(s, a.id)).toMatchObject({
			state: "replaced",
			replacedBy: null,
		});
		expect(s.log.read().decisions.map((d) => d.kind)).not.toContain("current");
	});

	test("the note of the Assistant's list goes with it", () => {
		const s = makeStore();
		const a = add(s, {
			project: null,
			text: "Deploy on Mondays",
			level: "owner",
			origin: "app",
			source: { type: "none" },
		});
		const b = s.facts.correct(a.id, "Deploy on Tuesdays");
		s.facts.delete([b.id]);
		expect(get(s, a.id)?.state).toBe("replaced");
		expect([...s.notes]).toEqual([]);
	});

	test("in a chain the links close", () => {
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
		s.facts.delete([c.id]);
		expect(get(s, a.id)).toMatchObject({
			state: "replaced",
			replacedBy: null,
		});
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
		// said to a tool or drawn as said from a message of before, it is still the deleted one
		expect(
			s.facts.add(
				input({
					...later,
					level: "said",
					origin: "assistant",
					typedAt: h.now.value - 1,
				}),
			).outcome,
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

	test("typed again afterwards, it can be said again", () => {
		const s = makeStore();
		const words = {
			text: "always run the linter first",
			quote: "always run the linter first",
			level: "said",
			origin: "assistant",
		} as const;
		s.facts.delete([add(s, words).id]);
		h.now.value += 1000;
		expect(s.facts.add(input({ ...words, typedAt: h.now.value })).outcome).toBe(
			"added",
		);
	});

	test("another kind of fact of the same message is not held back", () => {
		const s = makeStore();
		s.facts.delete([add(s, { text: "The shed uses pnpm" }).id]);
		expect(
			s.facts.add(input({ kind: "preference", text: "The shed door is green" }))
				.outcome,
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
