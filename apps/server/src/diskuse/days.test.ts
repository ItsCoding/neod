import { describe, expect, test } from "vitest";
import {
	dayKey,
	dayLength,
	daysUpTo,
	fullDays,
	shiftDay,
	splitByDay,
} from "./days.js";

const ZONE = "Europe/Berlin";
const HOUR = 3_600_000;
// local midnight of 2026-12-24 (UTC+1)
const MIDNIGHT = Date.UTC(2026, 11, 23, 23);

describe("days", () => {
	test("an interval over midnight is split by the time on each side", () => {
		expect(
			splitByDay(MIDNIGHT - HOUR, MIDNIGHT + 3 * HOUR, 1000, ZONE),
		).toEqual([
			{ day: "2026-12-23", ms: HOUR, bytes: 250 },
			{ day: "2026-12-24", ms: 3 * HOUR, bytes: 750 },
		]);
	});

	test("the shares are whole numbers that add up, over many days", () => {
		const shares = splitByDay(MIDNIGHT - 7, MIDNIGHT + 72 * HOUR, 101, ZONE);
		expect(shares.map((s) => s.day)).toEqual([
			"2026-12-23",
			"2026-12-24",
			"2026-12-25",
			"2026-12-26",
		]);
		expect(shares.reduce((sum, s) => sum + s.bytes, 0)).toBe(101);
		for (const s of shares) {
			expect(Number.isInteger(s.bytes)).toBe(true);
			expect(s.bytes).toBeGreaterThanOrEqual(0);
		}
	});

	test("an interval without a length is on the day it ends", () => {
		expect(splitByDay(MIDNIGHT, MIDNIGHT, 5, ZONE)).toEqual([
			{ day: "2026-12-24", ms: 0, bytes: 5 },
		]);
	});

	for (const [day, hours] of [
		["2026-03-29", 23],
		["2026-10-25", 25],
	] as const)
		test(`${day} lasts ${hours} hours, and an interval over it fills exactly that`, () => {
			expect(dayLength(day, ZONE)).toBe(hours * HOUR);
			const before = splitByDay(0, 0, 0, ZONE);
			expect(before).toHaveLength(1);
			const from = Date.parse(`${shiftDay(day, -1)}T12:00:00Z`);
			const to = Date.parse(`${shiftDay(day, 1)}T12:00:00Z`);
			const shares = splitByDay(from, to, 48_000, ZONE);
			expect(shares.find((s) => s.day === day)?.ms).toBe(hours * HOUR);
			expect(shares.reduce((sum, s) => sum + s.ms, 0)).toBe(to - from);
		});

	test("calendar days, not spans of 24 hours", () => {
		expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28");
		expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
		expect(daysUpTo("2026-10-26", 3)).toEqual([
			"2026-10-24",
			"2026-10-25",
			"2026-10-26",
		]);
		expect(dayKey(MIDNIGHT - 1, ZONE)).toBe("2026-12-23");
		expect(dayKey(MIDNIGHT, ZONE)).toBe("2026-12-24");
	});

	test("a full day is one with nine tenths of its own length covered", () => {
		const covered = (day: string, hours: number) => ({
			day,
			coveredMs: hours * HOUR,
		});
		expect(
			fullDays(
				[
					covered("2026-12-24", 21.6),
					covered("2026-12-23", 21.5),
					// 20.7 of 23 hours is nine tenths; 21.6 of 25 is not
					covered("2026-03-29", 20.7),
					covered("2026-10-25", 21.6),
				],
				ZONE,
			).map((d) => d.day),
		).toEqual(["2026-12-24", "2026-03-29"]);
	});
});
