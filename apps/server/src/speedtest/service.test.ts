import { NeoError, type SpeedtestRun } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import type { EngineDeps, EngineResult } from "./engine.js";
import {
	ERR_OFFLINE,
	ERR_UNEXPECTED,
	MANUAL_MIN_GAP_MS,
	SpeedtestService,
	TICK_MS,
} from "./service.js";
import { SpeedtestStore } from "./store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_800_000_000_000;

let db: Db;
let now: number;
let errors: { what: string; e: unknown }[];
let internet: "up" | "down" | "unknown" | undefined;
let gate: boolean;
let ids: number;
let engineCalls: number;
let pending: {
	resolve: (r: EngineResult) => void;
	reject: (e: unknown) => void;
	deps: Pick<EngineDeps, "signal" | "onProgress">;
}[];
let timerCb: (() => void) | undefined;
let cleared: number;
const services: SpeedtestService[] = [];

const okResult = (over: Partial<EngineResult> = {}): EngineResult => ({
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
		bandwidth: [],
		latency: [],
		bursts: { idle: null, loaded: null },
	},
	...over,
});

function build(over: { colo?: () => Promise<unknown> } = {}) {
	const store = new SpeedtestStore(db, () => now);
	const svc = new SpeedtestService({
		store,
		clock: () => now,
		engine: (deps) => {
			engineCalls += 1;
			return new Promise<EngineResult>((resolve, reject) => {
				pending.push({ resolve, reject, deps });
			});
		},
		colo: (over.colo ??
			(async () => ({
				iata: "FRA",
				city: "Frankfurt",
				lat: 50.03,
				lon: 8.54,
			}))) as never,
		internet: () => internet,
		gate: () => gate,
		setTimer: ((cb: () => void) => {
			timerCb = cb;
			return { unref() {} } as never;
		}) as never,
		clearTimer: (() => {
			cleared += 1;
		}) as never,
		onError: (what, e) => errors.push({ what, e }),
		newId: () => `run${++ids}`,
	});
	services.push(svc);
	return { svc, store };
}

/** Lets the engine of the run that is going answer, and the service finish writing. */
async function finish(result: EngineResult = okResult()) {
	pending.shift()?.resolve(result);
	await new Promise((r) => setImmediate(r));
}

const insertRun = (store: SpeedtestStore, id: string, startedAt: number) =>
	store.insert({
		...okResult(),
		id,
		startedAt,
		finishedAt: startedAt + 40_000,
		trigger: "schedule",
		coloCity: null,
		coloLat: null,
		coloLon: null,
	} as SpeedtestRun);

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = T0;
	errors = [];
	internet = "up";
	gate = true;
	ids = 0;
	engineCalls = 0;
	pending = [];
	timerCb = undefined;
	cleared = 0;
});
afterEach(() => {
	for (const s of services.splice(0)) s.stop();
	db.$client.close();
});

describe("the schedule", () => {
	test("the first run starts at the first tick once the gate is open, not before", async () => {
		const { svc } = build();
		svc.start();
		gate = false;
		await svc.tick();
		expect(engineCalls).toBe(0);
		now += 5 * MIN;
		await svc.tick();
		expect(engineCalls).toBe(0);
		gate = true;
		const ticking = svc.tick();
		expect(engineCalls).toBe(1);
		await finish();
		await ticking;
		expect(svc.latest()?.trigger).toBe("schedule");
	});

	test("the timer ticks every 30 seconds", () => {
		const { svc } = build();
		svc.start();
		expect(TICK_MS).toBe(30_000);
		expect(timerCb).toBeTypeOf("function");
		svc.stop();
		expect(cleared).toBe(1);
	});

	test("interval 360: no run at last + 359 minutes, a run at last + 360", async () => {
		const { svc, store } = build();
		store.setSettings({ intervalMinutes: 360 });
		insertRun(store, "old", T0);
		svc.start();
		now = T0 + 359 * MIN;
		await svc.tick();
		expect(engineCalls).toBe(0);
		now = T0 + 360 * MIN;
		const ticking = svc.tick();
		expect(engineCalls).toBe(1);
		await finish();
		await ticking;
	});

	test("neod stopped for two days with an hourly interval: one run on the first open tick, none right after", async () => {
		const { svc, store } = build();
		store.setSettings({ intervalMinutes: 60 });
		insertRun(store, "old", T0);
		now = T0 + 48 * HOUR;
		svc.start();
		const ticking = svc.tick();
		await finish();
		await ticking;
		expect(engineCalls).toBe(1);
		await svc.tick();
		expect(engineCalls).toBe(1);
		now += 30 * MIN;
		await svc.tick();
		expect(engineCalls).toBe(1);
		now += 31 * MIN;
		const next = svc.tick();
		expect(engineCalls).toBe(2);
		await finish();
		await next;
	});

	test("off: no scheduled run, runNow still works", async () => {
		const { svc, store } = build();
		store.setSettings({ intervalMinutes: null });
		svc.start();
		now += 10 * 24 * HOUR;
		await svc.tick();
		expect(engineCalls).toBe(0);
		expect(svc.state().nextRunAt).toBeNull();
		const { runId } = svc.runNow();
		expect(engineCalls).toBe(1);
		await finish();
		await vi.waitFor(() => expect(svc.get(runId)?.finishedAt).not.toBeNull());
		expect(svc.get(runId)?.trigger).toBe("manual");
	});

	test("a scheduled run while the internet is down is stored as skipped and starts no engine", async () => {
		const { svc, store } = build();
		svc.start();
		internet = "down";
		await svc.tick();
		expect(engineCalls).toBe(0);
		const row = store.get("run1");
		expect(row).toMatchObject({
			status: "skipped",
			error: ERR_OFFLINE,
			trigger: "schedule",
			startedAt: T0,
			finishedAt: T0,
		});
		// the slot is used: the next one counts from here
		await svc.tick();
		expect(store.lastStartedAt()).toBe(T0);
		expect(engineCalls).toBe(0);
		expect(svc.state().running).toBeNull();
	});

	test.each([["unknown" as const], [undefined]])(
		"internet %s: the run goes ahead",
		async (state) => {
			const { svc } = build();
			svc.start();
			internet = state;
			const ticking = svc.tick();
			expect(engineCalls).toBe(1);
			await finish();
			await ticking;
		},
	);

	test("a manual run goes ahead while the internet is down (the engine reports it)", async () => {
		const { svc } = build();
		internet = "down";
		svc.runNow();
		expect(engineCalls).toBe(1);
		await finish(
			okResult({ status: "failed", error: ERR_OFFLINE, downBps: null }),
		);
	});
});

describe("manual runs", () => {
	test("twice during a run: the same id, one engine call", async () => {
		const { svc } = build();
		const a = svc.runNow();
		const b = svc.runNow();
		expect(b.runId).toBe(a.runId);
		expect(engineCalls).toBe(1);
		await finish();
	});

	test("a start says so; joining a run that goes on says it did not start", async () => {
		const { svc } = build();
		expect(svc.runNow()).toEqual({ runId: "run1", started: true });
		expect(svc.runNow()).toEqual({ runId: "run1", started: false });
		await finish();
	});

	test("a start that fails (the store is not writable) does not use up the minute", async () => {
		const { svc, store } = build();
		const insert = vi.spyOn(store, "insert").mockImplementationOnce(() => {
			throw new Error("database is locked");
		});
		expect(() => svc.runNow()).toThrow("database is locked");
		insert.mockRestore();
		expect(svc.runNow()).toMatchObject({ started: true });
		expect(engineCalls).toBe(1);
		await finish();
	});

	test("30 seconds after a manual start (run finished) is refused, 61 seconds later it starts again", async () => {
		const { svc } = build();
		svc.runNow();
		await finish();
		now += 30_000;
		let refused: unknown;
		try {
			svc.runNow();
		} catch (e) {
			refused = e;
		}
		expect(refused).toBeInstanceOf(NeoError);
		expect((refused as NeoError).message).toBe(
			"Wait a minute before the next test",
		);
		expect(engineCalls).toBe(1);
		now += 31_000;
		expect(MANUAL_MIN_GAP_MS).toBe(60_000);
		const again = svc.runNow();
		expect(again.runId).toBe("run2");
		expect(engineCalls).toBe(2);
		await finish();
	});

	test("a scheduled run does not count against the manual limit", async () => {
		const { svc } = build();
		svc.start();
		const ticking = svc.tick();
		await finish();
		await ticking;
		now += 1000;
		expect(() => svc.runNow()).not.toThrow();
		await finish();
	});
});

describe("a run", () => {
	test("the row exists while it runs, without a finish time, and carries the result with the colo's city and place at the end", async () => {
		const { svc, store } = build();
		const { runId } = svc.runNow();
		expect(store.get(runId)).toMatchObject({
			trigger: "manual",
			finishedAt: null,
			startedAt: T0,
		});
		now += 45_000;
		await finish();
		await vi.waitFor(() =>
			expect(store.get(runId)?.finishedAt).toBe(T0 + 45_000),
		);
		expect(store.get(runId)).toMatchObject({
			status: "ok",
			downBps: 140e6,
			colo: "FRA",
			coloCity: "Frankfurt",
			coloLat: 50.03,
			coloLon: 8.54,
		});
		expect(svc.state().running).toBeNull();
		expect(svc.latest()?.id).toBe(runId);
	});

	test("a failing location lookup leaves the place null and still stores the run", async () => {
		const { svc, store } = build({
			colo: async () => {
				throw new Error("locations down");
			},
		});
		const { runId } = svc.runNow();
		await finish();
		await vi.waitFor(() => expect(store.get(runId)?.finishedAt).not.toBeNull());
		expect(store.get(runId)).toMatchObject({
			status: "ok",
			colo: "FRA",
			coloCity: null,
			coloLat: null,
			coloLon: null,
		});
		expect(errors.map((e) => e.what)).toContain("speedtest locations");
	});

	test("an engine that throws: failed, a fixed line, and onError", async () => {
		const { svc, store } = build();
		const { runId } = svc.runNow();
		pending.shift()?.reject(new Error("secret detail from the far side"));
		await vi.waitFor(() => expect(store.get(runId)?.finishedAt).not.toBeNull());
		expect(store.get(runId)).toMatchObject({
			status: "failed",
			error: ERR_UNEXPECTED,
		});
		expect(errors).toHaveLength(1);
		expect(errors[0]?.what).toBe("speedtest run");
		expect(svc.state().running).toBeNull();
		// a new run can start (after the limit)
		now += 2 * MIN;
		expect(() => svc.runNow()).not.toThrow();
		await finish();
	});

	test("stop() during a run stores it as failed at once, and the engine's late answer changes nothing", async () => {
		const { svc, store } = build();
		const { runId } = svc.runNow();
		const deps = pending[0]?.deps;
		expect(deps?.signal.aborted).toBe(false);
		now += 5000;
		svc.stop();
		expect(deps?.signal.aborted).toBe(true);
		expect(store.get(runId)).toMatchObject({
			status: "failed",
			error: "neod was stopped during the test",
			finishedAt: T0 + 5000,
		});
		await finish(
			okResult({
				status: "partial",
				error: "The test took longer than 3 minutes",
			}),
		);
		await vi.waitFor(() => expect(svc.state().running).toBeNull());
		expect(store.get(runId)).toMatchObject({
			status: "failed",
			error: "neod was stopped during the test",
		});
	});

	test("the engine's signal is aborted by the run limit, not by anything else", async () => {
		const { svc } = build();
		svc.runNow();
		expect(pending[0]?.deps.signal.aborted).toBe(false);
		await finish();
	});
});

describe("state", () => {
	test("while running it has the last progress label; nextRunAt follows the schedule", async () => {
		const { svc, store } = build();
		store.setSettings({ intervalMinutes: 360 });
		expect(svc.state()).toEqual({
			running: null,
			nextRunAt: T0,
			lastRunAt: null,
		});
		const { runId } = svc.runNow();
		pending[0]?.deps.onProgress({
			phase: "upload",
			bytesDown: 10,
			bytesUp: 20,
			label: "Measuring upload · 10 MB",
			points: {
				bandwidth: [],
				latency: [],
				bursts: { idle: null, loaded: null },
			},
		});
		const s = svc.state();
		expect(s.running).toMatchObject({
			runId,
			phase: "upload",
			startedAt: T0,
			bytesDown: 10,
			bytesUp: 20,
			label: "Measuring upload · 10 MB",
		});
		expect(s.lastRunAt).toBe(T0);
		expect(s.nextRunAt).toBe(T0 + 360 * MIN);
		await finish();
	});
});

describe("start", () => {
	test("closes a run that neod's stop cut off and prunes", async () => {
		const { svc, store } = build();
		insertRun(store, "old", T0 - 400 * 24 * HOUR);
		store.insert({
			...(store.get("old") as SpeedtestRun),
			id: "cut",
			startedAt: T0 - HOUR,
			finishedAt: null,
		});
		svc.start();
		expect(store.get("old")).toBeNull();
		expect(store.get("cut")).toMatchObject({
			status: "failed",
			error: "neod was stopped during the test",
		});
	});
});
