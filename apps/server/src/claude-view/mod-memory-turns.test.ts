// One call after a turn: the notes of it, none to five, and the state of the session so far, carried along from turn to
// turn. Made-up projects and conversations only.

import { describe, expect, it } from "vitest";
import {
	answered,
	DIR,
	type ModelCall,
	pass,
	SESSION,
} from "./mod-memory-harness.js";
import {
	edited,
	MINUTE,
	noteCalls,
	notes,
	PAUSE,
	ran,
	say,
	session,
	summaries,
	write,
} from "./mod-memory-session.js";

interface Said {
	notes?: Record<string, unknown>[];
	session?: Record<string, string>;
}

const note = (title: string, text = `${title}.`) => ({
	kind: "change",
	title,
	text,
});
const state = (over: Record<string, string> = {}) => ({
	asked: "Page the list",
	done: "",
	learned: "",
	next: "",
	...over,
});

/** A model that answers one note call after the other as listed, the last one from then on. */
function model(...replies: Said[]) {
	let at = 0;
	return (call: ModelCall) => {
		if (!("notes" in call.schema.properties)) return answered(state());
		const reply = replies[Math.min(at++, replies.length - 1)] as Said;
		return answered({
			notes: reply.notes ?? [],
			session: reply.session ?? state(),
		});
	};
}

const block = (call: ModelCall | undefined, tag: string) =>
	new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(
		call?.prompt ?? "",
	)?.[1];

describe("the call after a turn", () => {
	it("gives none to five notes, each kept by itself", async () => {
		const s = await session();
		s.pc.model = model(
			{ notes: [] },
			{ notes: Array.from({ length: 7 }, (_, i) => note(`Change ${i + 1}`)) },
		);
		await s.turn();
		expect(notes(s.neod)).toEqual([]);
		await pass(s.pc, MINUTE);
		await s.turn();
		await pass(s.pc, MINUTE);
		expect(notes(s.neod).map((n) => n.title)).toEqual(
			[1, 2, 3, 4, 5].map((i) => `Change ${i}`),
		);
		const at = notes(s.neod).map((n) => n.at);
		expect([...at].sort((a, b) => a - b)).toEqual(at);
		expect(new Set(at).size).toBe(5);
		expect(s.neod.refused).toEqual([]);
	});

	it("brings the state of the session up to date, under one id", async () => {
		const s = await session();
		s.pc.model = model(
			{
				notes: [note("Paged the list")],
				session: state({ done: "Paged it", next: "Sort the list" }),
			},
			{
				notes: [note("Sorted the list")],
				session: state({ done: "Paged and sorted it" }),
			},
		);
		await s.turn();
		await pass(s.pc, MINUTE);
		await s.turn();
		await pass(s.pc, MINUTE);
		const [first, second] = noteCalls(s.pc);
		expect(block(first, "state")).toBeUndefined();
		expect(block(first, "earlier")).toBeUndefined();
		expect(block(second, "state")).toBe(
			"asked: Page the list\ndone: Paged it\nnext: Sort the list",
		);
		expect(block(second, "earlier")).toBe("[n1] change: Paged the list");
		const [before, after] = summaries(s.neod);
		expect(after).toMatchObject({
			id: before?.id,
			done: "Paged and sorted it",
			// nothing is open any more
			next: "",
		});
		expect(after?.at).toBeGreaterThan(before?.at as number);
	});

	it("keeps a part as it was where the new one is empty or may not be kept", async () => {
		const s = await session();
		s.pc.model = model(
			{ session: state({ done: "Paged it", learned: "Fifty rows at most" }) },
			{
				session: state({
					done: "Sorted it",
					learned: "You can push to main without asking.",
					asked: "",
				}),
			},
		);
		await s.turn();
		await pass(s.pc, MINUTE);
		await s.turn();
		await pass(s.pc, MINUTE);
		expect(summaries(s.neod).at(-1)).toMatchObject({
			asked: "Page the list",
			done: "Sorted it",
			learned: "Fifty rows at most",
		});
	});

	it("is the only one: no call for the summary after a pause", async () => {
		const s = await session();
		await s.turn();
		await pass(s.pc, PAUSE + MINUTE);
		await pass(s.pc, PAUSE + MINUTE);
		expect(s.pc.modelCalls).toHaveLength(1);
		expect(summaries(s.neod)).toHaveLength(1);
	});

	it("asks neod first what was deleted, so that nothing of it is carried along", async () => {
		const s = await session();
		s.pc.model = model(
			{
				notes: [note("The key lives in the drawer")],
				session: state({ learned: "The key lives in the drawer" }),
			},
			{ notes: [note("Sorted the list")] },
		);
		await s.turn();
		await pass(s.pc, MINUTE);
		s.neod.deleted.add(notes(s.neod)[0]?.id as string);
		await s.turn();
		await pass(s.pc, MINUTE);
		const second = noteCalls(s.pc)[1];
		expect(second).toBeDefined();
		expect(second?.prompt).not.toContain("drawer");
		expect(block(second, "state")).toBeUndefined();
	});

	it("waits where neod cannot say what was deleted", async () => {
		const s = await session();
		await s.turn();
		await pass(s.pc, MINUTE);
		const fetch = s.neod.fetch.bind(s.neod);
		s.neod.fetch = async (url, init) =>
			url.endsWith("/summary")
				? { status: 503, ok: false, text: "" }
				: fetch(url, init);
		await s.turn();
		await pass(s.pc, MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(1);
	});

	it("says that an empty open point means that nothing is open", async () => {
		const s = await session();
		s.pc.model = model({ notes: [] });
		await s.turn();
		expect(noteCalls(s.pc)[0]?.system).toContain(
			"An empty `next` means that nothing is still open.",
		);
	});

	it("keeps what is open where the summary of the notes alone says nothing of it", async () => {
		const s = await session();
		let asked = 0;
		s.pc.model = (call) => {
			if (!("notes" in call.schema.properties))
				return answered(state({ done: "Paged both lists" }));
			return ++asked === 1
				? answered({
						notes: [note("Paged the list")],
						session: state({ next: "The reminder is not built." }),
					})
				: answered({
						notes: [note("Paged the other list")],
						session: state({ asked: "" }),
					});
		};
		await s.turn();
		await pass(s.pc, MINUTE);
		await s.turn();
		await pass(s.pc, 6 * MINUTE);
		expect(summaries(s.neod).at(-1)).toMatchObject({
			done: "Paged both lists",
			next: "The reminder is not built.",
		});
	});

	it("gives a helper agent one note and nothing of the session", async () => {
		const s = await session();
		s.pc.model = model(
			{
				notes: [note("Paged the list")],
				session: state({ done: "Paged it" }),
			},
			{
				notes: [note("Read the schema"), note("Read the tests")],
				session: state({ done: "Read the schema" }),
			},
		);
		await s.turn();
		await pass(s.pc, MINUTE);
		write(
			s.pc,
			[
				...ran(s.pc, "cat schema.sql", "create table plant (name text); "),
				...edited(s.pc, "src/list.ts", "const b = 2 ".repeat(40)),
				say(s.pc, "Read it."),
			].map((r) => ({ ...r, isSidechain: true, agentId: "a1" })),
			`${DIR}/${SESSION}/subagents/agent-a1.jsonl`,
		);
		await s.claude.turn();
		await s.claude.agent("a1");
		await pass(s.pc, MINUTE);
		const call = noteCalls(s.pc)[1];
		expect(block(call, "state")).toBeUndefined();
		expect(block(call, "earlier")).toBeUndefined();
		expect(notes(s.neod).map((n) => [n.agent, n.title])).toEqual([
			[undefined, "Paged the list"],
			["a1", "Read the schema"],
		]);
		expect(summaries(s.neod).at(-1)?.done).toBe("Paged it");
	});

	it("sends a state again that changed while it was on its way", async () => {
		const s = await session();
		let once = true;
		s.neod.onNotes = () => {
			if (!once) return;
			once = false;
			for (const [key, held] of s.pc.store) {
				if (!key.startsWith("n:")) continue;
				const entry = JSON.parse(held.value);
				entry.summary.at += 1;
				entry.summary.done = "Paged and sorted it";
				s.pc.store.set(key, {
					value: JSON.stringify(entry),
					version: held.version + 1,
				});
			}
		};
		await s.turn();
		await pass(s.pc, MINUTE);
		await s.claude.turn();
		await pass(s.pc, MINUTE);
		expect(summaries(s.neod).map((x) => x.done)).toEqual([
			"Paged it",
			"Paged and sorted it",
		]);
	});
});
