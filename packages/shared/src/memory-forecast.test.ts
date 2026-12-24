import { describe, expect, test } from "vitest";
import {
	forecastLimit,
	LIMIT_WINDOW_MS,
	type LimitSample,
	limitDrops,
	limitWindows,
} from "./memory-forecast.js";

const HOUR = 3_600_000;
const NOW = 1_700_000_000_000;
const FIVE = LIMIT_WINDOW_MS.five_hour;
const WEEK = LIMIT_WINDOW_MS.seven_day;

/** A reading `ago` hours before now, of a window that resets `left` hours from now. */
const s = (ago: number, percent: number, left: number): LimitSample => ({
	at: NOW - ago * HOUR,
	percent,
	resetsAt: NOW + left * HOUR,
});

describe("forecastLimit", () => {
	test("says it runs out before the reset", () => {
		// 3 of 5 hours gone, 90 % used: 30 %/h, 10 % left, 2 hours to go.
		const f = forecastLimit([s(0, 90, 2)], FIVE, "average", NOW);
		expect(f?.verdict).toBe("runs-out");
		expect(f?.rate).toBeCloseTo(30);
		expect(f?.hitsAt).toBeCloseTo(NOW + (10 / 30) * HOUR);
		expect(f?.safeRate).toBeCloseTo(5);
	});

	test("says on track", () => {
		const f = forecastLimit([s(0, 30, 2)], FIVE, "average", NOW);
		expect(f?.verdict).toBe("ok");
		expect(f?.projected).toBeCloseTo(50);
		expect(f?.hitsAt).toBeNull();
	});

	test("says tight from 85 percent projected", () => {
		expect(forecastLimit([s(0, 51, 2)], FIVE, "average", NOW)?.verdict).toBe(
			"tight",
		);
		expect(forecastLimit([s(0, 50, 2)], FIVE, "average", NOW)?.verdict).toBe(
			"ok",
		);
	});

	test("says reached at 100", () => {
		const f = forecastLimit([s(0, 101, 2)], FIVE, "average", NOW);
		expect(f?.verdict).toBe("reached");
		expect(f?.safeRate).toBe(0);
	});

	test("is null for a window that is over, and without a reading", () => {
		expect(forecastLimit([s(6, 40, -1)], FIVE, "average", NOW)).toBeNull();
		expect(forecastLimit([], FIVE, "average", NOW)).toBeNull();
	});

	test("says too early in the first twentieth of a window", () => {
		expect(forecastLimit([s(0, 9, 4.8)], FIVE, "average", NOW)?.verdict).toBe(
			"early",
		);
		expect(
			forecastLimit([s(0, 1, 7 * 24 - 4)], WEEK, "average", NOW)?.verdict,
		).toBe("early");
	});

	test("counts the last two hours only when asked", () => {
		const window = [s(2, 10, 2), s(1, 40, 2), s(0, 50, 2)];
		expect(forecastLimit(window, FIVE, "recent", NOW)?.rate).toBeCloseTo(20);
		expect(forecastLimit(window, FIVE, "average", NOW)?.rate).toBeCloseTo(
			50 / 3,
		);
	});

	test("takes the average when the recent readings span under 15 minutes", () => {
		const f = forecastLimit([s(0, 30, 2)], FIVE, "recent", NOW);
		expect(f?.rate).toBeCloseTo(10);
	});

	test("keeps the time of an old reading and counts its rate up to now", () => {
		const f = forecastLimit([s(2, 30, 2)], FIVE, "average", NOW);
		expect(f?.asOf).toBe(NOW - 2 * HOUR);
		expect(f?.percent).toBe(30);
		expect(f?.rate).toBeCloseTo(10);
	});
});

describe("limitWindows", () => {
	test("reset times that differ by seconds are one window, oldest window first", () => {
		const windows = limitWindows([
			{ at: 3, percent: 3, resetsAt: NOW + 5 * HOUR + 1_000 },
			{ at: 1, percent: 1, resetsAt: NOW },
			{ at: 2, percent: 2, resetsAt: NOW + 5 * HOUR },
		]);
		expect(windows.map((w) => w.map((r) => r.percent))).toEqual([[1], [2, 3]]);
	});
});

describe("limitDrops", () => {
	test("a fall of 10 points is a drop, of 9 is not", () => {
		expect(
			limitDrops([s(3, 50, 2), s(2, 41, 2), s(1, 60, 2), s(0, 50, 2)]),
		).toEqual([{ at: NOW, from: 60, to: 50 }]);
	});
});
