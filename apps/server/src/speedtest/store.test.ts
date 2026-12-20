import type { SpeedtestRun } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SpeedtestStore } from "./store.js";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function fresh() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return { db, store: new SpeedtestStore(db) };
}

const run = (id: string, over: Partial<SpeedtestRun> = {}): SpeedtestRun => ({
	id,
	startedAt: NOW,
	finishedAt: NOW + 40_000,
	trigger: "schedule",
	status: "ok",
	error: null,
	downBps: 140e6,
	upBps: 24e6,
	latencyMs: 20,
	jitterMs: 1,
	latencyDownMs: 40,
	jitterDownMs: 2,
	latencyUpMs: 30,
	jitterUpMs: 2,
	loss: 0,
	lossReason: null,
	ipVersion: 4,
	colo: "FRA",
	coloCity: "Frankfurt",
	coloLat: 50.03,
	coloLon: 8.54,
	city: "Cologne",
	country: "DE",
	asn: "64500",
	publicIp: "192.0.2.10",
	clientLat: 50.94,
	clientLon: 6.96,
	bytesDown: 150e6,
	bytesUp: 50e6,
	scores: { streaming: 5, gaming: 4, rtc: 4 },
	points: {
		bandwidth: [
			{
				dir: "down",
				bytes: 1e5,
				bps: 1e7,
				durationMs: 80,
				serverMs: 5,
				at: 100,
			},
		],
		latency: [{ kind: "idle", ms: 20, at: 10 }],
		bursts: { idle: { sent: 100, received: 100 }, loaded: null },
	},
	...over,
});

describe("insert, get, update", () => {
	test("a run with JSON points and scores round-trips", () => {
		const { store } = fresh();
		const r = run("a");
		store.insert(r);
		expect(store.get("a")).toEqual(r);
		expect(store.get("nope")).toBeNull();
	});

	test("nulls are stored as SQL nulls, not as the text null", () => {
		const { db, store } = fresh();
		store.insert(run("n", { scores: null, points: null, downBps: null }));
		const raw = db.$client
			.prepare(
				"select scores, points, down_bps from speedtest_run where id = 'n'",
			)
			.get();
		expect(raw).toEqual({ scores: null, points: null, down_bps: null });
		expect(store.get("n")?.scores).toBeNull();
	});

	test("update changes only the given fields", () => {
		const { store } = fresh();
		store.insert(
			run("a", { finishedAt: null, status: "partial", downBps: null }),
		);
		store.update("a", { status: "ok", downBps: 5, finishedAt: 99 });
		const got = store.get("a");
		expect(got).toMatchObject({
			status: "ok",
			downBps: 5,
			finishedAt: 99,
			upBps: 24e6,
			colo: "FRA",
		});
		expect(got?.points?.latency).toHaveLength(1);
	});
});

describe("latest and lastStartedAt", () => {
	test("latest skips failed and skipped runs and carries the points", () => {
		const { store } = fresh();
		store.insert(run("old", { startedAt: NOW - 3 * DAY }));
		store.insert(
			run("partial", { startedAt: NOW - 2 * DAY, status: "partial" }),
		);
		store.insert(
			run("failed", { startedAt: NOW - DAY, status: "failed", points: null }),
		);
		store.insert(
			run("skipped", { startedAt: NOW, status: "skipped", points: null }),
		);
		const latest = store.latest();
		expect(latest?.id).toBe("partial");
		expect(latest?.points).not.toBeNull();
		expect(store.lastStartedAt()).toBe(NOW);
	});

	test("empty store", () => {
		const { store } = fresh();
		expect(store.latest()).toBeNull();
		expect(store.lastStartedAt()).toBeNull();
	});
});

describe("history", () => {
	test("24h returns the window in time order, without points, and the percentiles", () => {
		const { store } = fresh();
		store.insert(run("out", { startedAt: NOW - 25 * 3_600_000 }));
		store.insert(
			run("b", {
				startedAt: NOW - 2 * 3_600_000,
				downBps: 200e6,
				upBps: 30e6,
				latencyMs: 30,
			}),
		);
		store.insert(
			run("a", {
				startedAt: NOW - 5 * 3_600_000,
				downBps: 100e6,
				upBps: 10e6,
				latencyMs: 10,
			}),
		);
		store.insert(
			run("f", {
				startedAt: NOW - 3 * 3_600_000,
				status: "failed",
				downBps: null,
				upBps: null,
				latencyMs: null,
			}),
		);
		const h = store.history("24h", NOW);
		expect(h.runs.map((r) => r.id)).toEqual(["a", "f", "b"]);
		expect("points" in (h.runs[0] as object)).toBe(false);
		expect(h.p.down).toEqual({ p10: 110e6, p50: 150e6, p90: 190e6 });
		expect(h.p.up).toEqual({ p10: 12e6, p50: 20e6, p90: 28e6 });
		expect(h.p.latency).toEqual({ p10: 12, p50: 20, p90: 28 });
	});

	test("a run in progress (no finish time) is not listed and not counted", () => {
		const { store } = fresh();
		store.insert(run("done", { startedAt: NOW - 2 * 3_600_000 }));
		store.insert(
			run("going", {
				startedAt: NOW - 1000,
				finishedAt: null,
				status: "failed",
				downBps: 1e9,
				upBps: null,
				latencyMs: null,
			}),
		);
		const h = store.history("24h", NOW);
		expect(h.runs.map((r) => r.id)).toEqual(["done"]);
		expect(h.p.down).toEqual({ p10: 140e6, p50: 140e6, p90: 140e6 });
	});

	test("the other ranges reach back 7 days, 30 days and a year", () => {
		const { store } = fresh();
		store.insert(run("d6", { startedAt: NOW - 6 * DAY }));
		store.insert(run("d20", { startedAt: NOW - 20 * DAY }));
		store.insert(run("d200", { startedAt: NOW - 200 * DAY }));
		store.insert(run("d400", { startedAt: NOW - 400 * DAY }));
		expect(store.history("7d", NOW).runs.map((r) => r.id)).toEqual(["d6"]);
		expect(store.history("30d", NOW).runs.map((r) => r.id)).toEqual([
			"d20",
			"d6",
		]);
		expect(store.history("1y", NOW).runs.map((r) => r.id)).toEqual([
			"d200",
			"d20",
			"d6",
		]);
	});

	test("percentiles are null when no run measured the value", () => {
		const { store } = fresh();
		store.insert(
			run("f", {
				startedAt: NOW - 1000,
				status: "failed",
				downBps: null,
				upBps: null,
				latencyMs: null,
			}),
		);
		const h = store.history("24h", NOW);
		expect(h.p).toEqual({ down: null, up: null, latency: null });
		expect(store.history("7d", NOW + 30 * DAY).runs).toEqual([]);
	});
});

describe("prune", () => {
	test("removes a run older than a year, nulls points after 90 days, keeps the summary", () => {
		const { store } = fresh();
		store.insert(run("old", { startedAt: NOW - 400 * DAY }));
		store.insert(run("mid", { startedAt: NOW - 100 * DAY }));
		store.insert(run("new", { startedAt: NOW - DAY }));
		store.prune(NOW);
		expect(store.get("old")).toBeNull();
		const mid = store.get("mid");
		expect(mid?.points).toBeNull();
		expect(mid?.downBps).toBe(140e6);
		expect(mid?.scores).not.toBeNull();
		expect(store.get("new")?.points).not.toBeNull();
	});

	test("the cap keeps the newest rows", () => {
		const { store } = fresh();
		for (let i = 0; i < 6; i += 1)
			store.insert(run(`r${i}`, { startedAt: NOW - (6 - i) * 1000 }));
		store.prune(NOW, { cap: 3 });
		expect(store.history("24h", NOW).runs.map((r) => r.id)).toEqual([
			"r3",
			"r4",
			"r5",
		]);
	});

	test("the default cap is 5000", () => {
		const { db, store } = fresh();
		const insert = db.$client.prepare(
			"insert into speedtest_run (id, started_at, trigger, status) values (?, ?, 'schedule', 'skipped')",
		);
		db.$client.transaction(() => {
			for (let i = 0; i < 5003; i += 1) insert.run(`x${i}`, NOW - 100_000 + i);
		})();
		store.prune(NOW);
		expect(
			db.$client.prepare("select count(*) from speedtest_run").pluck().get(),
		).toBe(5000);
		expect(store.get("x0")).toBeNull();
		expect(store.get("x5002")).not.toBeNull();
	});
});

describe("settings", () => {
	test("the default is written once", () => {
		const { db, store } = fresh();
		expect(store.settings()).toEqual({ intervalMinutes: 360 });
		const row = () =>
			db.$client
				.prepare(
					"select value, updated_at from setting where key = 'speedtest.settings'",
				)
				.get() as { value: string; updated_at: number } | undefined;
		expect(JSON.parse(row()?.value ?? "null")).toEqual({
			intervalMinutes: 360,
		});
		const first = row();
		expect(store.settings()).toEqual({ intervalMinutes: 360 });
		expect(row()).toEqual(first);
	});

	test("set and read back, including off", () => {
		const { store } = fresh();
		expect(store.setSettings({ intervalMinutes: 60 })).toEqual({
			intervalMinutes: 60,
		});
		expect(store.settings()).toEqual({ intervalMinutes: 60 });
		expect(store.setSettings({ intervalMinutes: null })).toEqual({
			intervalMinutes: null,
		});
		expect(store.settings()).toEqual({ intervalMinutes: null });
	});

	test("a value out of range is refused", () => {
		const { store } = fresh();
		expect(() => store.setSettings({ intervalMinutes: 14 })).toThrow();
	});

	test("a damaged stored value reads as the default", () => {
		const { db, store } = fresh();
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values ('speedtest.settings', '{\"intervalMinutes\":3}', 1)",
			)
			.run();
		expect(store.settings()).toEqual({ intervalMinutes: 360 });
	});
});

describe("closeInterrupted", () => {
	test("a row without finished_at becomes failed; finished rows stay", () => {
		const { store } = fresh();
		store.insert(
			run("going", { finishedAt: null, status: "partial", error: null }),
		);
		store.insert(run("done"));
		store.closeInterrupted(NOW + 5);
		expect(store.get("going")).toMatchObject({
			status: "failed",
			error: "neod was stopped during the test",
			finishedAt: NOW + 5,
		});
		expect(store.get("done")).toMatchObject({ status: "ok", error: null });
	});
});
