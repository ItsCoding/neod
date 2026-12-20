import { describe, expect, it } from "vitest";
import { SPARK_SHAPE, slotSeries, sparkPath } from "./spark";

const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);

describe("sparkline", () => {
	it("sums the points into slots, oldest first, and leaves empty slots at zero", () => {
		const step = 300_000;
		const s = {
			stepMs: step,
			points: [
				// the last 5 minutes and the 5 minutes before: both in the newest slot of a 1h view (5 minutes per slot)
				{ t: NOW - step, bytesIn: 10, bytesOut: 1 },
				{ t: NOW - 3 * step, bytesIn: 4, bytesOut: 2 },
			],
		};
		const { bytesIn, bytesOut } = slotSeries(s, "1h", NOW);
		expect(bytesIn).toHaveLength(SPARK_SHAPE["1h"].slots);
		expect(bytesIn.at(-1)).toBe(10);
		expect(bytesIn.at(-3)).toBe(4);
		expect(bytesIn.reduce((a, b) => a + b, 0)).toBe(14);
		expect(bytesOut.reduce((a, b) => a + b, 0)).toBe(3);
		expect(bytesIn.filter((v) => v === 0)).toHaveLength(10);
	});

	it("folds a day of five-minute points into 48 slots and ignores points before the span", () => {
		const step = 300_000;
		const points = Array.from({ length: 288 }, (_, i) => ({
			t: NOW - (i + 1) * step,
			bytesIn: 1,
			bytesOut: 0,
		}));
		points.push({ t: NOW - 3 * 86_400_000, bytesIn: 999, bytesOut: 0 });
		const { bytesIn } = slotSeries({ stepMs: step, points }, "24h", NOW);
		expect(bytesIn).toHaveLength(48);
		expect(bytesIn.every((v) => v === 6)).toBe(true);
	});

	it("draws a path that spans the box and stays inside it", () => {
		const d = sparkPath([0, 5, 10], 10, 100, 40);
		expect(d.startsWith("M0.0,37.0")).toBe(true);
		expect(d).toContain("100.0,4.0");
		expect(sparkPath([0, 5, 10], 10, 100, 40, true).endsWith("Z")).toBe(true);
		expect(sparkPath([], 0, 100, 40)).toBe("");
		// an all-zero series is a flat line on the floor
		expect(sparkPath([0, 0], 0, 100, 40)).toBe("M0.0,37.0 L100.0,37.0");
	});
});
