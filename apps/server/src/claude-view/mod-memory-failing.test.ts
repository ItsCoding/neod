// A call that gives nothing is made again, later each time and six times for the same rows at most. Rows no call takes
// are given up then, and the model is told that earlier steps were left out. A new turn ends the wait; the tries are still
// counted. Made-up projects and conversations only.

import { describe, expect, it } from "vitest";
import { answered, type ModelCall, pass } from "./mod-memory-harness.js";
import {
	LONG,
	MINUTE,
	noteCalls,
	session,
	summaryCalls,
	work,
} from "./mod-memory-session.js";

type Session = Awaited<ReturnType<typeof session>>;

const NOTHING = {
	notes: [],
	session: { asked: "Page the list", done: "", learned: "", next: "" },
};
/** An answer that was cut off. */
const cut = () => ({ ...answered(NOTHING), text: '{"notes":[' });
const marks = (call: ModelCall) => [
	...new Set(call.prompt.match(/TURN\d+\b/g) ?? []),
];
/** Answers as `reply` says, and keeps when each call was made. */
function timed(s: Session, reply: (call: ModelCall) => unknown) {
	const at: number[] = [];
	s.pc.model = (call) => {
		at.push(s.pc.now);
		return reply(call);
	};
	return () =>
		at.slice(1).map((time, i) => (time - (at[i] as number)) / MINUTE);
}

describe("a call that keeps giving nothing", () => {
	it("is made again after 5, 10, 20, 40 and 60 minutes, and then no more", async () => {
		const s = await session();
		const waits = timed(s, cut);
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		await pass(s.pc, 6 * 60 * MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(6);
		for (const [i, least] of [5, 10, 20, 40, 60].entries()) {
			expect(waits()[i]).toBeGreaterThanOrEqual(least);
			expect(waits()[i]).toBeLessThanOrEqual(least + 5);
		}
	});

	it("gives its rows up, and what came after them reaches the model", async () => {
		const s = await session();
		const long = "All the plants of the garden, one by one. ".repeat(48);
		timed(s, (call) =>
			/TURN0\b/.test(call.prompt) ? cut() : answered(NOTHING),
		);
		await s.turn(
			Array.from({ length: 12 }, (_, i) =>
				work(s.pc, `TURN${i} ${long}`),
			).flat(),
		);
		await pass(s.pc, 6 * 60 * MINUTE);
		const calls = noteCalls(s.pc);
		expect(calls.filter((c) => marks(c).includes("TURN0"))).toHaveLength(6);
		const after = calls.slice(6);
		expect(after[0]?.prompt).toMatch(/\[Earlier steps left out: \d+\]/);
		expect(after.flatMap(marks)).toContain("TURN11");
		expect(calls.length).toBeLessThanOrEqual(8);
	});

	it("is made again at once after a new turn", async () => {
		const s = await session();
		timed(s, cut);
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		await pass(s.pc, 17 * MINUTE);
		expect(noteCalls(s.pc)).toHaveLength(3);
		await s.turn(work(s.pc, `TURN1 ${LONG}`));
		expect(noteCalls(s.pc)).toHaveLength(4);
		expect(marks(noteCalls(s.pc)[3] as ModelCall)).toEqual(["TURN0", "TURN1"]);
	});

	it("gives its rows up after six tries also while turns go on", async () => {
		const s = await session();
		const long = "All the plants of the garden, one by one. ".repeat(48);
		timed(s, (call) =>
			/TURN0\b/.test(call.prompt) ? cut() : answered(NOTHING),
		);
		for (let turn = 0; turn < 48; turn++) {
			await s.turn(work(s.pc, `TURN${turn} ${long}`));
			await pass(s.pc, 4 * MINUTE);
		}
		const calls = noteCalls(s.pc);
		expect(
			calls.filter((c) => marks(c).includes("TURN0")).length,
		).toBeLessThanOrEqual(6);
		expect(calls.flatMap(marks)).toContain("TURN40");
	});

	it("holds also for the summary of notes that have no state", async () => {
		const s = await session();
		s.pc.model = (call) =>
			"notes" in call.schema.properties
				? answered({
						notes: [{ kind: "change", title: "Paged the list", text: "Done." }],
						session: { asked: "", done: "", learned: "", next: "" },
					})
				: cut();
		await s.turn();
		await pass(s.pc, 8 * 60 * MINUTE);
		expect(summaryCalls(s.pc).length).toBeGreaterThan(1);
		expect(summaryCalls(s.pc).length).toBeLessThanOrEqual(6);
	});
});
