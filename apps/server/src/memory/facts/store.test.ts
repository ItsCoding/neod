import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryFact } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { memoryFact, memoryProject } from "../../db/schema.js";
import { SecretStore } from "../../secrets/store.js";
import type { Decision } from "../decisions.js";
import { createFactKeys } from "../keys.js";
import {
	bytesBelow,
	makeStorage,
	type StorageHarness,
} from "../test-support.js";
import { createFacts, type FactInput, type NoteMirror } from "./store.js";

// Made-up projects and sentences only.

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	await h.cleanup();
});

function makeStore(options: { recordFails?: boolean } = {}) {
	const recorded: Decision[] = [];
	const notes = new Map<string, string>();
	const state = { fails: options.recordFails ?? false };
	const changed: string[][] = [];
	const logged: unknown[] = [];
	const mirror: NoteMirror = {
		put: (id, fact) => void notes.set(id, fact.text),
		drop: (id) => void notes.delete(id),
	};
	const keys = createFactKeys(h.secrets);
	const facts = createFacts({
		db: h.db,
		keys,
		clock: h.clock,
		record(decision) {
			if (state.fails) return false;
			// the row must still be there: recorded first, deleted after
			if (decision.kind === "fact")
				expect(
					h.db
						.select()
						.from(memoryFact)
						.all()
						.map((f) => f.id),
				).toContain(decision.id);
			recorded.push(decision);
			return true;
		},
		mirror,
		log: (message, detail) => void logged.push({ message, detail }),
	});
	facts.onChange((ids) => void changed.push(ids));
	return { facts, keys, recorded, notes, state, changed, logged };
}

const project = (id: string) =>
	h.db
		.insert(memoryProject)
		.values({ id, name: "garden-planner", createdAt: 1 })
		.run();

const input = (over: Partial<FactInput> = {}): FactInput => ({
	project: "p1",
	kind: "decision",
	text: "Deploy with make release",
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

const added = (
	s: ReturnType<typeof makeStore>,
	over: Partial<FactInput> = {},
) => {
	const { outcome, fact } = s.facts.add(input(over));
	expect(outcome).toBe("added");
	return fact as MemoryFact;
};
const now = (s: ReturnType<typeof makeStore>, id: string) =>
	(s.facts.get(id) as { fact: MemoryFact }).fact;
const current = (s: ReturnType<typeof makeStore>) =>
	s.facts
		.list({ projects: null, everywhere: true, state: "current" })
		.facts.map((f) => f.text)
		.sort();

beforeEach(() => {
	project("p1");
	project("p2");
});

describe("what is stored", () => {
	test("a fact comes back as it went in", () => {
		const s = makeStore();
		const fact = added(s, { quote: "we deploy with make release" });
		expect(fact).toEqual({
			id: fact.id,
			project: "p1",
			kind: "decision",
			text: "Deploy with make release",
			quote: "we deploy with make release",
			level: "seen",
			state: "current",
			origin: "session",
			pinned: false,
			happenedAt: h.now.value,
			endedAt: null,
			replaces: null,
			replacedBy: null,
			contradicts: null,
			source: input().source,
			createdAt: h.now.value,
		});
		expect(s.facts.get(fact.id)).toEqual({ fact, history: [] });
		expect(s.changed).toEqual([[fact.id]]);
	});

	test("holds no byte of the text or the quote", async () => {
		const path = join(h.dir, "neo.db");
		const db = openDb(path);
		runMigrations(db);
		db.insert(memoryProject)
			.values({ id: "p1", name: "garden-planner", createdAt: 1 })
			.run();
		const facts = createFacts({
			db,
			keys: createFactKeys(new SecretStore(db, h.key, h.clock)),
			clock: h.clock,
		});
		facts.add(
			input({
				text: "The pond pump is called zzmarkertext",
				quote: "zzmarkerquote is the pump",
			}),
		);
		const bytes = Buffer.concat([
			await readFile(path),
			await readFile(`${path}-wal`).catch(() => Buffer.alloc(0)),
		]).toString("latin1");
		db.$client.close();
		expect(bytes).not.toContain("zzmarker");
		// nor a plain hash, which would let anyone test a guess
		expect(bytes).not.toContain(
			createHash("sha256")
				.update("the pond pump is called zzmarkertext")
				.digest("hex"),
		);
	});

	test("an only-facts source keeps no quote", () => {
		const s = makeStore();
		const fact = added(s, {
			quote: "we deploy with make release",
			source: {
				type: "session",
				session: "w1",
				number: 1,
				device: "d1",
				stored: false,
			},
		});
		expect(fact.quote).toBeNull();
	});

	test("a text is one line", () => {
		const s = makeStore();
		expect(added(s, { text: "  Use\u200b port\n8080 " }).text).toBe(
			"Use port 8080",
		);
		expect(() => s.facts.add(input({ text: " \n " }))).toThrow();
		expect(() => s.facts.add(input({ text: "a".repeat(2001) }))).toThrow();
	});

	test("a text with a key in it is not stored", () => {
		const s = makeStore();
		const secret = `ghp_${"a1B2".repeat(9)}`;
		for (const over of [
			{ text: `The token is ${secret}` },
			{ quote: `the token is ${secret}` },
		])
			expect(s.facts.add(input(over))).toEqual({
				outcome: "secret",
				fact: null,
			});
		expect(h.db.select().from(memoryFact).all()).toEqual([]);
	});

	test("a fact whose key is gone is left out, not guessed at", () => {
		const s = makeStore();
		const fact = added(s);
		s.keys.remove("p1");
		expect(s.facts.get(fact.id)).toBeNull();
		expect(current(s)).toEqual([]);
	});
});

describe("the history", () => {
	test("correct keeps the old one with when it ended", () => {
		const s = makeStore();
		const old = added(s);
		h.now.value += 60_000;
		const next = s.facts.correct(old.id, "Deploy with make ship");
		expect(next).toMatchObject({
			level: "owner",
			origin: "app",
			state: "current",
			replaces: old.id,
			source: { type: "none" },
		});
		expect(now(s, old.id)).toMatchObject({
			state: "replaced",
			endedAt: h.now.value,
			replacedBy: next.id,
		});
		expect(s.facts.get(next.id)?.history.map((f) => f.id)).toEqual([old.id]);
		expect(s.facts.get(old.id)?.history.map((f) => f.id)).toEqual([next.id]);
		expect(() => s.facts.correct(old.id, "again")).toThrow();
		expect(() => s.facts.correct("nothing", "again")).toThrow();
	});

	test("a guess cannot replace what was said; it is kept as a contradiction", () => {
		const s = makeStore();
		const said = added(s, { level: "said" });
		const { outcome, fact } = s.facts.add(
			input({ text: "Deploy by hand", replaces: said.id }),
		);
		expect(outcome).toBe("contradiction");
		expect(fact).toMatchObject({
			state: "current",
			contradicts: said.id,
			replaces: null,
		});
		expect(now(s, said.id).state).toBe("current");
	});

	test("said replaces said and guess, and nothing but the owner replaces an owner fact", () => {
		const s = makeStore();
		const owner = added(s, { level: "owner", origin: "app" });
		for (const level of ["guess", "said"] as const)
			expect(
				s.facts.add(input({ text: `Not ${level}`, level, replaces: owner.id }))
					.outcome,
			).toBe("contradiction");
		expect(now(s, owner.id).state).toBe("current");
		const guess = added(s, { text: "Use port 8080" });
		const said = added(s, {
			text: "Use port 9090",
			level: "said",
			replaces: guess.id,
		});
		expect(said.replaces).toBe(guess.id);
		expect(now(s, guess.id).replacedBy).toBe(said.id);
		const newer = added(s, {
			text: "Use port 7070",
			level: "owner",
			origin: "app",
			replaces: owner.id,
		});
		expect(now(s, owner.id).replacedBy).toBe(newer.id);
	});

	test("what happened earlier does not replace what is newer", () => {
		const s = makeStore();
		const newer = added(s);
		const { outcome } = s.facts.add(
			input({
				text: "Deploy by hand",
				happenedAt: h.now.value - 1,
				replaces: newer.id,
			}),
		);
		expect(outcome).toBe("contradiction");
		expect(now(s, newer.id).state).toBe("current");
	});

	test("a replacement across projects is refused", () => {
		const s = makeStore();
		const other = added(s, { project: "p2" });
		const everywhere = added(s, {
			project: null,
			origin: "app",
			source: { type: "none" },
		});
		for (const replaces of [other.id, everywhere.id]) {
			const fact = added(s, { text: `Instead of ${replaces}`, replaces });
			expect(fact).toMatchObject({ replaces: null, contradicts: null });
			expect(now(s, replaces).state).toBe("current");
		}
		expect(() => s.facts.replace(other.id, everywhere.id)).toThrow();
	});

	test("mark wrong brings the replaced fact back, restore takes that back", () => {
		const s = makeStore();
		const old = added(s);
		const next = added(s, { text: "Deploy by hand", replaces: old.id });
		s.facts.markWrong([next.id]);
		expect(now(s, next.id).state).toBe("wrong");
		expect(now(s, old.id)).toMatchObject({
			state: "current",
			endedAt: null,
			replacedBy: null,
		});
		s.facts.restore(next.id);
		expect(now(s, next.id).state).toBe("current");
		expect(now(s, old.id)).toMatchObject({
			state: "replaced",
			replacedBy: next.id,
		});
	});

	test("what comes back is only seen, not confirmed; a guess stays a guess", () => {
		for (const [level, back] of [
			["owner", "seen"],
			["said", "seen"],
			["seen", "seen"],
			["guess", "guess"],
		] as const) {
			const s = makeStore();
			const old = added(s, { text: `Port of ${level}`, level });
			const next = added(s, {
				text: `Port after ${level}`,
				level: "owner",
				origin: "app",
				replaces: old.id,
			});
			expect(now(s, old.id).state, level).toBe("replaced");
			s.facts.markWrong([next.id]);
			expect(now(s, old.id), level).toMatchObject({
				state: "current",
				level: back,
			});
			expect(s.recorded.at(-1)).toMatchObject({
				kind: "current",
				id: old.id,
				seen: true,
			});
		}
	});

	test("a wrong fact in the middle of a chain does not bring the oldest back", () => {
		const s = makeStore();
		const a = added(s, { text: "Port 1111" });
		const b = added(s, { text: "Port 2222", replaces: a.id });
		const c = added(s, { text: "Port 3333", replaces: b.id });
		s.facts.markWrong([b.id]);
		expect(current(s)).toEqual(["Port 3333"]);
		expect(now(s, a.id).replacedBy).toBe(c.id);
		expect(now(s, c.id).replaces).toBe(a.id);
	});

	test("restoring a replaced fact keeps both and says they disagree", () => {
		const s = makeStore();
		const old = added(s);
		const next = added(s, { text: "Deploy by hand", replaces: old.id });
		s.facts.restore(old.id);
		expect(now(s, old.id).state).toBe("current");
		expect(now(s, next.id)).toMatchObject({
			state: "current",
			replaces: null,
			contradicts: old.id,
		});
	});

	test("replace is the owner's merge, end has no successor", () => {
		const s = makeStore();
		const a = added(s, { text: "Port 1111" });
		const b = added(s, { text: "Port 2222" });
		s.facts.replace(a.id, b.id);
		expect(now(s, a.id)).toMatchObject({
			state: "replaced",
			replacedBy: b.id,
		});
		expect(now(s, b.id).replaces).toBe(a.id);
		s.facts.end(b.id);
		expect(now(s, b.id)).toMatchObject({
			state: "replaced",
			replacedBy: null,
			endedAt: h.now.value,
		});
		expect(() => s.facts.replace(a.id, a.id)).toThrow();
	});

	test("a wrong fact drawn again is refused, the owner can add it", () => {
		const s = makeStore();
		const fact = added(s);
		s.facts.markWrong([fact.id]);
		for (const level of ["guess", "said"] as const)
			expect(
				s.facts.add(input({ text: "deploy with MAKE release", level })),
			).toEqual({ outcome: "refused-wrong", fact: null });
		added(s, { level: "owner", origin: "app" });
	});

	test("the same text said after it was guessed raises the level", () => {
		const s = makeStore();
		const fact = added(s);
		const again = s.facts.add(input({ text: "Deploy with  make release" }));
		expect(again).toMatchObject({ outcome: "known", fact: { id: fact.id } });
		const source = {
			type: "session",
			session: "s2",
			number: 9,
			device: "d1",
			stored: true,
		} as const;
		const said = s.facts.add(
			input({
				level: "said",
				origin: "command",
				quote: "we deploy with make release",
				source,
			}),
		);
		expect(said).toMatchObject({
			outcome: "known",
			fact: {
				id: fact.id,
				level: "said",
				origin: "command",
				quote: "we deploy with make release",
				source,
			},
		});
		// and never lowers it
		expect(s.facts.add(input()).fact).toMatchObject({ level: "said" });
		expect(h.db.select().from(memoryFact).all()).toHaveLength(1);
		// the same words in another project are that project's own fact
		added(s, { project: "p2" });
	});

	test("the same text from another computer is that computer's own fact", () => {
		const s = makeStore();
		const fact = added(s);
		const theirs = added(s, {
			level: "said",
			origin: "command",
			source: { type: "none", device: "d2" },
		});
		expect(theirs.id).not.toBe(fact.id);
		expect(now(s, fact.id)).toMatchObject({
			level: "guess",
			source: { type: "session", device: "d1" },
		});
	});

	test("pin", () => {
		const s = makeStore();
		const fact = added(s);
		s.facts.pin(fact.id, true);
		expect(now(s, fact.id).pinned).toBe(true);
		s.facts.pin(fact.id, false);
		expect(now(s, fact.id).pinned).toBe(false);
	});
});

describe("the list", () => {
	test("filters, newest first, in pages", () => {
		const s = makeStore();
		const texts = (filter: Parameters<typeof s.facts.list>[0]) =>
			s.facts.list(filter).facts.map((f) => f.text);
		added(s, { text: "one", happenedAt: 1, level: "said", kind: "open" });
		added(s, { text: "two", happenedAt: 2, project: "p2" });
		added(s, {
			text: "three",
			happenedAt: 3,
			project: null,
			origin: "chat",
			source: { type: "chat", chat: "c1", message: "m1" },
		});
		const all = { projects: null, everywhere: true };
		expect(texts(all)).toEqual(["three", "two", "one"]);
		expect(texts({ projects: null, everywhere: false })).toEqual([
			"two",
			"one",
		]);
		expect(texts({ projects: ["p1"], everywhere: true })).toEqual([
			"three",
			"one",
		]);
		expect(texts({ projects: [], everywhere: false })).toEqual([]);
		expect(texts({ ...all, level: "said" })).toEqual(["one"]);
		expect(texts({ ...all, kind: "open" })).toEqual(["one"]);
		expect(texts({ ...all, state: "wrong" })).toEqual([]);
		expect(texts({ ...all, device: "d1" })).toEqual(["two", "one"]);
		expect(texts({ ...all, session: "s1" })).toEqual(["two", "one"]);
		expect(texts({ ...all, chat: "c1" })).toEqual(["three"]);
		const first = s.facts.list({ ...all, limit: 2 });
		expect(first.facts.map((f) => f.text)).toEqual(["three", "two"]);
		const rest = s.facts.list({ ...all, limit: 2, cursor: first.cursor });
		expect(rest.facts.map((f) => f.text)).toEqual(["one"]);
		expect(rest.cursor).toBeUndefined();
		h.now.value += 10;
		added(s, { text: "four", happenedAt: 0 });
		expect(texts({ ...all, since: h.now.value })).toEqual(["four"]);
	});
});

describe("the notes' mirror", () => {
	const note = { project: null, source: { type: "none" } } as const;

	test("holds the current facts without a project that somebody wrote", () => {
		const s = makeStore();
		added(s, { ...note, text: "I like tabs", origin: "app", level: "owner" });
		added(s, { ...note, text: "noted", origin: "assistant" });
		added(s, { ...note, text: "drawn from a chat", origin: "chat" });
		added(s, { text: "of a project", origin: "app" });
		expect([...s.notes.values()].sort()).toEqual(["I like tabs", "noted"]);
	});

	test("follows a fact that is corrected, marked wrong, ended and deleted", () => {
		const s = makeStore();
		const fact = added(s, { ...note, text: "I like tabs", origin: "app" });
		const [noteId] = [...s.notes.keys()];
		const next = s.facts.correct(fact.id, "I like spaces");
		expect([...s.notes]).toEqual([[noteId, "I like spaces"]]);
		s.facts.markWrong([next.id]);
		expect([...s.notes]).toEqual([[noteId, "I like tabs"]]);
		s.facts.end(fact.id);
		expect(s.notes.size).toBe(0);
		s.facts.restore(fact.id);
		expect([...s.notes]).toEqual([[noteId, "I like tabs"]]);
		s.facts.delete([fact.id]);
		expect(s.notes.size).toBe(0);
	});
});

describe("what the owner asked neod to remember", () => {
	const said = {
		level: "said",
		origin: "command",
		quote: "please remember the green gate",
	} as const;
	function filled() {
		const s = makeStore();
		const of = (text: string, over: Partial<FactInput> = {}) =>
			added(s, { text, ...over }).id;
		return {
			s,
			of,
			drawn: of("drawn by the model", { quote: "drawn words" }),
			drawnSaid: of("drawn from typed words", { level: "said" }),
			own: of("noted by the model on its own", { origin: "assistant" }),
			command: of("asked by the command", said),
			tool: of("asked of the model", { ...said, origin: "assistant" }),
		};
	}

	test("stays when a computer goes, without the link, the quote or the computer", () => {
		const { s, command, tool } = filled();
		s.facts.removeFor({ by: "device", device: "d1" });
		expect(current(s)).toEqual(["asked by the command", "asked of the model"]);
		for (const id of [command, tool])
			expect(now(s, id)).toMatchObject({
				quote: null,
				source: { type: "none" },
				level: "said",
			});
		expect(now(s, command).source).toEqual({ type: "none" });
	});

	test("stays when old conversations go, and the computer stays named", () => {
		const { s, command } = filled();
		h.now.value += 400 * 86_400_000;
		s.facts.removeFor({ by: "age", months: 6 });
		expect(current(s)).toEqual(["asked by the command", "asked of the model"]);
		expect(now(s, command).source).toEqual({ type: "none", device: "d1" });
		expect(now(s, command).quote).toBeNull();
	});

	test("stays when everything goes, and so does its key", () => {
		const { s, command, of } = filled();
		of("written in the app", {
			level: "owner",
			origin: "app",
			source: { type: "none" },
		});
		s.facts.removeFor({ by: "everything" });
		expect(current(s)).toEqual([
			"asked by the command",
			"asked of the model",
			"written in the app",
		]);
		expect(s.keys.get("p1")).not.toBeNull();
		expect(now(s, command).source).toEqual({ type: "none", device: "d1" });
	});

	test("a deleted chat takes what the model noted on its own, not what was asked", () => {
		const s = makeStore();
		const chat = { type: "chat", chat: "c1", message: "m1" } as const;
		added(s, { text: "drawn", origin: "chat", source: chat });
		added(s, { text: "noted", origin: "assistant", source: chat });
		const asked = added(s, {
			text: "asked",
			origin: "assistant",
			source: chat,
			level: "said",
			quote: "remember it",
		});
		s.facts.removeFor({ chat: "c1" });
		expect(current(s)).toEqual(["asked"]);
		expect(now(s, asked.id)).toMatchObject({
			quote: null,
			source: { type: "none" },
		});
	});

	test("goes with its project, like every fact", () => {
		const { s, of } = filled();
		of("written in the app", {
			level: "owner",
			origin: "app",
			source: { type: "none" },
		});
		s.facts.removeFor({ by: "project", project: "p1" });
		expect(current(s)).toEqual([]);
		expect(s.keys.get("p1")).toBeNull();
	});

	test("counts when it is asked for after it was drawn", () => {
		const s = makeStore();
		const drawn = added(s, { level: "said", quote: "drawn words" });
		const again = s.facts.add(
			input({
				...said,
				source: { type: "none", device: "d1" },
			}),
		);
		expect(again).toMatchObject({ outcome: "known", fact: { id: drawn.id } });
		s.facts.removeFor({ by: "device", device: "d1" });
		expect(current(s)).toEqual(["Deploy with make release"]);
	});
});

describe("deleting", () => {
	test("is recorded before it happens, and takes the links with it", () => {
		const s = makeStore();
		const old = added(s);
		const next = added(s, { text: "Deploy by hand", replaces: old.id });
		s.facts.delete([old.id, "nothing"]);
		expect(s.recorded).toEqual([{ kind: "fact", id: old.id, at: h.now.value }]);
		expect(s.facts.get(old.id)).toBeNull();
		expect(now(s, next.id).replaces).toBeNull();
	});

	test("when it cannot be recorded nothing is deleted", () => {
		const s = makeStore();
		const fact = added(s, {
			project: null,
			origin: "app",
			source: { type: "none" },
		});
		s.state.fails = true;
		expect(() => s.facts.delete([fact.id])).toThrow(/nothing was deleted/);
		expect(now(s, fact.id).id).toBe(fact.id);
		expect(s.notes.size).toBe(1);
	});

	test("no listener, log line or error holds a fact's text", () => {
		const s = makeStore();
		s.facts.onChange(() => {
			throw new Error("zzmarker of a listener");
		});
		const fact = added(s, { text: "zzmarker text", quote: "zzmarker quoted" });
		const errors: string[] = [];
		const caught = (run: () => void) => {
			try {
				run();
			} catch (error) {
				errors.push(String(error));
			}
		};
		caught(() => s.facts.correct(fact.id, `zzmarker ${"a".repeat(3000)}`));
		caught(() => s.facts.add(input({ text: `zzmarker ${"a".repeat(3000)}` })));
		s.state.fails = true;
		caught(() => s.facts.delete([fact.id]));
		s.keys.remove("p1");
		s.keys.ensure("p1");
		s.facts.list({ projects: null, everywhere: true });
		expect(errors.length).toBe(3);
		expect(s.logged.length).toBeGreaterThan(0);
		expect(JSON.stringify([s.changed, s.logged, errors])).not.toContain(
			"zzmarker",
		);
	});

	test("the files of the memory folder never held a fact", async () => {
		const s = makeStore();
		added(s, { text: "zzmarker on disk" });
		expect((await bytesBelow(h.dir)).toString("latin1")).not.toContain(
			"zzmarker",
		);
	});
});

describe("what changed in a project", () => {
	test("comes oldest change first, of that project only, and after a place in it", () => {
		const s = makeStore();
		const at = h.now.value;
		const first = added(s, { text: "The first" });
		h.now.value = at + 10;
		const second = added(s, { text: "The second" });
		added(s, { project: "p2", text: "Of another project" });
		added(s, { project: null, text: "Of no project" });
		const texts = (list: { fact: MemoryFact | null }[]) =>
			list.map((c) => c.fact?.text);
		const all = s.facts.changed("p1", null, 10);
		expect(texts(all)).toEqual(["The first", "The second"]);
		expect(all.map((c) => c.at)).toEqual([at, at + 10]);
		expect(texts(s.facts.changed("p1", null, 1))).toEqual(["The first"]);
		const place = { at, id: first.id };
		expect(texts(s.facts.changed("p1", place, 10))).toEqual(["The second"]);
		// a change of an old fact brings it back, at the end
		h.now.value = at + 20;
		s.facts.end(first.id);
		const after = s.facts.changed("p1", { at: at + 10, id: second.id }, 10);
		expect(after.map((c) => [c.id, c.fact?.state, c.at])).toEqual([
			[first.id, "replaced", at + 20],
		]);
	});

	test("a fact that cannot be read is listed with its place, without text", () => {
		const s = makeStore();
		const first = added(s, { text: "The first" });
		h.now.value += 1;
		const second = added(s, { text: "The second" });
		h.db.$client
			.prepare("update memory_fact set sealed = x'00' where id = ?")
			.run(first.id);
		expect(s.facts.changed("p1", null, 10)).toMatchObject([
			{ id: first.id, fact: null },
			{ id: second.id },
		]);
		expect(s.facts.changed("p1", null, 1)).toHaveLength(1);
	});
});
