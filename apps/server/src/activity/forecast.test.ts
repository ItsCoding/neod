import { describe, expect, test } from "vitest";
import { forecastFill, type UsedPoint } from "./forecast.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GB = 1e9;

/** One point every 5 minutes for `hours`, growing `perDay` bytes a day from `start`. */
function growing(
	hours: number,
	start: number,
	perDay: number,
	noise = 0,
): UsedPoint[] {
	const out: UsedPoint[] = [];
	for (let t = 0; t <= hours * HOUR; t += 300_000)
		out.push({
			at: 1_000_000 + t,
			used: start + (perDay * t) / DAY + (out.length % 2 ? noise : -noise),
		});
	return out;
}

describe("forecastFill", () => {
	test("a disk that gains 10 GB a day, 100 GB from full, is full in about 10 days", () => {
		const points = growing(48, 400 * GB, 10 * GB);
		const last = points.at(-1) as UsedPoint;
		const now = last.at;
		const result = forecastFill(points, last.used + 100 * GB, now);
		expect(result.reason).toBe("none");
		expect(result.bytesPerDay / GB).toBeCloseTo(10, 1);
		expect((result.fullAt as number) - now).toBeCloseTo(10 * DAY, -7);
		expect(result.basedOnHours).toBeCloseTo(48, 5);
	});

	test("noise around a trend does not move the answer much", () => {
		const points = growing(72, 100 * GB, 5 * GB, 0.2 * GB);
		const last = points.at(-1) as UsedPoint;
		const result = forecastFill(points, last.used + 50 * GB, last.at);
		expect(result.bytesPerDay / GB).toBeGreaterThan(4.5);
		expect(result.bytesPerDay / GB).toBeLessThan(5.5);
	});

	test("under six hours of history there is no date", () => {
		const points = growing(5, 1 * GB, 10 * GB);
		const result = forecastFill(points, 100 * GB, points.at(-1)?.at ?? 0);
		expect(result).toMatchObject({ fullAt: null, reason: "short-history" });
		expect(result.basedOnHours).toBeCloseTo(5, 5);
	});

	test("too few points is a short history too", () => {
		const result = forecastFill(
			[
				{ at: 0, used: 1 },
				{ at: 10 * HOUR, used: 2 },
			],
			100,
			10 * HOUR,
		);
		expect(result.reason).toBe("short-history");
		expect(forecastFill([], 100, 0).reason).toBe("short-history");
	});

	test("a flat disk, an emptying disk and one growing by less than a MiB a day are not filling", () => {
		for (const perDay of [0, -5 * GB, 100]) {
			const points = growing(48, 100 * GB, perDay);
			const result = forecastFill(points, 200 * GB, points.at(-1)?.at ?? 0);
			expect(result, String(perDay)).toMatchObject({
				fullAt: null,
				reason: "not-filling",
			});
		}
	});

	test("a disk that is already full is full now", () => {
		const points = growing(48, 100 * GB, 10 * GB);
		const last = points.at(-1) as UsedPoint;
		const result = forecastFill(points, last.used - 1, last.at);
		expect(result.fullAt).toBe(last.at);
	});

	test("more than ten years away is not a date", () => {
		const points = growing(48, 1 * GB, 2 * 1024 * 1024);
		const last = points.at(-1) as UsedPoint;
		const result = forecastFill(points, last.used + 100 * GB, last.at);
		expect(result).toMatchObject({ fullAt: null, reason: "not-filling" });
	});

	test("points in any order give the same answer", () => {
		const points = growing(24, 10 * GB, 3 * GB);
		const reversed = [...points].reverse();
		const last = points.at(-1) as UsedPoint;
		expect(forecastFill(reversed, 50 * GB, last.at)).toEqual(
			forecastFill(points, 50 * GB, last.at),
		);
	});
});
