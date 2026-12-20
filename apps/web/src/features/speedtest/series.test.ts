import { describe, expect, it } from "vitest";
import { bw, history, run, summary } from "./fixtures";
import { axisOf, boxStats, historySeries, setsOf, timeLabels } from "./series";

describe("historySeries", () => {
	it("converts to Mbps and leaves gaps for failed and skipped runs and for a partial run's missing values", () => {
		const h = history([
			summary({ id: "a", startedAt: 1000 }),
			summary({
				id: "b",
				startedAt: 2000,
				status: "failed",
				error: "No internet connection",
			}),
			summary({
				id: "c",
				startedAt: 3000,
				status: "skipped",
				error: "No internet connection",
			}),
			summary({
				id: "d",
				startedAt: 4000,
				status: "partial",
				upBps: null,
				latencyUpMs: null,
			}),
		]);
		const s = historySeries(h);
		expect(s.times).toEqual([1000, 2000, 3000, 4000]);
		expect(s.down).toEqual([143, null, null, 143]);
		expect(s.up).toEqual([24.5, null, null, null]);
		expect(s.latency).toEqual([37.7, null, null, 37.7]);
		// the worse of the loaded latencies; the only one there when the other is missing
		expect(s.loaded).toEqual([88.4, null, null, 61.2]);
		expect(s.jitter).toEqual([2.4, null, null, 2.4]);
		expect(s.pause).toEqual([false, false, false, false]);
	});

	const H = 3_600_000;
	const runsAt = (...hours: number[]) =>
		history(
			hours.map((h, i) =>
				summary({ id: `r${i}`, startedAt: 1_800_000_000_000 + h * H }),
			),
		);

	it("a pause of more than twice the usual spacing is a gap point of its own, in the middle of the pause", () => {
		// every 6 hours, then three days of nothing, then every 6 hours again
		const s = historySeries(runsAt(0, 6, 12, 18, 24, 96, 102, 108));
		expect(s.times).toHaveLength(9);
		expect(s.pause).toEqual([
			false,
			false,
			false,
			false,
			false,
			true,
			false,
			false,
			false,
		]);
		expect(s.times[5]).toBe(1_800_000_000_000 + 60 * H);
		for (const list of [s.down, s.up, s.latency, s.loaded, s.jitter]) {
			expect(list[5]).toBeNull();
			expect(list[4]).not.toBeNull();
			expect(list[6]).not.toBeNull();
		}
	});

	it("spacing up to twice the usual one is no pause, and runs at one instant make no pauses", () => {
		expect(historySeries(runsAt(0, 6, 12, 24, 30)).pause).toEqual([
			false,
			false,
			false,
			false,
			false,
		]);
		expect(historySeries(runsAt(0, 0, 0, 0)).pause).toEqual([
			false,
			false,
			false,
			false,
		]);
		expect(historySeries(runsAt(0)).pause).toEqual([false]);
		expect(historySeries(history([])).times).toEqual([]);
	});
});

describe("boxStats", () => {
	it("five numbers of 1 to 5", () => {
		expect(boxStats([5, 1, 3, 2, 4])).toEqual({
			min: 1,
			q1: 2,
			median: 3,
			q3: 4,
			max: 5,
		});
	});
	it("one value is every number; nothing is null", () => {
		expect(boxStats([7])).toEqual({ min: 7, q1: 7, median: 7, q3: 7, max: 7 });
		expect(boxStats([])).toBeNull();
	});
});

describe("setsOf", () => {
	it("groups by size, smallest first, with measured against planned", () => {
		const points = {
			bandwidth: [
				bw("down", 1e6, 100, 1),
				bw("down", 1e5, 40, 2),
				bw("down", 1e5, 50, 3),
				bw("up", 1e7, 20, 4),
			],
			latency: [],
			bursts: { idle: null, loaded: null },
		};
		const down = setsOf(points, "down");
		expect(down.map((s) => [s.bytes, s.values.length, s.planned])).toEqual([
			[1e5, 2, 10],
			[1e6, 1, 8],
		]);
		expect(down[0]?.values).toEqual([40, 50]);
		expect(setsOf(points, "up").map((s) => [s.bytes, s.planned])).toEqual([
			[1e7, 4],
		]);
	});

	it("a size the list does not know is planned as measured", () => {
		const points = {
			bandwidth: [bw("down", 123, 1, 1)],
			latency: [],
			bursts: { idle: null, loaded: null },
		};
		expect(setsOf(points, "down")[0]?.planned).toBe(1);
		expect(setsOf(run().points ?? points, "down").length).toBeGreaterThan(0);
	});
});

describe("axes", () => {
	it("three round grid lines above the largest value", () => {
		expect(axisOf(150)).toEqual({ max: 180, ticks: [60, 120, 180] });
		expect(axisOf(24)).toEqual({ max: 30, ticks: [10, 20, 30] });
		expect(axisOf(0).max).toBeGreaterThan(0);
	});

	it("labels the start, middle and end, and gives each point a tooltip time", () => {
		const t0 = new Date(2026, 10, 1, 8, 0).getTime();
		const t1 = new Date(2026, 10, 3, 8, 0).getTime();
		const t2 = new Date(2026, 10, 5, 8, 0).getTime();
		const { tips, axis } = timeLabels([t0, t1, t2], "7d");
		expect(tips).toHaveLength(3);
		expect(axis).toHaveLength(3);
		expect(timeLabels([], "24h")).toEqual({ tips: [], axis: [] });
	});

	it("the middle label is the time of the point in the middle, not the middle of the time span", () => {
		const d = (day: number) => new Date(2026, 10, day, 8, 0).getTime();
		// 28 runs over six days, then ten in one evening: the point in the middle (index 18 of 38) is from the evening of day 6
		const times = [
			...Array.from({ length: 28 }, (_, i) => d(1) + i * 5 * 3_600_000),
			...Array.from({ length: 10 }, (_, i) => d(7) + i * 60_000),
		];
		const { axis } = timeLabels(times, "7d");
		const label = (t: number) =>
			new Date(t).toLocaleDateString([], { day: "numeric", month: "short" });
		expect(axis).toEqual([
			label(times[0] as number),
			label(times[18] as number),
			label(times[37] as number),
		]);
		// the old reading: the middle of the span
		expect(axis[1]).not.toBe(
			label(((times[0] as number) + (times[37] as number)) / 2),
		);
	});

	it("labels that read the same get the clock time; identical ones are listed once", () => {
		const t = new Date(2026, 11, 1, 8, 0).getTime();
		const sameDay = timeLabels([t, t + 3_600_000, t + 7_200_000], "7d").axis;
		expect(new Set(sameDay).size).toBe(3);
		expect(timeLabels([t], "30d").axis).toHaveLength(1);
		expect(timeLabels([t, t, t], "24h").axis).toHaveLength(1);
	});

	it('a pause point reads "No tests" in the tooltip', () => {
		const t = new Date(2026, 11, 1, 8, 0).getTime();
		const { tips } = timeLabels([t, t + 86_400_000, t + 2 * 86_400_000], "7d", [
			false,
			true,
			false,
		]);
		expect(tips[1]).toMatch(/^No tests/);
		expect(tips[0]).not.toMatch(/^No tests/);
	});
});
