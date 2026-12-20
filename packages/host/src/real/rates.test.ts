import { describe, expect, test } from "vitest";
import { type CounterSnapshot, rates } from "./rates.js";

function counters(overrides: Partial<CounterSnapshot> = {}): CounterSnapshot {
	return {
		uptimeMs: 1_000_000,
		cpu: { idle: 8500, total: 10000 },
		net: { eth0: { rx: 1_000_000, tx: 500_000 } },
		disk: { read: 512_000, write: 1_024_000 },
		...overrides,
	};
}

describe("rates", () => {
	test("cpu percent is the busy share of the jiffies since prev", () => {
		const next = counters({
			uptimeMs: 1_002_000,
			cpu: { idle: 9270, total: 11000 },
		});
		expect(rates(counters(), next).cpuPercent).toBe(23);
	});

	test("network and disk rates are bytes per second over the uptime interval", () => {
		const next = counters({
			uptimeMs: 1_002_000,
			net: { eth0: { rx: 13_000_000, tx: 4_500_000 } },
			disk: { read: 512_000 + 24_000_000, write: 1_024_000 + 3_072_000 },
		});
		const result = rates(counters(), next);
		expect(result.network).toEqual([
			{ iface: "eth0", rxBps: 6_000_000, txBps: 2_000_000 },
		]);
		expect(result.disk).toEqual({ readBps: 12_000_000, writeBps: 1_536_000 });
	});

	test("a counter going backwards yields a zero rate, never a negative one", () => {
		const next = counters({
			uptimeMs: 1_002_000,
			cpu: { idle: 100, total: 200 },
			net: { eth0: { rx: 10, tx: 10 } },
			disk: { read: 0, write: 0 },
		});
		const result = rates(counters(), next);
		expect(result.cpuPercent).toBe(0);
		expect(result.network).toEqual([{ iface: "eth0", rxBps: 0, txBps: 0 }]);
		expect(result.disk).toEqual({ readBps: 0, writeBps: 0 });
	});

	test("no elapsed time yields zero rates", () => {
		const next = counters({
			net: { eth0: { rx: 9_000_000, tx: 9_000_000 } },
		});
		const result = rates(counters(), next);
		expect(result.network).toEqual([{ iface: "eth0", rxBps: 0, txBps: 0 }]);
		expect(result.disk).toEqual({ readBps: 0, writeBps: 0 });
	});

	test("an interface missing from prev has a zero rate", () => {
		const next = counters({
			uptimeMs: 1_002_000,
			net: { eth0: { rx: 13_000_000, tx: 500_000 }, veth1: { rx: 5, tx: 5 } },
		});
		const result = rates(counters(), next);
		expect(result.network).toEqual([
			{ iface: "eth0", rxBps: 6_000_000, txBps: 0 },
			{ iface: "veth1", rxBps: 0, txBps: 0 },
		]);
	});
});
