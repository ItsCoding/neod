import { describe, expect, test } from "vitest";
import {
	SpeedtestHistory,
	SpeedtestLive,
	SpeedtestRange,
	SpeedtestRun,
	SpeedtestScores,
	SpeedtestSettings,
	SpeedtestState,
} from "./speedtest.js";

describe("SpeedtestSettings", () => {
	test("accepts off, 15 minutes, 30 days and a default", () => {
		expect(SpeedtestSettings.parse({ intervalMinutes: null })).toEqual({
			intervalMinutes: null,
		});
		expect(SpeedtestSettings.parse({ intervalMinutes: 15 })).toEqual({
			intervalMinutes: 15,
		});
		expect(SpeedtestSettings.parse({ intervalMinutes: 43_200 })).toEqual({
			intervalMinutes: 43_200,
		});
	});

	test("refuses 14, 43201, fractions and a missing value", () => {
		for (const bad of [14, 43_201, 1.5, 0, -5, "60"])
			expect(
				SpeedtestSettings.safeParse({ intervalMinutes: bad }).success,
			).toBe(false);
		expect(SpeedtestSettings.safeParse({}).success).toBe(false);
		expect(
			SpeedtestSettings.safeParse({ intervalMinutes: 60, extra: 1 }).success,
		).toBe(false);
	});
});

const run = {
	id: "r1",
	startedAt: 1,
	finishedAt: 2,
	trigger: "manual",
	status: "ok",
	error: null,
	downBps: 143e6,
	upBps: 24.5e6,
	latencyMs: 37.7,
	jitterMs: 1.2,
	latencyDownMs: 80,
	jitterDownMs: 3,
	latencyUpMs: 60,
	jitterUpMs: 2,
	loss: 0,
	lossReason: null,
	ipVersion: 4,
	colo: "FRA",
	coloCity: "Frankfurt",
	coloLat: 50.1,
	coloLon: 8.6,
	city: "Cologne",
	country: "DE",
	asn: "64500",
	publicIp: "203.0.113.42",
	clientLat: 50.94,
	clientLon: 6.96,
	bytesDown: 150e6,
	bytesUp: 50e6,
	scores: { streaming: 4, gaming: 3, rtc: 3 },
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
		latency: [{ kind: "idle", ms: 30, at: 10 }],
		bursts: { idle: { sent: 100, received: 100 }, loaded: null },
	},
};

describe("run shapes", () => {
	test("a full run parses and keeps every field", () => {
		expect(SpeedtestRun.parse(run)).toEqual(run);
	});

	test("measured fields may all be null (a skipped run)", () => {
		const skipped = {
			...run,
			status: "skipped",
			error: "No internet connection",
			downBps: null,
			upBps: null,
			latencyMs: null,
			jitterMs: null,
			latencyDownMs: null,
			jitterDownMs: null,
			latencyUpMs: null,
			jitterUpMs: null,
			loss: null,
			ipVersion: null,
			colo: null,
			coloCity: null,
			coloLat: null,
			coloLon: null,
			city: null,
			country: null,
			asn: null,
			publicIp: null,
			clientLat: null,
			clientLon: null,
			bytesDown: null,
			bytesUp: null,
			scores: null,
			points: null,
		};
		expect(SpeedtestRun.parse(skipped).status).toBe("skipped");
	});

	test("refuses an unknown status, a score above 5 and a loss above 1", () => {
		expect(SpeedtestRun.safeParse({ ...run, status: "weird" }).success).toBe(
			false,
		);
		expect(
			SpeedtestScores.safeParse({ streaming: 6, gaming: 0, rtc: 0 }).success,
		).toBe(false);
		expect(
			SpeedtestScores.safeParse({ streaming: 2.5, gaming: 0, rtc: 0 }).success,
		).toBe(false);
		expect(SpeedtestRun.safeParse({ ...run, loss: 1.5 }).success).toBe(false);
	});

	test("ranges, history, live and state", () => {
		for (const r of ["24h", "7d", "30d", "1y"])
			expect(SpeedtestRange.parse(r)).toBe(r);
		expect(SpeedtestRange.safeParse("1h").success).toBe(false);
		const { points: _points, ...summary } = run;
		expect(
			SpeedtestHistory.parse({
				runs: [summary],
				p: { down: null, up: null, latency: { p10: 1, p50: 2, p90: 3 } },
			}).runs,
		).toHaveLength(1);
		const live = {
			runId: "r1",
			phase: "upload",
			startedAt: 5,
			bytesDown: 1,
			bytesUp: 2,
			points: run.points,
			label: "Measuring upload · 10 MB",
		};
		expect(SpeedtestLive.parse(live).label).toBe("Measuring upload · 10 MB");
		expect(
			SpeedtestState.parse({ running: live, nextRunAt: null, lastRunAt: 9 })
				.lastRunAt,
		).toBe(9);
	});
});
