import { describe, expect, test } from "vitest";
import type { HardwareDriver } from "../ports.js";

const SERIES_SAFE = /^[a-z0-9-]{1,40}$/;

// Run against every HardwareDriver adapter (the real one over the NUC's fixture tree, the mock).
export function runHardwareContract(
	createDriver: () => HardwareDriver | Promise<HardwareDriver>,
): void {
	describe("HardwareDriver contract", () => {
		test("a reading has 12 or more threads with finite counters, busy never above total", async () => {
			const reading = await (await createDriver()).read();
			expect(Number.isFinite(reading.at)).toBe(true);
			expect(reading.threads.length).toBeGreaterThanOrEqual(12);
			const ids = new Set<number>();
			for (const t of reading.threads) {
				expect(ids.has(t.id), `thread ${t.id} twice`).toBe(false);
				ids.add(t.id);
				for (const value of [t.busy, t.total, t.core])
					expect(Number.isFinite(value) && value >= 0).toBe(true);
				expect(t.busy).toBeLessThanOrEqual(t.total);
				if (t.mhz !== null) expect(t.mhz).toBeGreaterThan(0);
				if (t.deepIdleUs !== null)
					expect(t.deepIdleUs).toBeGreaterThanOrEqual(0);
			}
		});

		test("series names of disks and mounts are safe and unique", async () => {
			const reading = await (await createDriver()).read();
			for (const list of [reading.disks, reading.nfs]) {
				const names = list.map((d) => d.name);
				for (const name of names) expect(name).toMatch(SERIES_SAFE);
				expect(new Set(names).size).toBe(names.length);
			}
		});

		test("counters never go backwards between two readings", async () => {
			const driver = await createDriver();
			const first = await driver.read();
			const second = await driver.read();
			expect(second.at).toBeGreaterThanOrEqual(first.at);
			const before = new Map(first.threads.map((t) => [t.id, t]));
			for (const t of second.threads) {
				const b = before.get(t.id);
				if (!b) continue;
				expect(t.busy).toBeGreaterThanOrEqual(b.busy);
				expect(t.total).toBeGreaterThanOrEqual(b.total);
				if (t.deepIdleUs !== null && b.deepIdleUs !== null)
					expect(t.deepIdleUs).toBeGreaterThanOrEqual(b.deepIdleUs);
			}
			for (const d of second.disks) {
				const b = first.disks.find((x) => x.name === d.name);
				if (b) {
					expect(d.readBytes).toBeGreaterThanOrEqual(b.readBytes);
					expect(d.writeBytes).toBeGreaterThanOrEqual(b.writeBytes);
					expect(d.ios).toBeGreaterThanOrEqual(b.ios);
				}
			}
			for (const m of second.nfs) {
				const b = first.nfs.find((x) => x.name === m.name);
				if (b) {
					expect(m.readBytes).toBeGreaterThanOrEqual(b.readBytes);
					expect(m.requests).toBeGreaterThanOrEqual(b.requests);
					expect(m.rttMs).toBeGreaterThanOrEqual(b.rttMs);
				}
			}
		});

		test("every part of a reading has a source status, and a source that is not ok says why", async () => {
			const { sources } = await (await createDriver()).read();
			for (const name of [
				"cpu",
				"cpufreq",
				"cpuidle",
				"temperature",
				"gpu",
				"memory",
				"disk",
				"nfs",
				"network",
			]) {
				const source = sources[name];
				expect(source, name).toBeDefined();
				if (source && !source.ok) expect(source.reason, name).toMatch(/\S/);
			}
		});

		test("the facts agree with the reading on the number of threads", async () => {
			const driver = await createDriver();
			const facts = await driver.facts();
			expect((await driver.read()).threads).toHaveLength(facts.threadCount);
			expect(facts.coreCount).toBeGreaterThan(0);
			expect(facts.coreCount).toBeLessThanOrEqual(facts.threadCount);
		});
	});
}
