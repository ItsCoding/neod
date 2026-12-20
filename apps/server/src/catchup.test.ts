import { describe, expect, test } from "vitest";
import {
	CATCH_UP_DELAY_MS,
	CATCH_UP_ORDER,
	CATCH_UP_STAGGER_MS,
	createCatchUpGate,
} from "./catchup.js";

describe("the catch-up gate", () => {
	test("each scheduler is let go 2 minutes after the start, one minute after the one before", () => {
		let now = 1_000_000;
		const gate = createCatchUpGate(() => now);
		expect(CATCH_UP_DELAY_MS).toBe(120_000);
		expect(CATCH_UP_STAGGER_MS).toBe(60_000);
		for (const name of CATCH_UP_ORDER) expect(gate.ready(name)).toBe(false);
		now += 119_999;
		expect(gate.ready("backups")).toBe(false);
		now += 1;
		expect(gate.ready("backups")).toBe(true);
		expect(gate.ready("autoupdate")).toBe(false);
		now += 60_000;
		expect(gate.ready("autoupdate")).toBe(true);
		expect(gate.ready("vulns")).toBe(false);
		now += 10 * 60_000;
		for (const name of CATCH_UP_ORDER) expect(gate.ready(name)).toBe(true);
	});

	test("the times are one minute apart in the order of the list, and the clock at creation is the start", () => {
		const gate = createCatchUpGate(() => 5_000);
		const times = CATCH_UP_ORDER.map((n) => gate.opensAt(n));
		expect(times[0]).toBe(5_000 + 120_000);
		for (let i = 1; i < times.length; i++)
			expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBe(60_000);
	});

	test("zero delay and stagger open everything at once (the mock host and the tests)", () => {
		const gate = createCatchUpGate(() => 1, { delayMs: 0, staggerMs: 0 });
		for (const name of CATCH_UP_ORDER) expect(gate.ready(name)).toBe(true);
	});
});
