import type { HistoryPoint } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { buildChart, RANGE } from "./series";

const MIN = 60_000;
const NOW = 20_000 * 86_400_000 + 17 * MIN;

const point = (t: number, p50: number | null, over = {}): HistoryPoint => ({
	t,
	okRatio: p50 === null ? 0 : 1,
	p50Ms: p50,
	p95Ms: p50 === null ? null : p50 * 2,
	maxMs: p50,
	...over,
});

describe("buildChart on a regular axis", () => {
	it("puts each point in its slot of the 24 hours and leaves gaps where nothing answered", () => {
		expect(RANGE["24h"].windowMs / (RANGE["24h"].stepMs ?? 1)).toBe(288);
		const first =
			Math.floor((NOW - RANGE["24h"].windowMs) / (5 * MIN)) * 5 * MIN + 5 * MIN;
		const chart = buildChart(
			[
				point(first, 10),
				point(first + 5 * MIN, null),
				point(first + 10 * MIN, 30),
			],
			"24h",
			NOW,
		);
		expect(chart.p50).toHaveLength(288);
		expect(chart.p50.slice(0, 4)).toEqual([10, null, 30, null]);
		expect(chart.p95.slice(0, 3)).toEqual([20, null, 60]);
		expect(chart.times).toHaveLength(288);
		expect(chart.xlabels).toHaveLength(3);
		expect(chart.lossPoints).toBe(1);
	});

	it("ignores points outside the window", () => {
		const chart = buildChart(
			[point(NOW - 3 * 86_400_000, 5), point(NOW + 86_400_000, 5)],
			"24h",
			NOW,
		);
		expect(chart.p50.every((v) => v === null)).toBe(true);
	});

	it("the 7 and 30 day axes have one slot per 30 minutes and two hours", () => {
		expect(buildChart([], "7d", NOW).p50).toHaveLength(336);
		expect(buildChart([], "30d", NOW).p50).toHaveLength(360);
	});

	it("scales to the slowest answer with room above, at least 10 ms, and ticks at the half and the top", () => {
		const first =
			Math.floor((NOW - 86_400_000) / (5 * MIN)) * 5 * MIN + 5 * MIN;
		const quiet = buildChart([point(first, 2)], "24h", NOW);
		expect(quiet.max).toBe(10);
		expect(quiet.ticks).toEqual([5, 10]);
		const slow = buildChart([point(first, 100)], "24h", NOW);
		// the 95th percentile is 200 ms: 230 rounded up to a ten
		expect(slow.max).toBe(230);
		expect(slow.ticks).toEqual([115, 230]);
		expect(buildChart([], "24h", NOW).max).toBe(10);
	});
});

describe("buildChart for the last hour", () => {
	it("is the probes themselves, in order, as one line", () => {
		const chart = buildChart(
			[
				point(NOW - 90 * MIN, 5),
				point(NOW - 20 * MIN, 12),
				point(NOW - 10 * MIN, null),
				point(NOW - MIN, 20),
			],
			"1h",
			NOW,
		);
		expect(chart.p50).toEqual([12, null, 20]);
		expect(chart.p95).toEqual([12, null, 20]);
		expect(chart.times).toHaveLength(3);
	});
});
