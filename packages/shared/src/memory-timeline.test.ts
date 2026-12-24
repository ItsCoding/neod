import { describe, expect, test } from "vitest";
import { costSteps, dayOf, weekStartOf } from "./memory-timeline.js";

// Local times: `dayOf` counts in the zone of whoever calls it.
const local = (y: number, m: number, d: number, h: number, min = 0) =>
	new Date(y, m - 1, d, h, min).getTime();

describe("dayOf", () => {
	test("01:30 belongs to the day before when the day ends at 04:00", () => {
		const at = local(2026, 12, 24, 1, 30);
		expect(dayOf(at, 0)).toBe("2026-12-24");
		expect(dayOf(at, 4)).toBe("2026-12-23");
		expect(dayOf(local(2026, 12, 24, 4), 4)).toBe("2026-12-24");
		expect(dayOf(local(2027, 1, 1, 3, 59), 4)).toBe("2026-12-31");
	});

	test("across a change of clock days stay days", () => {
		// The last Sundays of March and October, when the clock moves in much of the world.
		for (const [y, m, d] of [
			[2026, 3, 29],
			[2026, 10, 25],
		] as const) {
			const want = `${y}-${String(m).padStart(2, "0")}-${d}`;
			expect(dayOf(local(y, m, d, 4), 4)).toBe(want);
			expect(dayOf(local(y, m, d, 23, 59), 4)).toBe(want);
		}
	});
});

describe("weekStartOf", () => {
	test("is the Monday, or the Sunday", () => {
		// 2026-12-24 is a Thursday, 2026-12-27 a Sunday.
		expect(weekStartOf("2026-12-24", 1)).toBe("2026-12-21");
		expect(weekStartOf("2026-12-24", 0)).toBe("2026-12-20");
		expect(weekStartOf("2026-12-27", 1)).toBe("2026-12-21");
		expect(weekStartOf("2026-12-27", 0)).toBe("2026-12-27");
		expect(weekStartOf("2027-01-01", 1)).toBe("2026-12-28");
	});
});

describe("costSteps", () => {
	const row = (session: string, at: number, costTotal: number | null) => ({
		session,
		at,
		costTotal,
	});

	test("takes the difference to the total before, per session, whatever the order", () => {
		expect(
			costSteps([row("a", 2, 3), row("b", 1, 10), row("a", 1, 1)]),
		).toEqual([2, 10, 1]);
	});

	test("cost starting again at 0 counts from 0", () => {
		expect(costSteps([row("a", 1, 5), row("a", 2, 1), row("a", 3, 4)])).toEqual(
			[5, 1, 3],
		);
	});

	test("a row without a cost adds nothing and loses nothing", () => {
		expect(
			costSteps([row("a", 1, 1), row("a", 2, null), row("a", 3, 3)]),
		).toEqual([1, 0, 2]);
	});

	test("rows of one instant count in the order of their totals", () => {
		expect(costSteps([row("a", 1, 3), row("a", 1, 2)])).toEqual([1, 2]);
	});
});
