// When the model is asked: once after each turn, what comes while it answers in one next call, the oldest rows first, in
// between during a long turn, sixty times an hour at most, and once more later where a call gave nothing. Made-up
// projects and conversations only.

import { describe, expect, it } from "vitest";
import {
	answered,
	claudeCode,
	failedWith,
	type ModelCall,
	pass,
} from "./mod-memory-harness.js";
import {
	LONG,
	MINUTE,
	noteCalls,
	notes,
	OTHER,
	PAUSE,
	ran,
	say,
	session,
	typed,
	work,
	write,
} from "./mod-memory-session.js";

type Session = Awaited<ReturnType<typeof session>>;

const NOTHING = {
	notes: [],
	session: { asked: "", done: "", learned: "", next: "" },
};
const marks = (call: ModelCall | undefined) => [
	...new Set(call?.prompt.match(/TURN\d+\b/g) ?? []),
];
/** A model that answers when the test says so. */
function held(s: Session) {
	const waiting: (() => void)[] = [];
	s.pc.model = () =>
		new Promise((resolve) => {
			waiting.push(() => resolve(answered(NOTHING)));
		});
	return { answer: () => waiting.shift()?.() };
}

describe("when a call is made", () => {
	it("after each turn, however short the time between them", async () => {
		const s = await session();
		for (let i = 0; i < 5; i++) await s.turn(work(s.pc, `TURN${i} ${LONG}`));
		expect(noteCalls(s.pc).map(marks)).toEqual([
			["TURN0"],
			["TURN1"],
			["TURN2"],
			["TURN3"],
			["TURN4"],
		]);
	});

	it("once for all that came while the call before was running", async () => {
		const s = await session();
		const model = held(s);
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		await s.turn(work(s.pc, `TURN1 ${LONG}`));
		await s.turn(work(s.pc, `TURN2 ${LONG}`));
		expect(noteCalls(s.pc)).toHaveLength(1);
		model.answer();
		await pass(s.pc, 1_000);
		expect(noteCalls(s.pc).map(marks)).toEqual([["TURN0"], ["TURN1", "TURN2"]]);
	});

	it("with the oldest rows first and the rest in the next call", async () => {
		const s = await session();
		const long = "All the plants of the garden, one by one. ".repeat(48);
		await s.turn(
			Array.from({ length: 12 }, (_, i) =>
				work(s.pc, `TURN${i} ${long}`),
			).flat(),
		);
		await pass(s.pc, MINUTE);
		const calls = noteCalls(s.pc);
		expect(calls.length).toBeGreaterThan(1);
		for (const call of calls)
			expect(call.prompt.length).toBeLessThanOrEqual(12_100);
		expect(marks(calls[0])[0]).toBe("TURN0");
		expect(new Set(calls.flatMap(marks)).size).toBe(12);
	});

	it("says how many rows it could not hold, where more wait than are held", async () => {
		const s = await session();
		s.neod.away = true;
		await s.turn(
			Array.from({ length: 400 }, (_, i) => work(s.pc, `TURN${i}`)).flat(),
		);
		s.neod.away = false;
		await pass(s.pc, 20 * MINUTE);
		const over = s.neod.all().length - 1_000;
		expect(over).toBeGreaterThan(0);
		expect(noteCalls(s.pc)[0]?.prompt).toContain(
			`<session>\n[Earlier steps left out: ${over}]\n`,
		);
		expect(noteCalls(s.pc)[1]?.prompt).not.toContain("left out");
	});

	it("in between during a long turn, every five minutes at most", async () => {
		const s = await session();
		await s.claude.turnStart();
		write(s.pc, work(s.pc, `TURN0 ${LONG}`));
		await pass(s.pc, PAUSE - MINUTE);
		expect(noteCalls(s.pc)).toEqual([]);
		await pass(s.pc, 2 * MINUTE);
		expect(noteCalls(s.pc).map(marks)).toEqual([["TURN0"]]);
		write(s.pc, work(s.pc, `TURN1 ${LONG}`));
		await pass(s.pc, PAUSE - 2 * MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(1);
		await pass(s.pc, 2 * MINUTE);
		expect(noteCalls(s.pc).map(marks)).toEqual([["TURN0"], ["TURN1"]]);
		write(s.pc, work(s.pc, `TURN2 ${LONG}`));
		await s.claude.turn();
		expect(noteCalls(s.pc).map(marks)).toEqual([
			["TURN0"],
			["TURN1"],
			["TURN2"],
		]);
		await pass(s.pc, 3 * PAUSE);
		expect(noteCalls(s.pc)).toHaveLength(3);
	});

	it("sixty times an hour at most for a project, whatever the sessions", async () => {
		const s = await session();
		const second = claudeCode(s.pc, s.neod, undefined, OTHER);
		await second.start();
		await second.turn();
		const started = s.pc.now;
		for (let i = 0; i < 70; i++) await s.turn(work(s.pc, `TURN${i} ${LONG}`));
		expect(s.pc.now - started).toBeLessThan(10 * MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(60);
		await pass(s.pc, 70 * MINUTE);
		// what waited goes once the hour has room again
		expect(noteCalls(s.pc).flatMap(marks)).toContain("TURN69");
	});

	it("for the last answer of a turn that was noted in between", async () => {
		const s = await session();
		s.pc.model = () => answered(NOTHING);
		await s.claude.turnStart();
		write(s.pc, work(s.pc, `TURN0 ${LONG}`));
		await pass(s.pc, PAUSE + MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(1);
		write(s.pc, [say(s.pc, "LASTWORD: the list is paged.")]);
		await s.claude.turn();
		await pass(s.pc, MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(2);
		expect(noteCalls(s.pc)[1]?.prompt).toContain("LASTWORD");
	});

	it("for the last answer of a turn too long for one call", async () => {
		const s = await session();
		s.pc.model = () => answered(NOTHING);
		const answers = Array.from({ length: 10 }, () =>
			say(s.pc, "The list is paged now. ".repeat(80)),
		);
		await s.turn([
			typed(s.pc, `TURN0 ${LONG}`),
			...ran(s.pc, "pnpm test", "12 passed"),
			...answers,
			say(s.pc, "LASTWORD: that is all."),
		]);
		await pass(s.pc, MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(2);
		expect(noteCalls(s.pc)[1]?.prompt).toContain("LASTWORD");
	});

	it("is not held back by calls of a clock that was set back", async () => {
		const s = await session();
		s.pc.model = () => answered(NOTHING);
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		const key = [...s.pc.store.keys()].find((k) =>
			k.startsWith("note-calls:"),
		) as string;
		s.pc.store.set(key, {
			value: JSON.stringify({
				at: Array.from({ length: 60 }, () => s.pc.now + 3_600_000),
			}),
			version: 99,
		});
		await s.turn(work(s.pc, `TURN1 ${LONG}`));
		expect(noteCalls(s.pc)).toHaveLength(2);
	});

	it("once more five minutes later where it gave nothing", async () => {
		const s = await session();
		s.pc.model = () => failedWith(null);
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		s.pc.model = () => answered(NOTHING);
		await pass(s.pc, PAUSE - MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(1);
		await pass(s.pc, 2 * MINUTE);
		expect(noteCalls(s.pc).map(marks)).toEqual([["TURN0"], ["TURN0"]]);
		await pass(s.pc, 3 * PAUSE);
		expect(noteCalls(s.pc)).toHaveLength(2);
	});

	it("once neod is back, for what waited", async () => {
		const s = await session();
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		s.neod.away = true;
		await s.turn(work(s.pc, `TURN1 ${LONG}`));
		await pass(s.pc, 3 * PAUSE);
		expect(noteCalls(s.pc)).toHaveLength(1);
		s.neod.away = false;
		await pass(s.pc, 4 * PAUSE);
		expect(noteCalls(s.pc).map(marks)).toEqual([["TURN0"], ["TURN1"]]);
	});

	it("for a typed wish of twenty characters and more, without any tool", async () => {
		const s = await session();
		await s.turn([typed(s.pc, "Do it."), say(s.pc, "Done.")]);
		expect(noteCalls(s.pc)).toEqual([]);
		await s.turn([
			typed(s.pc, "Never a CSS framework in this project."),
			say(s.pc, "Understood."),
		]);
		expect(noteCalls(s.pc)).toHaveLength(1);
		expect(noteCalls(s.pc)[0]?.prompt).toContain("Never a CSS framework");
	});

	it("not for a long message that nobody typed, without any tool", async () => {
		const s = await session();
		await s.turn([
			typed(s.pc, LONG, { promptSource: "sdk", origin: undefined }),
			say(s.pc, "Understood."),
		]);
		expect(noteCalls(s.pc)).toEqual([]);
	});

	it("not under 400 characters for steps alone", async () => {
		const s = await session();
		await s.turn([...ran(s.pc, "ls", "a.ts"), say(s.pc, "One file.")]);
		expect(noteCalls(s.pc)).toEqual([]);
		expect(notes(s.neod)).toEqual([]);
	});
});
