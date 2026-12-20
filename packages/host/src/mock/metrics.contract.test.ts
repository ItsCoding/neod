import { afterEach, expect, test, vi } from "vitest";
import { runMetricsContract } from "../contract/metrics.contract.js";
import { createMockMetrics } from "./metrics.js";
import { SEED_TIMESTAMP } from "./seed.js";

afterEach(() => {
	vi.restoreAllMocks();
});

runMetricsContract(() => createMockMetrics());

test("mock sample is deterministic and shows 23 % CPU", async () => {
	const clock = () => SEED_TIMESTAMP;
	const sample = await createMockMetrics(clock).sample();
	expect(sample.cpuPercent).toBe(23);
	expect(sample).toEqual(await createMockMetrics(clock).sample());
});

test("the default clock follows wall time and never repeats or goes back", async () => {
	vi.spyOn(Date, "now")
		.mockReturnValueOnce(5_000)
		.mockReturnValueOnce(4_000)
		.mockReturnValueOnce(5_000);
	const driver = createMockMetrics();
	const times: number[] = [];
	for (let i = 0; i < 3; i++) times.push((await driver.sample()).timestamp);
	expect(times).toEqual([5_000, 5_001, 5_002]);
});
