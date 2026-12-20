import { describe, expect, test } from "vitest";
import { HostSample } from "./metrics.js";

const sample = {
	timestamp: 1_790_000_000_000,
	cpuPercent: 12.5,
	load1: 0.5,
	load5: 0.4,
	load15: 0.3,
	memory: { total: 8_000_000_000, used: 3_000_000_000, cache: 1_000_000_000 },
	disk: {
		total: 500_000_000_000,
		used: 120_000_000_000,
		readBps: 1024,
		writeBps: 2048,
	},
	network: [{ iface: "eth0", rxBps: 100, txBps: 200 }],
};

describe("HostSample", () => {
	test("accepts a complete sample", () => {
		expect(HostSample.safeParse(sample).success).toBe(true);
	});

	test("accepts an optional temperature", () => {
		expect(
			HostSample.safeParse({ ...sample, temperatureC: 48.5 }).success,
		).toBe(true);
	});

	test("rejects negative memory", () => {
		const bad = { ...sample, memory: { ...sample.memory, used: -1 } };
		expect(HostSample.safeParse(bad).success).toBe(false);
	});

	test("rejects a missing disk section", () => {
		const { disk: _disk, ...rest } = sample;
		expect(HostSample.safeParse(rest).success).toBe(false);
	});
});
