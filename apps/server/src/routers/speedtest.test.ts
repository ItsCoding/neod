import {
	SpeedtestHistory,
	SpeedtestRun,
	SpeedtestSettings,
	SpeedtestState,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import type { EngineResult } from "../speedtest/engine.js";
import { createSpeedtest, type SpeedtestParts } from "../speedtest/wire.js";
import { appRouter } from "./index.js";

let db: Db;
let now: number;
let active: boolean;
let features: string[];
let parts: SpeedtestParts | undefined;
let engine: ReturnType<typeof vi.fn<() => Promise<EngineResult>>>;

const result = (over: Partial<EngineResult> = {}): EngineResult => ({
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
	colo: null,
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
				bytes: 1e6,
				bps: 140e6,
				durationMs: 60,
				serverMs: 1,
				at: 100,
			},
		],
		latency: [{ kind: "idle", ms: 20, at: 10 }],
		bursts: { idle: { sent: 100, received: 100 }, loaded: null },
	},
	...over,
});

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = 20_000 * 24 * 3_600_000;
	active = true;
	features = ["activity"];
	engine = vi.fn(async () => result());
	parts = createSpeedtest(
		{
			db,
			clock: () => now,
			internet: () => "up",
			gate: () => true,
			onError: () => {},
		},
		{
			engine,
			setTimer: (() => ({ unref() {} })) as never,
			clearTimer: (() => {}) as never,
		},
	);
});
afterEach(() => {
	parts?.stop();
	db.$client.close();
});

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { speedtest: parts },
		deps: {
			db,
			clock: () => now,
			auth: { isActive: () => active },
			config: { features },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = () => appRouter.createCaller(ctx());

const audits = () =>
	db.$client.prepare("select action, target from audit order by id").all() as {
		action: string;
		target: string | null;
	}[];

const settled = async (id: string) =>
	vi.waitFor(() => expect(parts?.service.get(id)?.finishedAt).not.toBeNull());

describe("speedtest router access", () => {
	test("every call needs a session", async () => {
		const signedOut = appRouter.createCaller(
			ctx({
				session: null,
				deps: { auth: { isActive: () => false } },
			} as never),
		);
		await expect(signedOut.speedtest.state()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(signedOut.speedtest.latest()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(signedOut.speedtest.run()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(signedOut.speedtest.settings.get()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	test("a mutation needs the CSRF token", async () => {
		const bad = appRouter.createCaller(
			ctx({ csrf: { valid: () => false } } as never),
		);
		await expect(bad.speedtest.run()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			bad.speedtest.settings.set({ intervalMinutes: 60 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(engine).not.toHaveBeenCalled();
	});

	test("with the feature off, or without the service, every procedure is not found", async () => {
		const gone = async () => {
			const c = caller();
			for (const call of [
				() => c.speedtest.state(),
				() => c.speedtest.latest(),
				() => c.speedtest.history({ range: "7d" }),
				() => c.speedtest.get({ id: "x" }),
				() => c.speedtest.run(),
				() => c.speedtest.settings.get(),
				() => c.speedtest.settings.set({ intervalMinutes: 60 }),
			])
				await expect(call()).rejects.toMatchObject({
					code: "NOT_FOUND",
					message: "Not found",
				});
		};
		features = [];
		await gone();
		features = ["activity"];
		parts = undefined;
		await gone();
		expect(audits()).toEqual([]);
	});
});

describe("settings", () => {
	test("the default is every 6 hours", async () => {
		expect(await caller().speedtest.settings.get()).toEqual({
			intervalMinutes: 360,
		});
	});

	test("14 minutes is refused, null and 360 are saved and audited by value", async () => {
		await expect(
			caller().speedtest.settings.set({ intervalMinutes: 14 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().speedtest.settings.set({ intervalMinutes: 43_201 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(audits()).toEqual([]);

		expect(
			await caller().speedtest.settings.set({ intervalMinutes: null }),
		).toEqual({
			intervalMinutes: null,
		});
		expect(await caller().speedtest.settings.get()).toEqual({
			intervalMinutes: null,
		});
		expect(
			await caller().speedtest.settings.set({ intervalMinutes: 360 }),
		).toEqual({
			intervalMinutes: 360,
		});
		expect(audits()).toEqual([
			{ action: "speedtest.settings.set", target: "off" },
			{ action: "speedtest.settings.set", target: "360" },
		]);
		SpeedtestSettings.parse(await caller().speedtest.settings.get());
	});
});

describe("runs", () => {
	test("run starts a run, is audited with the run id, and the second one within a minute is refused", async () => {
		const { runId } = await caller().speedtest.run();
		expect(runId).toMatch(/^[0-9a-f]{12}$/);
		expect(audits()).toEqual([{ action: "speedtest.run", target: runId }]);
		await settled(runId);

		now += 30_000;
		await expect(caller().speedtest.run()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Wait a minute before the next test",
		});
		expect(audits()).toHaveLength(1);
		expect(engine).toHaveBeenCalledTimes(1);

		now += 31_000;
		const again = await caller().speedtest.run();
		expect(again.runId).not.toBe(runId);
		expect(audits()).toHaveLength(2);
		await settled(again.runId);
	});

	test("a call while a run goes on returns that run", async () => {
		let release: (r: EngineResult) => void = () => {};
		engine.mockImplementationOnce(() => new Promise((r) => (release = r)));
		const a = await caller().speedtest.run();
		const b = await caller().speedtest.run();
		expect(b.runId).toBe(a.runId);
		// the second call started nothing: one entry, for the call that did
		expect(audits()).toEqual([{ action: "speedtest.run", target: a.runId }]);
		expect((await caller().speedtest.state()).running?.runId).toBe(a.runId);
		release(result());
		await settled(a.runId);
	});

	test("latest, get, history and state pass the shared schemas", async () => {
		expect(await caller().speedtest.latest()).toBeNull();
		await expect(caller().speedtest.get({ id: "nope" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		const { runId } = await caller().speedtest.run();
		await settled(runId);

		const latest = await caller().speedtest.latest();
		expect(SpeedtestRun.parse(latest)).toMatchObject({
			id: runId,
			status: "ok",
			downBps: 140e6,
		});
		expect(latest?.points?.bandwidth).toHaveLength(1);
		expect(
			SpeedtestRun.parse(await caller().speedtest.get({ id: runId })).id,
		).toBe(runId);

		const history = SpeedtestHistory.parse(
			await caller().speedtest.history({ range: "24h" }),
		);
		expect(history.runs.map((r) => r.id)).toEqual([runId]);
		expect("points" in (history.runs[0] as object)).toBe(false);
		expect(history.p.down?.p50).toBe(140e6);

		const state = SpeedtestState.parse(await caller().speedtest.state());
		expect(state.running).toBeNull();
		expect(state.lastRunAt).toBe(now);
		expect(state.nextRunAt).toBe(now + 360 * 60_000);
	});

	test("history refuses an unknown range", async () => {
		await expect(
			caller().speedtest.history({ range: "1h" as never }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("a failed run is served with its plain line", async () => {
		engine.mockResolvedValueOnce(
			result({
				status: "failed",
				error: "No internet connection",
				downBps: null,
				upBps: null,
				latencyMs: null,
				scores: null,
				points: null,
			}),
		);
		const { runId } = await caller().speedtest.run();
		await settled(runId);
		expect(await caller().speedtest.get({ id: runId })).toMatchObject({
			status: "failed",
			error: "No internet connection",
		});
		// a failed run is not "latest"
		expect(await caller().speedtest.latest()).toBeNull();
	});
});
