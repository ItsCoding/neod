import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	BUCKET_MS,
	OUTAGE_RETENTION_MS,
	OutageStore,
	RESULT_RETENTION_MS,
	ResultStore,
} from "./results.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// a multiple of a day, so bucket and merge boundaries are easy to read
const T0 = 20_000 * DAY;

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

const rows = () =>
	db.$client
		.prepare(
			"select target_id, bucket_ts, ok, fail, lat_max, hist from connectivity_result order by target_id, bucket_ts",
		)
		.all() as {
		target_id: string;
		bucket_ts: number;
		ok: number;
		fail: number;
		lat_max: number | null;
		hist: string;
	}[];

describe("ResultStore buckets", () => {
	test("probes of one five minute window are one row, written on flush, with a histogram and the maximum", () => {
		const store = new ResultStore(db);
		store.record("a", T0 + 1000, true, 10);
		store.record("a", T0 + 31_000, true, 40);
		store.record("a", T0 + 61_000, false, null);
		expect(rows()).toEqual([]);
		store.flush();
		const [row] = rows();
		expect(row).toMatchObject({
			target_id: "a",
			bucket_ts: T0,
			ok: 2,
			fail: 1,
			lat_max: 40,
		});
		const hist = JSON.parse(row?.hist ?? "[]") as number[];
		expect(hist.reduce((s, n) => s + n, 0)).toBe(2);
	});

	test("the next window starts a new row; the finished one waits for the flush like the open one", () => {
		const store = new ResultStore(db);
		store.record("a", T0, true, 5);
		store.record("a", T0 + BUCKET_MS + 1, true, 5);
		expect(rows()).toEqual([]);
		store.flush();
		expect(rows().map((r) => r.bucket_ts)).toEqual([T0, T0 + BUCKET_MS]);
	});

	test("reads never write: stats, ratio and history see the buckets that are only in memory", () => {
		const store = new ResultStore(db);
		store.record("a", T0, true, 5);
		store.record("a", T0 + 1000, false, null);
		store.record("a", T0 + BUCKET_MS + 1, true, 20);
		const now = T0 + BUCKET_MS + 2000;
		expect(store.stats("a", DAY, now)).toMatchObject({ ok: 2, fail: 1 });
		expect(store.ratio("a", DAY, now)).toBeCloseTo(2 / 3);
		expect(store.history("a", "24h", now)).toHaveLength(2);
		expect(rows()).toEqual([]);
	});

	test("memory and stored rows are not counted twice once part of it is written", () => {
		const store = new ResultStore(db);
		store.record("a", T0, true, 5);
		store.record("a", T0 + BUCKET_MS + 1, true, 5);
		store.flush();
		store.record("a", T0 + BUCKET_MS + 2000, false, null);
		const now = T0 + BUCKET_MS + 3000;
		expect(store.stats("a", DAY, now)).toMatchObject({ ok: 2, fail: 1 });
		expect(store.ratio("a", DAY, now)).toBeCloseTo(2 / 3);
	});

	test("a busy database skips the flush without waiting, keeps everything in memory and writes it on the next one", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-connectivity-"));
		try {
			const path = join(dir, "neo.db");
			const file = openDb(path);
			runMigrations(file);
			const other = new Database(path);
			const store = new ResultStore(file);
			store.record("a", T0, true, 5);
			store.record("a", T0 + BUCKET_MS + 1, true, 7);
			other.exec("begin immediate");
			const started = Date.now();
			expect(store.flush()).toBe(false);
			expect(Date.now() - started).toBeLessThan(1000);
			expect(store.skipped).toBe(1);
			expect(file.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
			// what is in memory still answers reads
			expect(store.stats("a", DAY, T0 + BUCKET_MS + 5000)).toMatchObject({
				ok: 2,
			});
			other.exec("rollback");
			expect(store.flush()).toBe(true);
			expect(
				file.$client
					.prepare("select bucket_ts from connectivity_result order by 1")
					.pluck()
					.all(),
			).toEqual([T0, T0 + BUCKET_MS]);
			other.close();
			file.$client.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("after a restart the open window continues from what was written", () => {
		const first = new ResultStore(db);
		first.record("a", T0 + 1000, true, 10);
		first.record("a", T0 + 2000, false, null);
		first.flush();
		const second = new ResultStore(db);
		second.record("a", T0 + 3000, true, 20);
		second.flush();
		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toMatchObject({ ok: 2, fail: 1, lat_max: 20 });
	});

	test("targets have rows of their own, and forget removes a target's rows and live points", () => {
		const store = new ResultStore(db);
		store.record("a", T0, true, 5);
		store.record("b", T0, true, 6);
		store.flush();
		expect(rows().map((r) => r.target_id)).toEqual(["a", "b"]);
		store.forget("a");
		expect(rows().map((r) => r.target_id)).toEqual(["b"]);
		expect(store.rawPoints("a")).toEqual([]);
	});

	test("a latency that arrives with a failed probe is not counted; a reply without a latency counts as a reply", () => {
		const store = new ResultStore(db);
		store.record("a", T0, false, 999);
		store.record("a", T0 + 1, true, null);
		store.flush();
		expect(rows()[0]).toMatchObject({ ok: 1, fail: 1, lat_max: null });
	});
});

describe("ResultStore reads", () => {
	test("stats give the success ratio and percentiles over the window, and ignore older buckets", () => {
		const store = new ResultStore(db);
		store.record("a", T0 - 2 * DAY, false, null);
		for (let i = 0; i < 9; i += 1) store.record("a", T0 + i * 1000, true, 4);
		store.record("a", T0 + 10_000, false, null);
		const stats = store.stats("a", DAY, T0 + 20_000);
		expect(stats).toMatchObject({ ok: 9, fail: 1, p50Ms: 5, p95Ms: 5 });
		expect(stats.okRatio).toBeCloseTo(0.9);
		expect(store.stats("a", DAY, T0 - 10 * DAY)).toMatchObject({
			okRatio: null,
			p50Ms: null,
		});
	});

	test("history of 24 h is one point per bucket in time order, with ratio, percentiles and maximum", () => {
		const store = new ResultStore(db);
		store.record("a", T0, true, 10);
		store.record("a", T0 + BUCKET_MS, true, 100);
		store.record("a", T0 + BUCKET_MS, false, null);
		const points = store.history("a", "24h", T0 + 2 * BUCKET_MS);
		expect(points).toEqual([
			{ t: T0, okRatio: 1, p50Ms: 10, p95Ms: 10, maxMs: 10 },
			{ t: T0 + BUCKET_MS, okRatio: 0.5, p50Ms: 100, p95Ms: 100, maxMs: 100 },
		]);
	});

	test("history of 7 days merges six buckets (half an hour) into one point and merges percentiles from the histograms", () => {
		const store = new ResultStore(db);
		for (let i = 0; i < 6; i += 1)
			store.record("a", T0 + i * BUCKET_MS, true, i < 5 ? 4 : 90);
		store.record("a", T0 + 6 * BUCKET_MS, true, 4);
		const points = store.history("a", "7d", T0 + HOUR);
		expect(points).toHaveLength(2);
		expect(points[0]).toMatchObject({
			t: T0,
			okRatio: 1,
			p50Ms: 5,
			p95Ms: 100,
			maxMs: 90,
		});
		expect(points[1]?.t).toBe(T0 + 6 * BUCKET_MS);
	});

	test("history of 30 days merges a day's worth in 24 buckets of 5 minutes (two hours)", () => {
		const store = new ResultStore(db);
		store.record("a", T0, true, 10);
		store.record("a", T0 + 23 * BUCKET_MS, true, 10);
		store.record("a", T0 + 24 * BUCKET_MS, true, 10);
		expect(store.history("a", "30d", T0 + 3 * HOUR).map((p) => p.t)).toEqual([
			T0,
			T0 + 24 * BUCKET_MS,
		]);
	});

	test("history of one hour is the live points, and only those of the last hour", () => {
		const store = new ResultStore(db);
		store.record("a", T0, true, 10);
		store.record("a", T0 + 2 * HOUR, false, null);
		store.record("a", T0 + 2 * HOUR + 30_000, true, 20);
		const points = store.history("a", "1h", T0 + 2 * HOUR + 40_000);
		expect(points.map((p) => [p.okRatio, p.p50Ms])).toEqual([
			[0, null],
			[1, 20],
		]);
	});

	test("the live points are bounded in number and age", () => {
		const store = new ResultStore(db);
		for (let i = 0; i < 1000; i += 1) store.record("a", T0 + i * 1000, true, 1);
		expect(store.rawPoints("a").length).toBeLessThanOrEqual(720);
		expect(store.rawPoints("a").at(-1)?.t).toBe(T0 + 999_000);
	});
});

describe("ResultStore prune", () => {
	test("removes buckets older than 30 days and keeps the rest", () => {
		const store = new ResultStore(db);
		const now = T0 + 40 * DAY;
		store.record("a", now - RESULT_RETENTION_MS - 2 * BUCKET_MS, true, 1);
		store.record("a", now - 29 * DAY, true, 1);
		store.record("a", now, true, 1);
		store.flush();
		expect(store.prune(now)).toBe(1);
		expect(rows()).toHaveLength(2);
	});

	test("a hard cap removes the oldest rows beyond it, of every target", () => {
		const store = new ResultStore(db, 10);
		for (let i = 0; i < 8; i += 1) {
			store.record("a", T0 + i * BUCKET_MS, true, 1);
			store.record("b", T0 + i * BUCKET_MS, true, 1);
		}
		store.flush();
		expect(store.rowCount()).toBe(16);
		store.prune(T0 + 8 * BUCKET_MS);
		expect(store.rowCount()).toBeLessThanOrEqual(10);
		expect(Math.min(...rows().map((r) => r.bucket_ts))).toBeGreaterThanOrEqual(
			T0 + 3 * BUCKET_MS,
		);
		expect(rows().at(-1)?.bucket_ts).toBe(T0 + 7 * BUCKET_MS);
	});
});

describe("OutageStore", () => {
	const outage = (id: string, scope: string, startedAt: number) => ({
		id,
		scope,
		startedAt,
		targets: [
			{
				id: scope === "internet" ? "t1" : scope,
				name: scope === "internet" ? "Cloudflare" : "Router",
			},
		],
	});

	test("lists newest first with duration, names and an open one running to now", () => {
		const store = new OutageStore(db);
		store.open(outage("o1", "internet", 1000));
		store.close("o1", 5000);
		store.open(outage("o2", "gw", 9000));
		const list = store.list(12_000);
		expect(list.map((o) => o.id)).toEqual(["o2", "o1"]);
		expect(list[0]).toMatchObject({
			scopeName: "Router",
			endedAt: null,
			durationMs: 3000,
		});
		expect(list[1]).toMatchObject({
			scopeName: "Internet",
			endedAt: 5000,
			durationMs: 4000,
			note: null,
		});
		expect(store.list(12_000, 100, "gw").map((o) => o.id)).toEqual(["o2"]);
		expect(store.list(12_000, 1)).toHaveLength(1);
	});

	test("targets grow, a close can carry a note, open rows are found for a restart", () => {
		const store = new OutageStore(db);
		store.open(outage("o1", "internet", 1000));
		store.setTargets("o1", [
			{ id: "a", name: "A" },
			{ id: "b", name: "B" },
		]);
		expect(store.openRows()[0]?.targets).toHaveLength(2);
		store.close("o1", 2000, "The monitor was stopped");
		expect(store.openRows()).toEqual([]);
		expect(store.list(3000)[0]?.note).toBe("The monitor was stopped");
	});

	test("uptime is one minus the outage time in the window, clipped to it", () => {
		const store = new OutageStore(db);
		const now = T0 + 10 * DAY;
		// two hours down inside the last 24 h, one outage that began 3 days ago and ended 23 h ago (an hour inside the window)
		store.open(outage("a", "internet", now - 6 * HOUR));
		store.close("a", now - 4 * HOUR);
		store.open(outage("b", "internet", now - 3 * DAY));
		store.close("b", now - 23 * HOUR);
		const day = store.uptime("internet", DAY, now, now - 20 * DAY);
		expect(day).toBeCloseTo(1 - 3 / 24, 6);
		// the same outages over 7 days
		expect(store.uptime("internet", 7 * DAY, now, now - 20 * DAY)).toBeCloseTo(
			1 - (2 * HOUR + 3 * DAY - 23 * HOUR + 0) / (7 * DAY),
			3,
		);
	});

	test("an open outage counts until now; a scope without outages is 100 %; nothing observed yet is null", () => {
		const store = new OutageStore(db);
		const now = T0 + DAY;
		store.open(outage("a", "gw", now - 6 * HOUR));
		expect(store.uptime("gw", DAY, now, now - 5 * DAY)).toBeCloseTo(0.75, 6);
		expect(store.uptime("internet", DAY, now, now - 5 * DAY)).toBe(1);
		expect(store.uptime("gw", DAY, now, null)).toBeNull();
		expect(store.uptime("gw", DAY, now, now)).toBeNull();
	});

	test("the monitor's own age limits the window: 10 hours observed, 1 hour down is 90 % over 24 h", () => {
		const store = new OutageStore(db);
		const now = T0 + DAY;
		store.open(outage("a", "internet", now - 5 * HOUR));
		store.close("a", now - 4 * HOUR);
		expect(store.uptime("internet", DAY, now, now - 10 * HOUR)).toBeCloseTo(
			0.9,
			6,
		);
	});

	test("prune removes closed outages older than 90 days, keeps an open old one, and caps the rest", () => {
		const store = new OutageStore(db, 5);
		const now = T0 + 200 * DAY;
		store.open(outage("old", "gw", now - OUTAGE_RETENTION_MS - DAY));
		store.close("old", now - OUTAGE_RETENTION_MS - DAY + 1000);
		store.open(outage("still", "gw2", now - OUTAGE_RETENTION_MS - 2 * DAY));
		for (let i = 0; i < 8; i += 1) {
			store.open(outage(`n${i}`, "internet", now - (10 - i) * DAY));
			store.close(`n${i}`, now - (10 - i) * DAY + 1000);
		}
		store.prune(now);
		const ids = store.list(now, 100).map((o) => o.id);
		expect(ids).toContain("still");
		expect(ids).not.toContain("old");
		expect(ids.length).toBeLessThanOrEqual(5);
		expect(ids).toContain("n7");
	});

	test("a busy database does not block: the changes wait in order and are written by retry()", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-connectivity-"));
		try {
			const path = join(dir, "neo.db");
			const file = openDb(path);
			runMigrations(file);
			const other = new Database(path);
			const store = new OutageStore(file);
			other.exec("begin immediate");
			const started = Date.now();
			store.open(outage("a", "internet", T0));
			store.close("a", T0 + 60_000);
			expect(Date.now() - started).toBeLessThan(1000);
			expect(store.list(T0 + DAY)).toEqual([]);
			expect(store.skipped).toBeGreaterThan(0);
			other.exec("rollback");
			store.retry();
			// opened first, then closed: the order of the changes is kept
			expect(store.list(T0 + DAY)).toMatchObject([
				{ id: "a", endedAt: T0 + 60_000 },
			]);
			other.close();
			file.$client.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
