import { describe, expect, it } from "vitest";
import { chartSamples } from "./series";

type Point = { timestamp: number; v: number };
const at = (timestamp: number, v = 0) => ({ timestamp, v }) as Point;
const T0 = 1_000_000;

describe("chartSamples", () => {
	it("keeps the history as it is and appends live samples one per step", () => {
		const history = [at(T0), at(T0 + 10_000)];
		const live = [
			at(T0 + 15_000),
			at(T0 + 20_000),
			at(T0 + 25_000),
			at(T0 + 30_000),
		];
		expect(chartSamples(history, live, 10_000).map((s) => s.timestamp)).toEqual(
			[T0, T0 + 10_000, T0 + 20_000, T0 + 30_000],
		);
	});

	it("never repeats a point the history already covers", () => {
		const history = [at(T0), at(T0 + 10_000)];
		const live = [at(T0), at(T0 + 10_000), at(T0 + 20_000)];
		expect(chartSamples(history, live, 10_000).map((s) => s.timestamp)).toEqual(
			[T0, T0 + 10_000, T0 + 20_000],
		);
	});

	it("shows only live samples while the history is still loading", () => {
		expect(
			chartSamples([], [at(T0), at(T0 + 5_000), at(T0 + 10_000)], 10_000).map(
				(s) => s.timestamp,
			),
		).toEqual([T0, T0 + 10_000]);
	});
});
