import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HardwareSeries } from "@neo/shared";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { MetricStore } from "./metric-store.js";
import { ROW_CAP, SERIES_CAP, TIERS } from "./tiers.js";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

const values = (entries: Record<string, number>): Map<string, number> =>
	new Map(Object.entries(entries));

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: T0 };
	const errors: unknown[] = [];
	const store = new MetricStore({
		db,
		clock: () => state.now,
		onError: (e) => errors.push(e),
	});
	return { db, state, store, errors };
}

const sql = (db: ReturnType<typeof openDb>, text: string) =>
	db.$client.prepare(text).all() as Record<string, unknown>[];

describe("writing", () => {
	test("nothing is written before a tier's step has passed; then one row per series with the mean of the rounds", () => {
		const { state, store, db } = setup();
		store.record(values({ "cpu.temp.tctl": 50, "gpu.busy": 10 }), state.now);
		state.now += 30_000;
		store.record(values({ "cpu.temp.tctl": 60, "gpu.busy": 20 }), state.now);
		expect(store.count()).toBe(0);
		state.now += 30_000;
		store.record(values({ "cpu.temp.tctl": 55, "gpu.busy": 30 }), state.now);
		expect(
			sql(
				db,
				"select series, tier, at, value from activity_metric order by series",
			),
		).toEqual([
			{ series: "cpu.temp.tctl", tier: "m1", at: T0 + MIN, value: 55 },
			{ series: "gpu.busy", tier: "m1", at: T0 + MIN, value: 20 },
		]);
	});

	test("the m1 row is the mean of the rounds of the minute", () => {
		const { state, store, db } = setup();
		for (const v of [2, 4, 6, 8]) {
			store.record(values({ x: v }), state.now);
			state.now += 20_000;
		}
		// rounds at 0, 20, 40, 60 s: the one at 60 s closes the minute, 2+4+6+8 = 20 over 4
		expect(sql(db, "select value from activity_metric")).toEqual([
			{ value: 5 },
		]);
	});

	test("m5 and m30 are means of the rounds, not of the m1 rows", () => {
		const { state, store, db } = setup();
		// 31 rounds a minute apart; the first minute's value is huge, so a mean of m1 rows would differ
		for (let i = 0; i <= 30; i++) {
			store.record(values({ x: i === 0 ? 1000 : 1 }), state.now);
			state.now += MIN;
		}
		const m5 = sql(
			db,
			"select at, value from activity_metric where tier = 'm5' order by at",
		);
		expect(m5).toHaveLength(6);
		// the first step holds the rounds 0..5: (1000 + 5) / 6
		expect(m5[0]?.value).toBeCloseTo(1005 / 6);
		expect(m5[1]?.value).toBe(1);
		const m30 = sql(db, "select value from activity_metric where tier = 'm30'");
		expect(m30).toHaveLength(1);
		expect(m30[0]?.value).toBeCloseTo((1000 + 30) / 31);
	});

	test("a series that appears later is averaged over its own rounds", () => {
		const { state, store, db } = setup();
		store.record(values({ a: 1 }), state.now);
		state.now += 30_000;
		store.record(values({ a: 1, b: 10 }), state.now);
		state.now += 30_000;
		store.record(values({ a: 1, b: 20 }), state.now);
		expect(
			sql(db, "select value from activity_metric where series = 'b'"),
		).toEqual([{ value: 15 }]);
	});

	test("NaN, Infinity and names that are not series names are not stored", () => {
		const { state, store, db } = setup();
		const round = () =>
			store.record(
				new Map([
					["ok", 1],
					["nan", Number.NaN],
					["inf", Number.POSITIVE_INFINITY],
					["Upper", 1],
					["has space", 1],
					["", 1],
					["a".repeat(121), 1],
				]),
				state.now,
			);
		round();
		state.now += MIN;
		round();
		expect(sql(db, "select distinct series from activity_metric")).toEqual([
			{ series: "ok" },
		]);
	});

	test("at most SERIES_CAP series are stored per round, the first of the map", () => {
		const { state, store, db } = setup();
		const many = new Map<string, number>();
		for (let i = 0; i < SERIES_CAP + 50; i++) many.set(`s.${i}`, i);
		store.record(many, state.now);
		state.now += MIN;
		store.record(many, state.now);
		expect(store.count()).toBe(SERIES_CAP);
		expect(
			sql(
				db,
				"select count(*) n from activity_metric where series = 's.299'",
			)[0]?.n,
		).toBe(1);
		expect(
			sql(
				db,
				"select count(*) n from activity_metric where series = 's.300'",
			)[0]?.n,
		).toBe(0);
	});

	test("rows older than their tier leave with the next write", () => {
		const { state, store, db } = setup();
		db.$client.exec(
			`insert into activity_metric (series, tier, at, value) values
				('old', 'm1', ${T0 + 5 * MIN - TIERS.m1.keepMs - 1}, 1),
				('fresh', 'm1', ${T0 + 5 * MIN - TIERS.m1.keepMs + 1}, 1),
				('old', 'm5', ${T0 + 5 * MIN - TIERS.m5.keepMs - 1}, 1),
				('old', 'm30', ${T0 + 5 * MIN - TIERS.m30.keepMs - 1}, 1)`,
		);
		state.now = T0 + 5 * MIN;
		store.record(values({ x: 1 }), state.now - MIN);
		store.record(values({ x: 1 }), state.now);
		const left = sql(
			db,
			"select series, tier from activity_metric where series != 'x' order by series, tier",
		);
		expect(left).toEqual([{ series: "fresh", tier: "m1" }]);
	});
});

describe("the three tiers over a day", () => {
	test("100 series over a simulated day keep the 24 h range whole and serve 7 d and 30 d", () => {
		const { db, state } = setup();
		const store = new MetricStore({ db, clock: () => state.now });
		const round = new Map<string, number>();
		for (let i = 0; i < 100; i++)
			round.set(`cpu.thread.${i}.usage`, 5 + (i % 7));
		for (let i = 0; i <= 24 * 60; i++) {
			store.record(round, state.now);
			state.now += MIN;
		}
		const names = [
			"cpu.thread.0.usage",
			"cpu.thread.50.usage",
			"cpu.thread.99.usage",
		];
		const day = store.series(names, "24h");
		for (const s of day) {
			expect(s.points.length).toBeGreaterThan(1400);
			expect(s.points.at(-1)?.at ?? 0).toBeGreaterThan(
				(s.points[0]?.at ?? 0) + 23.9 * 60 * MIN,
			);
		}
		for (const range of ["15m", "1h", "6h"] as const)
			for (const s of store.series(names, range))
				expect(s.points.length).toBeGreaterThan(10);
		for (const s of store.series(names, "7d"))
			expect(s.points.length).toBeGreaterThan(200);
		for (const s of store.series(names, "30d"))
			expect(s.points.length).toBeGreaterThan(40);
		expect(store.count()).toBeLessThanOrEqual(ROW_CAP);
	});

	test("the steady state of every series the round may store fits the row cap", () => {
		const perSeries = Object.values(TIERS).reduce(
			(sum, t) => sum + t.keepMs / t.stepMs,
			0,
		);
		expect(ROW_CAP).toBeGreaterThanOrEqual(SERIES_CAP * perSeries);
	});
});

describe("the row cap", () => {
	test("over the cap every tier gives up its oldest rows in proportion, so no tier goes empty", () => {
		const { db, state } = setup();
		const capped = new MetricStore({
			db,
			clock: () => state.now,
			rowCap: 1000,
		});
		db.$client.exec(
			"create temp table seq(n integer); insert into seq with recursive c(n) as (select 1 union all select n + 1 from c where n < 2000) select n from c;",
		);
		const fill = (tier: string, count: number, step: number) =>
			db.$client.exec(
				`insert into activity_metric (series, tier, at, value) select 'k.' || (n % 10), '${tier}', ${T0} - ${step} * (${count} - n), 1 from seq where n <= ${count}`,
			);
		fill("m1", 1200, MIN);
		fill("m5", 600, 5 * MIN);
		fill("m30", 200, 30 * MIN);
		capped.record(values({ x: 1 }), state.now);
		state.now += MIN;
		capped.record(values({ x: 1 }), state.now);
		expect(capped.count()).toBeLessThanOrEqual(1000);
		for (const tier of ["m1", "m5", "m30"])
			expect(
				sql(
					db,
					`select count(*) n from activity_metric where tier = '${tier}'`,
				)[0]?.n as number,
			).toBeGreaterThan(50);
		expect(
			sql(db, "select max(at) m from activity_metric where tier = 'm1'")[0]
				?.m as number,
		).toBeGreaterThanOrEqual(T0);
	});
});

describe("restart and clock", () => {
	test("a clock that steps back writes nothing and deletes nothing until it passes the newest row", () => {
		const { state, store, db } = setup();
		for (let i = 0; i < 4; i++) {
			store.record(values({ x: 1 }), state.now);
			state.now += MIN;
		}
		expect(store.count()).toBe(3);
		const before = sql(db, "select at from activity_metric order by at");
		state.now = T0 + MIN;
		for (let i = 0; i < 5; i++) {
			store.record(values({ x: 1 }), state.now);
			state.now += MIN / 2;
		}
		expect(sql(db, "select at from activity_metric order by at")).toEqual(
			before,
		);
		state.now = T0 + 6 * MIN;
		store.record(values({ x: 1 }), state.now);
		state.now += MIN;
		store.record(values({ x: 1 }), state.now);
		expect(store.count()).toBeGreaterThan(3);
	});

	test("a new store continues from the newest row: no point is written at once, the history is still there", () => {
		const { state, store, db } = setup();
		for (let i = 0; i < 4; i++) {
			store.record(values({ x: 1 }), state.now);
			state.now += MIN;
		}
		expect(store.count()).toBe(3);
		const again = new MetricStore({ db, clock: () => state.now });
		// the newest row is at T0 + 3 min; 10 s later the step has not passed, so nothing is written at once
		state.now = T0 + 3 * MIN + 10_000;
		again.record(values({ x: 1 }), state.now);
		expect(again.count()).toBe(3);
		expect(again.series(["x"], "1h")[0]?.points).toHaveLength(3);
		state.now += MIN;
		again.record(values({ x: 1 }), state.now);
		expect(again.count()).toBe(4);
	});

	test("a store that starts with the clock behind its newest row keeps the history", () => {
		const { state, store, db } = setup();
		for (let i = 0; i < 4; i++) {
			store.record(values({ x: 1 }), state.now);
			state.now += MIN;
		}
		const again = new MetricStore({ db, clock: () => state.now });
		state.now = T0 - 20 * MIN;
		again.record(values({ x: 1 }), state.now);
		state.now += MIN;
		again.record(values({ x: 1 }), state.now);
		expect(again.count()).toBe(3);
	});
});

describe("reading", () => {
	function filled() {
		const ctx = setup();
		for (let i = 0; i < 70; i++) {
			ctx.store.record(values({ a: i, b: 1 }), ctx.state.now);
			ctx.state.now += MIN;
		}
		return ctx;
	}

	test("series() answers at the tier of the range, oldest first, within the span, in the order asked", () => {
		const { store, state } = filled();
		const out = store.series(["b", "a"], "15m");
		expect(out.map((s) => s.name)).toEqual(["b", "a"]);
		for (const s of out) {
			const ats = s.points.map((p) => p.at);
			expect([...ats].sort((x, y) => x - y)).toEqual(ats);
			expect(Math.min(...ats)).toBeGreaterThanOrEqual(state.now - 15 * MIN);
			expect(s.points.length).toBeLessThanOrEqual(16);
		}
		// 7 d is served by the 5 minute tier: far fewer points over the same hour
		expect(store.series(["a"], "7d")[0]?.points.length).toBeLessThan(20);
		expect(store.series(["a"], "1h")[0]?.points.length).toBeGreaterThan(40);
	});

	test("a name that is not stored comes back with no points, a repeated name once", () => {
		const { store } = filled();
		expect(
			store
				.series(["nothing", "a", "a"], "1h")
				.map((s) => [s.name, s.points.length > 0]),
		).toEqual([
			["nothing", false],
			["a", true],
		]);
		expect(store.series([], "1h")).toEqual([]);
	});

	// Every loss of a box's link writes one row more per series and tier, so a series can have more rows in a range than
	// the range has steps.
	test("every series of a flapping box keeps the whole range, one point a step at most", () => {
		const { db } = setup();
		const box = "box-0000000a";
		const insert = db.$client.prepare(
			"insert into activity_box_metric (box, series, tier, at, value) values (?, ?, 'm5', ?, ?)",
		);
		const days = 5 * 24 * 60 * MIN;
		db.$client.transaction(() => {
			// a row every two minutes, by turns 10 and 20
			for (const name of ["aa", "zz"])
				for (let i = 0; i * 2 * MIN <= days; i += 1)
					insert.run(box, name, T0 - i * 2 * MIN, i % 2 ? 20 : 10);
		})();
		const store = new MetricStore({ db, clock: () => T0, box });
		const out = store.series(["aa", "zz"], "7d");
		expect(HardwareSeries.safeParse(out).success).toBe(true);
		for (const { points } of out) {
			expect(points.at(-1)?.at).toBe(T0);
			expect(points[0]?.at).toBeLessThan(T0 - days + 5 * MIN);
			// no hole that the chart would draw, and no more points than there are steps
			expect(points.length).toBeLessThanOrEqual(days / (5 * MIN) + 1);
			for (let i = 1; i < points.length; i += 1) {
				const apart = (points[i]?.at ?? 0) - (points[i - 1]?.at ?? 0);
				expect(apart).toBeGreaterThan(0);
				expect(apart).toBeLessThanOrEqual(10 * MIN);
			}
			// rows of one step are one point, of their mean
			expect(points[10]?.value).toBeGreaterThan(10);
			expect(points[10]?.value).toBeLessThan(20);
		}
	});

	test("the answer fits the shared schema", () => {
		const { store } = filled();
		expect(
			HardwareSeries.safeParse(store.series(["a", "b"], "6h")).success,
		).toBe(true);
	});

	test("a name with SQL in it is only ever a value", () => {
		const { store, db } = filled();
		const evil = "a' or '1'='1";
		expect(store.series([evil], "1h")).toEqual([{ name: evil, points: [] }]);
		expect(
			store.series(["x'); drop table activity_metric; --"], "1h")[0]?.points,
		).toEqual([]);
		expect(store.count()).toBeGreaterThan(0);
		expect(
			sql(
				db,
				"select count(*) n from sqlite_master where name = 'activity_metric'",
			)[0]?.n,
		).toBe(1);
	});
});

describe("a busy database", () => {
	test("a write that finds the database locked is skipped and counted, not waited for, and the timeout is put back", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-metric-"));
		try {
			const path = join(dir, "neo.db");
			const db = openDb(path);
			runMigrations(db);
			const other = new Database(path);
			const state = { now: T0 };
			const store = new MetricStore({ db, clock: () => state.now });
			store.record(values({ x: 1 }), state.now);
			state.now += MIN;
			other.exec("begin immediate");
			const started = Date.now();
			store.record(values({ x: 1 }), state.now);
			expect(Date.now() - started).toBeLessThan(1000);
			expect(store.skippedWrites).toBe(1);
			expect(db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
			other.exec("rollback");
			other.close();
			state.now += MIN;
			store.record(values({ x: 1 }), state.now);
			expect(store.count()).toBe(1);
			db.$client.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failure that is not busy goes to onError and the sampler goes on", () => {
		const { state, store, db, errors } = setup();
		db.$client.exec(
			"create trigger nope before insert on activity_metric begin select raise(abort, 'no'); end;",
		);
		store.record(values({ x: 1 }), state.now);
		state.now += MIN;
		expect(() => store.record(values({ x: 1 }), state.now)).not.toThrow();
		expect(errors).toHaveLength(1);
		expect(store.count()).toBe(0);
	});

	test("a missing table at start goes to onError, not out of the constructor", () => {
		const db = openDb(":memory:");
		const errors: unknown[] = [];
		expect(
			() => new MetricStore({ db, onError: (e) => errors.push(e) }),
		).not.toThrow();
		expect(errors).toHaveLength(1);
	});
});
