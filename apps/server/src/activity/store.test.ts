import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityRow } from "@neo/shared";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { ActivityStore, ROW_CAP, SERIES_CAP, TIERS } from "./store.js";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

const row = (
	kind: ActivityRow["kind"],
	key: string,
	patch: Partial<ActivityRow> = {},
): ActivityRow => ({
	kind,
	key,
	name: key,
	stack: null,
	service: null,
	cpuPct: 0,
	memBytes: 0,
	ioReadBps: 0,
	ioWriteBps: 0,
	netRxBps: 0,
	netTxBps: 0,
	usedBytes: null,
	totalBytes: null,
	pids: null,
	state: null,
	...patch,
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: T0 };
	const errors: unknown[] = [];
	const store = new ActivityStore({
		db,
		clock: () => state.now,
		onError: (e) => errors.push(e),
	});
	return { db, state, store, errors };
}

const sql = (db: ReturnType<typeof openDb>, text: string) =>
	db.$client.prepare(text).all() as Record<string, unknown>[];

describe("writing", () => {
	test("nothing is written before a tier's step has passed; then one row per series with the mean of the samples", () => {
		const { state, store, db } = setup();
		store.record(
			[row("container", "web", { cpuPct: 10, netRxBps: 100 })],
			state.now,
		);
		state.now += 30_000;
		store.record(
			[row("container", "web", { cpuPct: 30, netRxBps: 300 })],
			state.now,
		);
		expect(store.count()).toBe(0);
		state.now += 30_000;
		store.record(
			[row("container", "web", { cpuPct: 20, netRxBps: 200 })],
			state.now,
		);
		const rows = sql(
			db,
			"select tier, kind, key, cpu_pct, net_rx_bps, ts from activity_sample",
		);
		expect(rows).toEqual([
			{
				tier: "m1",
				kind: "container",
				key: "web",
				// the first sample opened the window; the three of them are in the mean
				cpu_pct: 20,
				net_rx_bps: 200,
				ts: T0 + MIN,
			},
		]);
	});

	test("the coarser tiers write on their own step", () => {
		const { state, store, db } = setup();
		for (let i = 0; i <= 30; i++) {
			store.record(
				[row("host", "host", { cpuPct: i % 2 ? 10 : 20 })],
				state.now,
			);
			state.now += MIN;
		}
		const counts = Object.fromEntries(
			sql(db, "select tier, count(*) n from activity_sample group by tier").map(
				(r) => [r.tier, r.n],
			),
		);
		expect(counts).toEqual({ m1: 30, m5: 6, m30: 1 });
	});

	test("a series that appears later is averaged over its own samples, and one that leaves is written once", () => {
		const { state, store, db } = setup();
		store.record([row("container", "a", { cpuPct: 10 })], state.now);
		state.now += 30_000;
		store.record(
			[
				row("container", "a", { cpuPct: 10 }),
				row("container", "b", { cpuPct: 40 }),
			],
			state.now,
		);
		state.now += 30_000;
		store.record([row("container", "a", { cpuPct: 10 })], state.now);
		const rows = sql(
			db,
			"select key, cpu_pct from activity_sample where tier = 'm1' order by key",
		);
		expect(rows).toEqual([
			{ key: "a", cpu_pct: 10 },
			{ key: "b", cpu_pct: 40 },
		]);
		state.now += MIN;
		store.record([row("container", "a", { cpuPct: 10 })], state.now);
		expect(
			sql(
				db,
				"select key from activity_sample where tier = 'm1' and ts = " +
					state.now,
			).map((r) => r.key),
		).toEqual(["a"]);
	});

	test("disk rows carry used and total bytes", () => {
		const { state, store, db } = setup();
		const disk = row("disk", "/", { usedBytes: 100, totalBytes: 1000 });
		store.record([disk], state.now);
		state.now += MIN;
		store.record([{ ...disk, usedBytes: 200 }], state.now);
		expect(
			sql(db, "select used_bytes, total_bytes from activity_sample")[0],
		).toEqual({
			used_bytes: 150,
			total_bytes: 1000,
		});
	});

	test("only SERIES_CAP series are stored, the host and stacks before containers and units", () => {
		const { state, store, db } = setup();
		const many = [
			...Array.from({ length: SERIES_CAP + 20 }, (_, i) =>
				row("unit", `u${i}`),
			),
			row("host", "host"),
			row("stack", "s"),
		];
		store.record(many, state.now);
		state.now += MIN;
		store.record(many, state.now);
		const kept = sql(db, "select kind from activity_sample where tier = 'm1'");
		expect(kept).toHaveLength(SERIES_CAP);
		expect(kept.some((r) => r.kind === "host")).toBe(true);
		expect(kept.some((r) => r.kind === "stack")).toBe(true);
	});
});

describe("retention", () => {
	test("rows older than their tier leave with the next write", () => {
		const { state, store, db } = setup();
		const insert = db.$client.prepare(
			"insert into activity_sample (ts, tier, kind, key) values (?, ?, 'host', 'host')",
		);
		insert.run(T0 + MIN - TIERS.m1.keepMs - 1, "m1");
		insert.run(T0 + MIN - TIERS.m1.keepMs + 1, "m1");
		insert.run(T0 + MIN - TIERS.m5.keepMs - 1, "m5");
		insert.run(T0 + MIN - TIERS.m30.keepMs - 1, "m30");
		insert.run(T0 + MIN - TIERS.m30.keepMs + 1, "m30");
		store.record([row("host", "host")], state.now);
		state.now += MIN;
		store.record([row("host", "host")], state.now);
		expect(
			sql(
				db,
				"select tier, ts - " +
					(T0 + MIN) +
					" as d from activity_sample where ts <= " +
					T0 +
					" order by tier, ts",
			),
		).toEqual([
			{ tier: "m1", d: -TIERS.m1.keepMs + 1 },
			{ tier: "m30", d: -TIERS.m30.keepMs + 1 },
		]);
	});

	test("the cap holds the steady state of every series the round may store", () => {
		expect(ROW_CAP).toBeGreaterThanOrEqual(
			SERIES_CAP *
				(Object.values(TIERS) as { stepMs: number; keepMs: number }[]).reduce(
					(sum, t) => sum + t.keepMs / t.stepMs,
					0,
				),
		);
	});

	test("over the row cap every tier gives up its oldest rows in proportion, so no tier and no short range goes empty", () => {
		const { db, state } = setup();
		const capped = new ActivityStore({
			db,
			clock: () => state.now,
			rowCap: 1000,
		});
		db.$client.exec(
			"create temp table seq(n integer); insert into seq with recursive c(n) as (select 1 union all select n + 1 from c where n < 2000) select n from c;",
		);
		const fill = (tier: string, count: number, step: number) =>
			db.$client.exec(
				`insert into activity_sample (ts, tier, kind, key) select ${T0} - ${step} * (${count} - n), '${tier}', 'unit', 'k' || (n % 10) from seq where n <= ${count}`,
			);
		fill("m1", 1200, MIN);
		fill("m5", 600, 5 * MIN);
		fill("m30", 200, 30 * MIN);
		capped.record([row("host", "host")], state.now);
		state.now += MIN;
		capped.record([row("host", "host")], state.now);
		expect(capped.count()).toBeLessThanOrEqual(1000);
		for (const tier of ["m1", "m5", "m30"])
			expect(
				sql(
					db,
					`select count(*) n, max(ts) newest from activity_sample where tier = '${tier}'`,
				)[0]?.n as number,
			).toBeGreaterThan(50);
		// the newest rows are the ones that stay
		expect(
			sql(db, "select max(ts) m from activity_sample where tier = 'm1'")[0]
				?.m as number,
		).toBeGreaterThanOrEqual(T0);
	});

	test("120 series over a day: the 24 h chart still spans the day, the 7 d and 30 d ranges are served, and no short range is empty", () => {
		const { db, state } = setup();
		const store = new ActivityStore({ db, clock: () => state.now });
		const rows = [
			row("host", "host", { cpuPct: 5 }),
			...Array.from({ length: 119 }, (_, i) =>
				row(i % 3 === 0 ? "container" : "unit", `s${i}`, { cpuPct: 1 }),
			),
		];
		for (let i = 0; i <= 24 * 60; i++) {
			store.record(rows, state.now);
			state.now += MIN;
		}
		for (const [kind, key] of [
			["host", "host"],
			["container", "s0"],
			["unit", "s1"],
		] as const) {
			const day = store.history(kind, key, "24h");
			expect(day.length).toBeGreaterThan(1400);
			expect(day[day.length - 1]?.at ?? 0).toBeGreaterThan(
				(day[0]?.at ?? 0) + 23.9 * 60 * MIN,
			);
			for (const range of ["15m", "1h", "6h"] as const)
				expect(store.history(kind, key, range).length).toBeGreaterThan(10);
			expect(store.history(kind, key, "7d").length).toBeGreaterThan(200);
			expect(store.history(kind, key, "30d").length).toBeGreaterThan(40);
		}
		expect(store.count()).toBeLessThanOrEqual(ROW_CAP);
	});
});

describe("restart and clock", () => {
	test("a new store continues from the newest row: no point is written at once, history is still there", () => {
		const { state, store, db } = setup();
		store.record([row("container", "web", { cpuPct: 10 })], state.now);
		state.now += MIN;
		store.record([row("container", "web", { cpuPct: 10 })], state.now);
		expect(store.count()).toBe(1);
		const again = new ActivityStore({ db, clock: () => state.now });
		state.now += 10_000;
		again.record([row("container", "web", { cpuPct: 50 })], state.now);
		expect(again.count()).toBe(1);
		expect(again.history("container", "web", "1h")).toHaveLength(1);
		state.now += MIN;
		again.record([row("container", "web", { cpuPct: 50 })], state.now);
		expect(again.count()).toBe(2);
	});

	test("a clock that stepped back deletes nothing and writes nothing until it passes the newest row", () => {
		const { state, store, db } = setup();
		for (let i = 0; i < 4; i++) {
			store.record([row("host", "host")], state.now);
			state.now += MIN;
		}
		expect(store.count()).toBe(3);
		const before = sql(db, "select ts from activity_sample order by ts");
		// the clock is now T0 + 1 min, behind the newest row (T0 + 3 min)
		state.now = T0 + MIN;
		for (let i = 0; i < 5; i++) {
			store.record([row("host", "host")], state.now);
			state.now += MIN / 2;
		}
		expect(sql(db, "select ts from activity_sample order by ts")).toEqual(
			before,
		);
		// past the newest row it writes again
		state.now = T0 + 6 * MIN;
		store.record([row("host", "host")], state.now);
		state.now += MIN;
		store.record([row("host", "host")], state.now);
		expect(store.count()).toBeGreaterThan(3);
	});

	test("a store that starts with the clock behind its newest row keeps the history", () => {
		const { state, store, db } = setup();
		for (let i = 0; i < 4; i++) {
			store.record([row("host", "host")], state.now);
			state.now += MIN;
		}
		const again = new ActivityStore({ db, clock: () => state.now });
		state.now = T0 - 20 * MIN;
		again.record([row("host", "host")], state.now);
		state.now += MIN;
		again.record([row("host", "host")], state.now);
		expect(again.count()).toBe(3);
	});
});

describe("queries", () => {
	function filled() {
		const ctx = setup();
		for (let i = 0; i < 70; i++) {
			ctx.store.record(
				[
					row("container", "a", { cpuPct: i % 100 }),
					row("container", "b", { cpuPct: 1 }),
					row("vm", "uuid", { cpuPct: 5 }),
					row("disk", "/", { usedBytes: 1000 + i, totalBytes: 5000 }),
				],
				ctx.state.now,
			);
			ctx.state.now += MIN;
		}
		return ctx;
	}

	test("history answers a range from the tier that fits, oldest first, within the span", () => {
		const { store, state } = filled();
		const hour = store.history("container", "a", "1h");
		expect(hour).toHaveLength(60);
		expect(hour[0]?.at).toBeLessThan(hour[1]?.at ?? 0);
		expect(hour.every((p) => p.at >= state.now - 3600_000)).toBe(true);
		expect(store.history("container", "a", "15m").length).toBeLessThanOrEqual(
			16,
		);
		// 7 d comes from the 5 minute tier
		expect(store.history("container", "a", "7d").length).toBe(13);
		expect(store.history("container", "nope", "1h")).toEqual([]);
		expect(store.history("vm", "a", "1h")).toEqual([]);
	});

	test("series gives every series of a kind for the sparklines", () => {
		const { store } = filled();
		const series = store.series("container", "1h");
		expect(series.map((s) => s.key)).toEqual(["a", "b"]);
		expect(series[1]?.points.every((p) => p.cpuPct === 1)).toBe(true);
	});

	test("used points of a mount come from the 5 minute tier", () => {
		const { store } = filled();
		const points = store.usedPoints("/");
		expect(points).toHaveLength(13);
		expect(points.every((p) => p.used >= 1000)).toBe(true);
		expect(store.usedPoints("/nope")).toEqual([]);
	});

	test("a key with SQL in it is only ever a value", () => {
		const { store } = filled();
		expect(store.history("container", "a' or '1'='1", "1h")).toEqual([]);
		expect(store.count()).toBeGreaterThan(0);
	});
});

describe("a busy database", () => {
	test("a write that finds the database locked is skipped and counted, not waited for, and the timeout is put back", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-activity-"));
		try {
			const path = join(dir, "neo.db");
			const db = openDb(path);
			runMigrations(db);
			const other = new Database(path);
			const state = { now: T0 };
			const store = new ActivityStore({ db, clock: () => state.now });
			store.record([row("host", "host")], state.now);
			state.now += MIN;
			other.exec("begin immediate");
			const started = Date.now();
			store.record([row("host", "host")], state.now);
			expect(Date.now() - started).toBeLessThan(1000);
			expect(store.skippedWrites).toBe(1);
			expect(db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
			other.exec("rollback");
			other.close();
			// the next round writes again
			state.now += MIN;
			store.record([row("host", "host")], state.now);
			expect(store.count()).toBe(1);
			db.$client.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failure that is not busy goes to onError and the sampler goes on", () => {
		const { state, store, db, errors } = setup();
		db.$client.exec(
			"create trigger nope before insert on activity_sample begin select raise(abort, 'no'); end;",
		);
		store.record([row("host", "host")], state.now);
		state.now += MIN;
		expect(() => store.record([row("host", "host")], state.now)).not.toThrow();
		expect(errors).toHaveLength(1);
		expect(store.count()).toBe(0);
	});
});
