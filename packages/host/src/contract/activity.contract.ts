import { DiskCounters } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { ActivityDriver } from "../ports.js";

// Run against every ActivityDriver adapter (the real one over a fixture tree, the mock).
export function runActivityContract(
	createDriver: () => ActivityDriver | Promise<ActivityDriver>,
): void {
	describe("ActivityDriver contract", () => {
		test("scopes are relative paths with finite, non-negative counters", async () => {
			const snapshot = await (await createDriver()).scopes();
			expect(snapshot.available).toBe(true);
			expect(snapshot.reason).toBeNull();
			expect(snapshot.cpuCount).toBeGreaterThan(0);
			expect(snapshot.memTotalBytes).toBeGreaterThan(0);
			expect(snapshot.scopes.length).toBeGreaterThan(0);
			const paths = new Set<string>();
			for (const s of snapshot.scopes) {
				expect(s.path.startsWith("/"), s.path).toBe(false);
				expect(s.path.split("/").includes(".."), s.path).toBe(false);
				expect(paths.has(s.path), `${s.path} twice`).toBe(false);
				paths.add(s.path);
				for (const value of [
					s.cpuUsec,
					s.memoryBytes,
					s.ioReadBytes,
					s.ioWriteBytes,
				]) {
					expect(Number.isFinite(value), s.path).toBe(true);
					expect(value, s.path).toBeGreaterThanOrEqual(0);
				}
				if (s.pids !== null) expect(s.pids).toBeGreaterThanOrEqual(0);
			}
		});

		test("counters never go backwards between two readings", async () => {
			const driver = await createDriver();
			const first = await driver.scopes();
			const second = await driver.scopes();
			const before = new Map(first.scopes.map((s) => [s.path, s]));
			for (const s of second.scopes) {
				const old = before.get(s.path);
				if (!old) continue;
				expect(s.cpuUsec, s.path).toBeGreaterThanOrEqual(old.cpuUsec);
				expect(s.ioReadBytes, s.path).toBeGreaterThanOrEqual(old.ioReadBytes);
				expect(s.ioWriteBytes, s.path).toBeGreaterThanOrEqual(old.ioWriteBytes);
			}
			expect(second.at).toBeGreaterThanOrEqual(first.at);
		});

		test("disk counters have the one shape the counting reads, and never go backwards", async () => {
			const driver = await createDriver();
			const first = DiskCounters.parse(await driver.diskCounters());
			const second = DiskCounters.parse(await driver.diskCounters());
			expect(first.disks.length).toBeGreaterThan(0);
			expect(first.groups.length).toBeGreaterThan(0);
			expect(second.bootId).toBe(first.bootId);
			expect(second.uptimeMs).toBeGreaterThanOrEqual(first.uptimeMs);
			const names = new Set(first.disks.map((d) => d.name));
			const paths = new Set<string>();
			for (const g of first.groups) {
				expect(g.path.startsWith("/"), g.path).toBe(false);
				expect(paths.has(g.path), `${g.path} twice`).toBe(false);
				paths.add(g.path);
				for (const line of g.io ?? [])
					if (line.layer === "disk")
						expect(names.has(line.dev), `${g.path} ${line.dev}`).toBe(true);
			}
			// the slices whose children are counted one by one are there themselves
			expect(paths.has("system.slice")).toBe(true);
			const before = new Map(first.disks.map((d) => [d.name, d]));
			for (const d of second.disks) {
				expect(d.readBytes).toBeGreaterThanOrEqual(
					before.get(d.name)?.readBytes ?? 0,
				);
				expect(d.writeBytes).toBeGreaterThanOrEqual(
					before.get(d.name)?.writeBytes ?? 0,
				);
			}
		});

		test("facts are plausible", async () => {
			const facts = await (await createDriver()).facts();
			expect(facts.cpuCount).toBeGreaterThan(0);
			expect(facts.load.one).toBeGreaterThanOrEqual(0);
			expect(facts.memory.usedBytes).toBeLessThanOrEqual(
				facts.memory.totalBytes,
			);
			expect(facts.swap.usedBytes).toBeLessThanOrEqual(facts.swap.totalBytes);
			for (const value of Object.values(facts.pressure))
				if (value !== null) {
					expect(value).toBeGreaterThanOrEqual(0);
					expect(value).toBeLessThanOrEqual(100);
				}
			for (const m of facts.mounts) {
				expect(m.mount.startsWith("/"), m.mount).toBe(true);
				expect(m.usedBytes, m.mount).toBeLessThanOrEqual(m.totalBytes);
			}
			for (const s of facts.sensors)
				expect(Number.isFinite(s.value), s.label).toBe(true);
			expect(facts.uptimeSeconds).toBeGreaterThanOrEqual(0);
		});
	});
}
