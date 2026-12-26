import { describe, expect, test } from "vitest";
import { withGaps } from "./activity-gaps.js";

const MINUTE = 60_000;
const at = (...minutes: number[]) => minutes.map((m) => ({ at: m * MINUTE }));
const shape = (list: ({ at: number } | null)[]) =>
	list.map((p) => (p === null ? "-" : p.at / MINUTE));

describe("withGaps", () => {
	test("points at the tier's step are left as they are", () => {
		const points = at(1, 2, 3, 4);
		expect(withGaps(points, MINUTE, 4 * MINUTE)).toEqual(points);
	});

	test("an uneven spacing of 60 to 90 seconds makes no gap", () => {
		const points = [0, 60_000, 150_000, 210_000, 330_000].map((t) => ({
			at: t,
		}));
		expect(withGaps(points, MINUTE, 420_000)).toEqual(points);
	});

	test("a hole in the middle becomes empty steps", () => {
		expect(shape(withGaps(at(1, 2, 6, 7), MINUTE, 7 * MINUTE))).toEqual([
			1,
			2,
			"-",
			"-",
			"-",
			6,
			7,
		]);
	});

	test("a hole up to now becomes empty steps at the end", () => {
		expect(shape(withGaps(at(1, 2), MINUTE, 5 * MINUTE))).toEqual([
			1,
			2,
			"-",
			"-",
			"-",
		]);
	});

	test("no points stay no points", () => {
		expect(withGaps([], MINUTE, 5 * MINUTE)).toEqual([]);
	});

	test("a hole of any length writes a bounded number of empty steps", () => {
		const list = withGaps(at(0, 10_000_000), MINUTE, 20_000_000 * MINUTE);
		expect(list.length).toBeLessThanOrEqual(8002);
		expect(list.at(1)).toBeNull();
	});

	test("a clock that went back makes no gap", () => {
		const points = at(5, 3, 4);
		expect(withGaps(points, MINUTE, 4 * MINUTE)).toEqual(points);
	});
});
