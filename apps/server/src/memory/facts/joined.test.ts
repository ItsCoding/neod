import { MEMORY_FADE_DAYS, type MemoryFact } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryProject, memorySortRun } from "../../db/schema.js";
import type { Decision } from "../decisions.js";
import { createFactKeys } from "../keys.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { createFacts, type FactInput, type Facts } from "./store.js";

// Facts that say the same, and facts that fade. Made-up projects and sentences only.

const DAY = 86_400_000;
let h: StorageHarness;
let facts: Facts;
let recorded: Decision[];

beforeEach(async () => {
	h = await makeStorage();
	recorded = [];
	facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
		record: (decision) => {
			recorded.push(decision);
			return true;
		},
	});
	for (const id of ["p1", "p2"])
		h.db
			.insert(memoryProject)
			.values({ id, name: `project-${id}`, createdAt: 1 })
			.run();
});
afterEach(async () => {
	await h.cleanup();
});

const add = (over: Partial<FactInput> = {}) => {
	h.now.value += 1;
	const done = facts.add({
		project: "p1",
		kind: "fact",
		text: "The nightly copy runs at two",
		level: "guess",
		origin: "session",
		source: {
			type: "session",
			session: "s1",
			number: 1,
			device: "d1",
			stored: true,
		},
		happenedAt: h.now.value,
		...over,
	});
	return done.fact as MemoryFact;
};
const from = (device: string, session = `s-${device}`) =>
	({ type: "session", session, number: 1, device, stored: true }) as const;
const listed = (filter: Record<string, unknown> = {}) =>
	facts.list({
		projects: null,
		everywhere: true,
		state: "current",
		...filter,
	}).facts;
const texts = (filter: Record<string, unknown> = {}) =>
	listed(filter)
		.map((f) => f.text)
		.sort();
const of = (id: string) => facts.get(id)?.fact as MemoryFact;

describe("facts that say the same", () => {
	test("join a fact of their project and are shown once", () => {
		const first = add();
		const second = add({
			text: "Copies are made in the night",
			sameAs: first.id,
		});
		expect(of(first.id)).toMatchObject({ group: first.id, said: 2 });
		expect(of(second.id)).toMatchObject({ group: first.id, said: 2 });
		expect(listed({ leading: true }).map((f) => f.id)).toEqual([first.id]);
		expect(listed()).toHaveLength(2);
		// every row keeps its own words
		expect(texts()).toEqual([
			"Copies are made in the night",
			"The nightly copy runs at two",
		]);
	});

	test("never join across projects", () => {
		const first = add();
		const other = add({ project: "p2", sameAs: first.id });
		expect(of(other.id).group).toBeUndefined();
		expect(facts.join(other.id, first.id)).toBe(false);
	});

	test("word for word the same from another computer joins by itself", () => {
		const first = add();
		const other = add({ source: from("d2") });
		expect(other.id).not.toBe(first.id);
		expect(of(other.id)).toMatchObject({ group: first.id, said: 2 });
	});

	test("'Not the same' splits them for good, also when the first is split off", () => {
		const first = add();
		const second = add({ text: "Copies run in the night", sameAs: first.id });
		const third = add({ text: "Copies start at two", sameAs: first.id });
		facts.split(first.id);
		expect(of(first.id).group).toBeUndefined();
		expect(of(second.id)).toMatchObject({ said: 2, group: third.id });
		expect(listed({ leading: true })).toHaveLength(2);
		expect(facts.join(second.id, first.id)).toBe(false);
		// drawn again, it stays apart
		add({ text: "Copies start at two", sameAs: first.id });
		expect(of(first.id).group).toBeUndefined();
	});

	test("another leads them when the first is deleted", () => {
		const first = add();
		add({ text: "Copies run in the night", sameAs: first.id });
		const last = add({ text: "Copies start at two", sameAs: first.id });
		facts.delete([first.id]);
		expect(listed({ leading: true }).map((f) => f.id)).toEqual([last.id]);
		expect(of(last.id).said).toBe(2);
		const again = add({ text: "A copy is made at night", sameAs: last.id });
		expect(of(again.id).said).toBe(3);
		expect(listed({ leading: true })).toHaveLength(1);
	});

	test("a newer decision ends all of them, and marking it wrong brings all back", () => {
		const first = add({ kind: "decision" });
		const second = add({
			kind: "decision",
			text: "Copies run in the night",
			sameAs: first.id,
		});
		const newer = add({
			kind: "decision",
			text: "The copy runs at four",
			replaces: first.id,
		});
		expect([of(first.id).state, of(second.id).state]).toEqual([
			"replaced",
			"replaced",
		]);
		expect(texts()).toEqual(["The copy runs at four"]);
		facts.markWrong([newer.id]);
		expect(listed()).toHaveLength(2);
	});

	test("a drawn fact does not end a group the owner is part of", () => {
		const first = add({ kind: "decision" });
		const second = add({
			kind: "decision",
			text: "Copies run in the night",
			sameAs: first.id,
		});
		facts.confirm(second.id);
		const newer = add({
			kind: "decision",
			text: "The copy runs at four",
			replaces: first.id,
		});
		expect(of(newer.id).contradicts).toBe(first.id);
		expect(of(first.id)).toMatchObject({ state: "current" });
		expect(of(second.id)).toMatchObject({ state: "current", level: "owner" });
	});

	test("what the owner does to one is done to all, and noted for each", () => {
		const first = add();
		const second = add({ text: "Copies run in the night", sameAs: first.id });
		facts.markWrong([first.id], [second.id]);
		expect(of(second.id).state).toBe("wrong");
		expect(
			recorded.flatMap((d) => (d.kind === "wrong" ? [d.id] : [])).sort(),
		).toEqual([first.id, second.id].sort());
		facts.restore(second.id);
		expect(of(first.id).state).toBe("current");
		facts.correct(first.id, "The copy runs at three");
		expect(texts()).toEqual(["The copy runs at three"]);
		expect([...facts.together([first.id])].sort()).toEqual(
			[first.id, second.id].sort(),
		);
	});
});

describe("facts that were only true for a while", () => {
	const later = (days: number) => {
		h.now.value += days * DAY;
	};

	test("fade after two weeks, and only those", () => {
		add({ text: "The build is red today", lasting: false });
		add({ text: "The server room is downstairs", lasting: true });
		add({ text: "Not judged" });
		add({ text: "A decision", kind: "decision", lasting: false });
		add({
			text: "The owner's own",
			level: "owner",
			origin: "app",
			source: { type: "none" },
			lasting: false,
		});
		later(MEMORY_FADE_DAYS - 1);
		expect(texts({ faded: true })).toEqual([]);
		later(2);
		expect(texts({ faded: true })).toEqual(["The build is red today"]);
		expect(texts({ faded: false })).toHaveLength(4);
		const [faded] = listed({ faded: true });
		expect(faded?.faded).toBe(true);
		// bringing it back keeps it
		facts.keep(faded?.id ?? "");
		expect(texts({ faded: true })).toEqual([]);
		expect(of(faded?.id ?? "")).toMatchObject({ kept: true });
		expect(of(faded?.id ?? "").faded).toBeUndefined();
	});

	test("a group fades only as a whole", () => {
		const first = add({ text: "The build is red", lasting: false });
		later(20);
		const again = add({
			text: "The build still fails",
			lasting: false,
			sameAs: first.id,
		});
		expect(texts({ faded: true })).toEqual([]);
		expect(of(first.id).faded).toBeUndefined();
		later(20);
		expect(texts({ faded: true, leading: true })).toHaveLength(1);
		expect(of(again.id).faded).toBe(true);
	});

	test("one said again in another conversation on another day no longer fades", () => {
		add({ lasting: false });
		later(1);
		add({ source: from("d1", "s2"), lasting: false });
		later(40);
		expect(texts({ faded: true })).toEqual([]);
	});

	test("said twice on one day, or twice in one conversation, still fades", () => {
		add({ text: "The build is red", lasting: false });
		add({
			text: "The build is red",
			source: from("d1", "s2"),
			lasting: false,
		});
		later(1);
		add({ text: "The build is red", lasting: false });
		later(40);
		expect(texts({ faded: true, leading: true })).toEqual(["The build is red"]);
	});

	test("so does one joined from another conversation on another day", () => {
		const first = add({ text: "The build is red", lasting: false });
		later(2);
		add({
			text: "The build still fails",
			source: from("d1", "s2"),
			lasting: false,
			sameAs: first.id,
		});
		later(40);
		expect(texts({ faded: true })).toEqual([]);
	});
});

describe("facts that name other values", () => {
	test("are never joined", () => {
		const first = add({ text: "The panel listens on port 8080" });
		const other = add({ text: "The panel is reached on a port" });
		expect(facts.join(other.id, first.id)).toBe(false);
		const third = add({ text: "The panel has a port", sameAs: first.id });
		expect(of(third.id).group).toBeUndefined();
	});

	test("say it has changed: the newer one leads", () => {
		const first = add({ text: "The panel listens on port 8080" });
		const newer = add({
			text: "The panel listens on port 9090",
			sameAs: first.id,
		});
		expect(of(newer.id)).toMatchObject({ state: "current" });
		expect(of(newer.id).replaces).toBe(first.id);
		expect(of(first.id).state).toBe("replaced");
		expect(texts()).toEqual(["The panel listens on port 9090"]);
	});

	test("ask before taking the place of what the owner confirmed", () => {
		const first = add({ text: "The panel listens on port 8080" });
		facts.confirm(first.id);
		const newer = add({
			text: "The panel listens on port 9090",
			sameAs: first.id,
		});
		expect(of(first.id).state).toBe("current");
		expect(of(newer.id).contradicts).toBe(first.id);
	});

	test.each(["pin", "keep"] as const)(
		"ask before taking the place of one the owner chose to %s",
		(act) => {
			const first = add({ text: "The panel listens on port 8080" });
			if (act === "pin") facts.pin(first.id, true);
			else facts.keep(first.id);
			const newer = add({
				text: "The panel listens on port 9090",
				sameAs: first.id,
			});
			expect(of(first.id).state).toBe("current");
			expect(of(newer.id).contradicts).toBe(first.id);
			const also = add({
				text: "The panel is on port 7070 now",
				replaces: first.id,
			});
			expect(of(first.id).state).toBe("current");
			expect(of(also.id).contradicts).toBe(first.id);
		},
	);
});

describe("sorting in", () => {
	test("one fact takes the place of three older ones at most", () => {
		const older = [1, 2, 3, 4, 5].map((n) =>
			add({ text: `Old sentence number ${"abcde"[n - 1]}` }),
		);
		const newest = add({ text: "Everything is different now" });
		h.db
			.insert(memorySortRun)
			.values({
				id: "run1",
				state: "running",
				model: "claude-sonnet-5-6",
				capMicros: 1,
				total: 6,
				createdAt: 1,
			})
			.run();
		facts.sortIn("run1", [
			{ id: newest.id, lasting: true },
			...older.map((fact) => ({
				id: fact.id,
				lasting: true,
				replaces: newest.id,
			})),
		]);
		expect(older.map((fact) => of(fact.id).state)).toEqual([
			"replaced",
			"replaced",
			"replaced",
			"current",
			"current",
		]);
		// the next one asks
		expect(of(newest.id).contradicts).toBe(older[3]?.id);
	});
});

describe("It is wrong", () => {
	test("marks the words shown and the same words, not the others", () => {
		const first = add();
		const second = add({ text: "Copies run in the night", sameAs: first.id });
		const twin = add({ source: from("d2") });
		expect(of(twin.id).group).toBeDefined();
		facts.markWrong([first.id]);
		expect(of(first.id).state).toBe("wrong");
		expect(of(twin.id).state).toBe("wrong");
		expect(of(second.id).state).toBe("current");
		facts.markWrong([second.id]);
		expect(of(second.id).state).toBe("wrong");
	});
});

describe("It is true", () => {
	test("raises the words the owner was shown, no others", () => {
		const first = add();
		const second = add({ text: "Copies run in the night", sameAs: first.id });
		const third = add({ text: "Copies start at two", sameAs: first.id });
		facts.confirm(first.id);
		expect([first, second, third].map((f) => of(f.id).level)).toEqual([
			"owner",
			"guess",
			"guess",
		]);
		facts.confirm(first.id, [second.id]);
		expect([second, third].map((f) => of(f.id).level)).toEqual([
			"owner",
			"guess",
		]);
	});
});
