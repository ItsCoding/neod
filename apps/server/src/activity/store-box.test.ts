import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityRow, BoxId } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { MetricStore } from "./metric-store.js";
import { ActivityStore, forgetBoxSlice, pruneBoxActivity } from "./store.js";

// The same stores over the tables of a second box: nothing of one computer is ever read or removed for another.

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = 1_800_000_000_000;
const A = "box-0000000a" as BoxId;
const B = "box-0000000b" as BoxId;

const row = (cpuPct: number): ActivityRow => ({
	kind: "host",
	key: "host",
	name: "Host",
	stack: null,
	service: null,
	cpuPct,
	memBytes: cpuPct * 1000,
	ioReadBps: 0,
	ioWriteBps: 0,
	netRxBps: 0,
	netTxBps: 0,
	usedBytes: 10,
	totalBytes: 100,
	pids: null,
	state: null,
});

// A full history is millions of rows, and every statement of a save and of "when was it last saved" runs on the panel's one
// thread: each must go by an index straight to the few rows it is about. What the stores really ask the database is taken
// down and its plan read.
describe.each([
	["a second box", A, "box=? AND "],
	["this server", undefined, ""],
] as const)("what a history of %s costs", (_name, box, own) => {
	/** The plans of the statements `run` prepared that begin with `verb`, one line each. */
	function plans(
		db: ReturnType<typeof openDb>,
		verb: "delete" | "select",
		run: () => void,
	): string[] {
		const spy = vi.spyOn(db.$client, "prepare");
		run();
		const asked = spy.mock.calls.map(([sql]) => String(sql));
		spy.mockRestore();
		return asked
			.filter((sql) => sql.startsWith(verb))
			.flatMap((sql) =>
				(
					db.$client
						.prepare(`explain query plan ${sql}`)
						.all(...Array(sql.split("?").length - 1).fill(1)) as {
						detail: string;
					}[]
				).map((p) => p.detail),
			);
	}

	/** Saves a round of every tier, so that each tier's old rows are looked for. */
	const save = (state: { now: number }, record: (at: number) => void): void => {
		record(state.now);
		state.now += 30 * MIN;
		record(state.now);
	};

	test("a save looks only at the rows that are too old", () => {
		const { db, state, errors, samples, metrics } = setup();
		const s = samples(box);
		const m = metrics(box);
		for (const [column, record] of [
			["ts", (at: number) => s.record([row(1)], at)],
			["at", (at: number) => m.record(new Map([["gpu.busy", 1]]), at)],
		] as const) {
			const found = plans(db, "delete", () => save(state, record));
			// one for each tier
			expect(found.length).toBeGreaterThanOrEqual(3);
			for (const plan of found)
				expect(plan).toContain(`(${own}tier=? AND ${column}<?)`);
		}
		expect(errors).toEqual([]);
	});

	test("when it was last saved is one step a tier, also at the start", () => {
		const { db, samples, metrics } = setup();
		const step = own ? "(box=? AND tier=?)" : "(tier=?)";
		let s: ActivityStore | undefined;
		const found = [
			...plans(db, "select", () => {
				s = samples(box);
				metrics(box);
			}),
			...plans(db, "select", () => s?.newestAt()),
		];
		// three tiers: two stores at their start, and the question
		expect(found).toHaveLength(9);
		for (const plan of found) expect(plan).toContain(step);
	});

	test("and the answers are the newest of all tiers", () => {
		const { db, state, samples } = setup();
		const table = box ? "activity_box_sample" : "activity_sample";
		for (const [tier, at] of [
			["m1", T0 - 3 * MIN],
			["m5", T0 - MIN],
			["m30", T0 - 2 * MIN],
		] as const)
			db.$client.exec(
				`insert into ${table} (${box ? "box, " : ""}ts, tier, kind, key) values (${box ? `'${box}', ` : ""}${at}, '${tier}', 'host', 'host')`,
			);
		const store = samples(box);
		expect(store.newestAt()).toBe(T0 - MIN);
		// nothing is written where a tier already has a newer row
		state.now = T0 - 150_000;
		store.record([row(1)], state.now);
		expect(count(db, table)).toBe(3);
	});
});

// The hourly ageing shares the database with everything else.
describe("ageing a box's history while the database is busy", () => {
	test("is left for the next hour, without waiting", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-"));
		const path = join(dir, "neo.db");
		const db = openDb(path);
		const other = openDb(path);
		try {
			runMigrations(db);
			db.$client.exec(
				`insert into activity_box_sample (box, ts, tier, kind, key) values ('${A}', 1, 'm1', 'host', 'host')`,
			);
			other.$client.exec("begin immediate");
			const errors: unknown[] = [];
			const from = performance.now();
			pruneBoxActivity(db, T0, (e) => errors.push(e));
			// the busy timeout is 5 s: nothing waited for it, and it is back afterwards
			expect(performance.now() - from).toBeLessThan(1000);
			expect(db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
			expect(errors).toEqual([]);
			other.$client.exec("commit");
			pruneBoxActivity(db, T0, (e) => errors.push(e));
			expect(
				db.$client
					.prepare("select count(*) from activity_box_sample")
					.pluck()
					.get(),
			).toBe(0);
		} finally {
			other.$client.close();
			db.$client.close();
			rmSync(dir, { recursive: true });
		}
	});
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: T0 };
	const errors: unknown[] = [];
	const options = {
		db,
		clock: () => state.now,
		onError: (e: unknown) => errors.push(e),
	};
	return {
		db,
		state,
		errors,
		options,
		samples: (box?: BoxId) => new ActivityStore({ ...options, box }),
		metrics: (box?: BoxId) => new MetricStore({ ...options, box }),
	};
}

const count = (db: ReturnType<typeof openDb>, table: string, where = "1") =>
	db.$client
		.prepare(`select count(*) from ${table} where ${where}`)
		.pluck()
		.get() as number;

describe("the history of a second box", () => {
	test("rows of this server and of two boxes with the same kind and key never meet", () => {
		const { db, state, errors, samples, metrics } = setup();
		const own = samples();
		const a = samples(A);
		const b = samples(B);
		const ownMetrics = metrics();
		const aMetrics = metrics(A);
		for (let i = 0; i <= 2; i++) {
			own.record([row(10)], state.now);
			a.record([row(20)], state.now);
			b.record([row(30)], state.now);
			ownMetrics.record(new Map([["gpu.busy", 1]]), state.now);
			aMetrics.record(new Map([["gpu.busy", 2]]), state.now);
			state.now += 30_000;
		}
		expect(errors).toEqual([]);
		for (const [store, cpu] of [
			[own, 10],
			[a, 20],
			[b, 30],
		] as const) {
			expect(store.history("host", "host", "1h").map((p) => p.cpuPct)).toEqual([
				cpu,
			]);
			expect(store.series("vm", "1h")).toEqual([]);
			expect(store.count()).toBe(1);
		}
		expect(ownMetrics.series(["gpu.busy"], "1h")[0]?.points).toEqual([
			{ at: T0 + MIN, value: 1 },
		]);
		expect(aMetrics.series(["gpu.busy"], "1h")[0]?.points).toEqual([
			{ at: T0 + MIN, value: 2 },
		]);
		expect(metrics(B).series(["gpu.busy"], "1h")[0]?.points).toEqual([]);
		expect(count(db, "activity_sample")).toBe(1);
		expect(count(db, "activity_metric")).toBe(1);
		expect(count(db, "activity_box_sample")).toBe(2);
	});

	test("each tier of a box keeps its own time, and another computer's old rows stay", () => {
		const { db, state, samples, metrics } = setup();
		const own = samples();
		const ownMetrics = metrics();
		const other = samples(B);
		const otherMetrics = metrics(B);
		const write = (store: ActivityStore, m: MetricStore) => {
			store.record([row(1)], state.now);
			m.record(new Map([["gpu.busy", 1]]), state.now);
			state.now += MIN;
			store.record([row(1)], state.now);
			m.record(new Map([["gpu.busy", 1]]), state.now);
		};
		write(own, ownMetrics);
		write(other, otherMetrics);
		state.now = T0 + 2 * DAY;
		const a = samples(A);
		const aMetrics = metrics(A);
		write(a, aMetrics);
		state.now += 2 * DAY;
		write(a, aMetrics);
		// the minute tier of A keeps a day; what this server and box B wrote two days earlier is theirs to remove
		for (const [table, time] of [
			["activity_box_sample", "ts"],
			["activity_box_metric", "at"],
		] as const) {
			const minute = `box = '${A}' and tier = 'm1'`;
			expect(count(db, table, minute)).toBe(2);
			expect(count(db, table, `${minute} and ${time} < ${T0 + 3 * DAY}`)).toBe(
				0,
			);
			expect(count(db, table, `box = '${B}' and tier = 'm1'`)).toBe(1);
		}
		expect(count(db, "activity_sample", "tier = 'm1'")).toBe(1);
		expect(count(db, "activity_metric", "tier = 'm1'")).toBe(1);
	});

	test("a store made again goes on where the box's own rows are, not where another's are", () => {
		const { state, samples } = setup();
		const own = samples();
		own.record([row(1)], state.now);
		state.now += MIN;
		own.record([row(1)], state.now);
		// the box's clock of rows is behind this server's: it still writes its first point after one step
		state.now = T0 - 10 * MIN;
		const a = samples(A);
		a.record([row(2)], state.now);
		state.now += MIN;
		a.record([row(2)], state.now);
		expect(a.count()).toBe(1);
	});

	test("the row cap counts and removes the rows of that box only", () => {
		const { db, state, options } = setup();
		const own = new ActivityStore(options);
		const a = new ActivityStore({ ...options, box: A, rowCap: 2 });
		for (let i = 0; i < 40; i++) {
			own.record([row(1)], state.now);
			a.record([row(1)], state.now);
			state.now += MIN;
		}
		expect(count(db, "activity_box_sample", "tier = 'm1'")).toBeLessThan(15);
		expect(count(db, "activity_sample", "tier = 'm1'")).toBe(39);
	});

	test("forgetting a box removes its rows of all four tables and no others", () => {
		const { db, state, samples, metrics } = setup();
		for (const store of [samples(), samples(A), samples(B)]) {
			store.record([row(1)], state.now);
			store.record([row(1)], state.now + MIN);
		}
		for (const store of [metrics(A), metrics(B)]) {
			store.record(new Map([["gpu.busy", 1]]), state.now);
			store.record(new Map([["gpu.busy", 1]]), state.now + MIN);
		}
		for (const box of [A, B])
			db.$client.exec(`
				insert into process_box_recorded (box, minute, seconds) values ('${box}', 60000, 60);
				insert into process_box_minute (box, minute, app_kind, app, program, read_bytes, write_bytes)
					values ('${box}', 60000, 'host', 'host', 'p', 1, 2);
			`);
		expect(forgetBoxSlice(db, A, 100_000)).toBeLessThan(100_000);
		for (const table of [
			"activity_box_sample",
			"activity_box_metric",
			"process_box_recorded",
			"process_box_minute",
		]) {
			expect(count(db, table, `box = '${A}'`)).toBe(0);
			expect(count(db, table, `box = '${B}'`)).toBe(1);
		}
		expect(count(db, "activity_sample")).toBe(1);
	});

	test("an interrupted store writes what it added up at the time of the last round, once", () => {
		const { db, state, samples, metrics } = setup();
		const store = samples(A);
		const series = metrics(A);
		store.record([row(10)], state.now);
		store.record([row(30)], state.now + 20_000);
		series.record(new Map([["gpu.busy", 4]]), state.now);
		series.record(new Map([["gpu.busy", 6]]), state.now + 20_000);
		store.interrupt();
		store.interrupt();
		series.interrupt();
		// all three tiers had added up the same two rounds
		expect(
			db.$client
				.prepare(
					"select ts, tier, cpu_pct as cpu from activity_box_sample order by tier",
				)
				.all(),
		).toEqual([
			{ ts: T0 + 20_000, tier: "m1", cpu: 20 },
			{ ts: T0 + 20_000, tier: "m30", cpu: 20 },
			{ ts: T0 + 20_000, tier: "m5", cpu: 20 },
		]);
		expect(series.series(["gpu.busy"], "1h")[0]?.points).toEqual([
			{ at: T0 + 20_000, value: 5 },
		]);
		// nothing of it is in the next point
		store.record([row(90)], state.now + HOUR);
		expect(
			db.$client
				.prepare(
					"select cpu_pct from activity_box_sample where ts = ? and tier = 'm1'",
				)
				.pluck()
				.get(T0 + HOUR),
		).toBe(90);
	});

	test("a box that sends new names every round cannot make the sums grow without end", () => {
		const { db, state, samples, metrics } = setup();
		const store = samples(A);
		const series = metrics(A);
		for (let round = 0; round < 5; round++) {
			const names = Array.from({ length: 300 }, (_, i) => `r${round}-${i}`);
			store.record(
				names.map((key) => ({ ...row(1), kind: "unit", key, name: key })),
				state.now + round,
			);
			series.record(new Map(names.map((n) => [n, 1])), state.now + round);
		}
		store.interrupt();
		series.interrupt();
		expect(count(db, "activity_box_sample", "tier = 'm1'")).toBe(600);
		expect(count(db, "activity_box_metric", "tier = 'm1'")).toBe(600);
	});
});
