import { HostSample } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { MetricsDriver } from "../ports.js";

// Run against every MetricsDriver adapter (mock now, real in 0a.9).
export function runMetricsContract(createDriver: () => MetricsDriver): void {
	describe("MetricsDriver contract", () => {
		test("sample matches the HostSample schema", async () => {
			const sample = await createDriver().sample();
			expect(HostSample.safeParse(sample).success).toBe(true);
		});

		test("percentages are within 0-100", async () => {
			const sample = await createDriver().sample();
			expect(sample.cpuPercent).toBeGreaterThanOrEqual(0);
			expect(sample.cpuPercent).toBeLessThanOrEqual(100);
		});

		test("byte counts are non-negative", async () => {
			const sample = await createDriver().sample();
			expect(sample.memory.total).toBeGreaterThanOrEqual(0);
			expect(sample.memory.used).toBeGreaterThanOrEqual(0);
			expect(sample.memory.cache).toBeGreaterThanOrEqual(0);
			expect(sample.disk.total).toBeGreaterThanOrEqual(0);
			expect(sample.disk.used).toBeGreaterThanOrEqual(0);
		});

		test("consecutive samples have increasing timestamps", async () => {
			const driver = createDriver();
			const first = await driver.sample();
			const second = await driver.sample();
			expect(second.timestamp).toBeGreaterThan(first.timestamp);
		});
	});
}
