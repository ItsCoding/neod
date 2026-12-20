import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { runMetricsContract } from "../contract/metrics.contract.js";
import { createRealMetrics } from "./metrics.js";

const root = fileURLToPath(
	new URL("../../test/fixtures/proc/t1", import.meta.url),
);

// Never repeats a millisecond, so the strict-increase timestamp check holds.
function steppingClock(start: number): () => number {
	let now = start;
	return () => {
		const current = now;
		now += 1000;
		return current;
	};
}

runMetricsContract(() =>
	createRealMetrics({ root, clock: steppingClock(1_000) }),
);

test("the second sample is a delta from the first", async () => {
	const driver = createRealMetrics({ root, clock: steppingClock(1_000) });
	const first = await driver.sample();
	const second = await driver.sample();
	// First read: average since boot of the t1 fixture (1730 busy of 11000 jiffies).
	expect(first.cpuPercent).toBeCloseTo((100 * 1730) / 11000, 6);
	// The fixture is static, so the delta between two reads is 0 % CPU.
	expect(second.cpuPercent).toBe(0);
});
