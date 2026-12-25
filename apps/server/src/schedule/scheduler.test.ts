import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { createScheduler } from "./scheduler.js";
import { createScheduleStore } from "./store.js";

const cleanup: Db[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const db of cleanup.splice(0)) db.$client.close();
});

function make() {
	vi.useFakeTimers({ now: 1_000_000 });
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(db);
	const store = createScheduleStore(db);
	const errors: string[] = [];
	const scheduler = createScheduler({
		clock: () => Date.now(),
		store,
		onError: (what) => errors.push(what),
	});
	return { db, store, scheduler, errors };
}

describe("the schedule's rows", () => {
	test("are claimed once, and only when their time has come", () => {
		const { store } = make();
		store.put("k", "a", 2_000_000, { e: "x" });
		expect(store.claim("k", "a", 1_999_999)).toBe(false);
		expect(store.claim("k", "a", 2_000_000)).toBe(true);
		expect(store.claim("k", "a", 2_000_000)).toBe(false);
		// a claimed row is neither moved nor taken away
		store.put("k", "a", 3_000_000, {});
		store.remove("k", "a");
		expect(store.get("k", "a")).toMatchObject({
			at: 2_000_000,
			claimedAt: 2_000_000,
			payload: { e: "x" },
		});
		store.again("k", "a", 2_500_000, "retry:1");
		expect(store.get("k", "a")).toMatchObject({
			at: 2_500_000,
			claimedAt: null,
			result: "retry:1",
		});
		expect(store.nextAt()).toBe(2_500_000);
	});

	test("are found by the start of their key", () => {
		const { store } = make();
		for (const key of ["d1:e1:x", "d1:e2:x", "d2:e1:x"])
			store.put("k", key, 1, {});
		expect(store.under("k", "d1:").map((r) => r.key)).toEqual([
			"d1:e1:x",
			"d1:e2:x",
		]);
		expect(store.under("k", "d1:e2:")).toHaveLength(1);
		expect(store.under("other", "d1:")).toEqual([]);
	});
});

describe("the scheduler", () => {
	test("sleeps until the next row, at most a minute, and not at all without one", async () => {
		const { store, scheduler } = make();
		const runs: number[] = [];
		scheduler.register("k", async (rows) => {
			runs.push(Date.now());
			for (const row of rows) store.claim("k", row.key, Date.now());
		});
		scheduler.start();
		expect(vi.getTimerCount()).toBe(0);
		store.put("k", "a", 1_000_000 + 150_000, {});
		scheduler.poke();
		await vi.advanceTimersByTimeAsync(149_999);
		expect(runs).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(runs).toEqual([1_150_000]);
		expect(vi.getTimerCount()).toBe(0);
		scheduler.stop();
	});

	test("looks again after a minute at what was left, and goes on after a failure", async () => {
		const { store, scheduler, errors } = make();
		let calls = 0;
		scheduler.register("k", async () => {
			calls++;
			if (calls === 1) throw new Error("no");
		});
		store.put("k", "a", 1_000_000, {});
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(calls).toBe(1);
		expect(errors).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(59_999);
		expect(calls).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls).toBe(2);
		scheduler.stop();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(calls).toBe(2);
	});

	test("sets no timer for what a handler cannot do now, and one for what comes later", async () => {
		const { store, scheduler } = make();
		let calls = 0;
		scheduler.register("k", async () => {
			calls++;
			return false;
		});
		store.put("k", "a", 1_000_000, {});
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(calls).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		store.put("k", "b", 1_000_000 + 30_000, {});
		scheduler.poke();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(calls).toBeGreaterThan(1);
		expect(vi.getTimerCount()).toBe(0);
		scheduler.stop();
	});

	test("sees a clock that was set forward within a minute", async () => {
		const { store, scheduler } = make();
		const got: string[] = [];
		scheduler.register("k", async (rows) => {
			for (const row of rows)
				if (store.claim("k", row.key, Date.now())) got.push(row.key);
		});
		store.put("k", "a", 1_000_000 + 3_600_000, {});
		scheduler.start();
		vi.setSystemTime(Date.now() + 7_200_000);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(got).toEqual(["a"]);
		scheduler.stop();
	});
});
