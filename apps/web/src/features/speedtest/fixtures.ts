import type {
	BandwidthPoint,
	LatencyPoint,
	SpeedtestHistory,
	SpeedtestLive,
	SpeedtestPoints,
	SpeedtestRun,
	SpeedtestState,
	SpeedtestSummary,
} from "@neo/shared";

export const MB = 1_000_000;

/** One download or upload transfer, `at` ms after the start of the run. */
export const bw = (
	dir: "down" | "up",
	bytes: number,
	mbps: number,
	at: number,
): BandwidthPoint => ({
	dir,
	bytes,
	bps: mbps * 1e6,
	durationMs: Math.round(((bytes * 8) / (mbps * 1e6)) * 1000),
	serverMs: 4,
	at,
});

export const probe = (
	kind: LatencyPoint["kind"],
	ms: number,
	at: number,
): LatencyPoint => ({ kind, ms, at });

export const POINTS: SpeedtestPoints = {
	bandwidth: [
		bw("down", 1e5, 40, 1_000),
		bw("down", 1e6, 110, 2_000),
		bw("down", 1e7, 143, 4_000),
		bw("down", 1e7, 150, 5_000),
		bw("up", 1e5, 12, 8_000),
		bw("up", 1e6, 22, 9_000),
		bw("up", 1e7, 24.5, 11_000),
	],
	latency: [
		probe("idle", 36, 100),
		probe("idle", 38, 300),
		probe("down", 60, 4_100),
		probe("up", 90, 11_100),
	],
	bursts: {
		idle: { sent: 100, received: 100 },
		loaded: { sent: 100, received: 98 },
	},
};

/** The newest run of a healthy line, with a server and a place on both ends. */
export const run = (over: Partial<SpeedtestRun> = {}): SpeedtestRun => ({
	id: "r1",
	startedAt: 1_800_000_000_000,
	finishedAt: 1_800_000_040_000,
	trigger: "schedule",
	status: "ok",
	error: null,
	downBps: 143e6,
	upBps: 24.5e6,
	latencyMs: 37.7,
	jitterMs: 2.4,
	latencyDownMs: 61.2,
	jitterDownMs: 5.1,
	latencyUpMs: 88.4,
	jitterUpMs: 9.8,
	loss: 0.015,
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
	bytesDown: 150 * MB,
	bytesUp: 50 * MB,
	scores: { streaming: 4, gaming: 3, rtc: 5 },
	points: POINTS,
	...over,
});

export const summary = (
	over: Partial<SpeedtestSummary> = {},
): SpeedtestSummary => {
	const { points: _points, ...rest } = run(over as Partial<SpeedtestRun>);
	return rest;
};

export const history = (
	runs: SpeedtestSummary[] = [summary()],
): SpeedtestHistory => ({
	runs,
	p: {
		down: { p10: 120e6, p50: 140e6, p90: 150e6 },
		up: { p10: 20e6, p50: 24e6, p90: 26e6 },
		latency: { p10: 33, p50: 35, p90: 42 },
	},
});

export const live = (over: Partial<SpeedtestLive> = {}): SpeedtestLive => ({
	runId: "r2",
	phase: "upload",
	startedAt: 1_800_000_100_000,
	bytesDown: 120 * MB,
	bytesUp: 4 * MB,
	label: "Measuring upload · 10 MB",
	points: {
		bandwidth: [
			bw("down", 1e6, 100, 1_000),
			bw("down", 1e7, 140, 3_000),
			bw("up", 1e6, 20, 6_000),
		],
		latency: [probe("idle", 40, 100), probe("idle", 42, 300)],
		bursts: { idle: { sent: 100, received: 100 }, loaded: null },
	},
	...over,
});

export const state = (over: Partial<SpeedtestState> = {}): SpeedtestState => ({
	running: null,
	lastRunAt: 1_800_000_000_000,
	// six hours from now: the line reads "next HH:MM" whatever day the tests run on
	nextRunAt: Date.now() + 21_600_000,
	...over,
});
