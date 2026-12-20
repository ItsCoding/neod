import { z } from "zod";

// The speed test (Activity › Speed): neo measures the home line against Cloudflare's speed test edge on a schedule and on
// request, stores the runs and shows the latest one with its history. Every measured field is nullable: a failed, partial or
// skipped run keeps what it has.

export const MIN_SPEEDTEST_INTERVAL_MINUTES = 15;
/** 30 days. */
export const MAX_SPEEDTEST_INTERVAL_MINUTES = 43_200;
export const DEFAULT_SPEEDTEST_INTERVAL_MINUTES = 360;

export const SpeedtestPhase = z.enum([
	"latency",
	"download",
	"upload",
	"loss",
	"done",
]);
export type SpeedtestPhase = z.infer<typeof SpeedtestPhase>;

export const SpeedtestStatus = z.enum(["ok", "partial", "failed", "skipped"]);
export type SpeedtestStatus = z.infer<typeof SpeedtestStatus>;

export const SpeedtestTrigger = z.enum(["schedule", "manual"]);
export type SpeedtestTrigger = z.infer<typeof SpeedtestTrigger>;

/** One transfer: `at` is ms since the run started. */
export const BandwidthPoint = z.object({
	dir: z.enum(["down", "up"]),
	bytes: z.number().min(0),
	bps: z.number().min(0),
	durationMs: z.number().min(0),
	serverMs: z.number().min(0),
	at: z.number().min(0),
});
export type BandwidthPoint = z.infer<typeof BandwidthPoint>;

/** One latency probe: idle, or while a download or an upload set ran. */
export const LatencyPoint = z.object({
	kind: z.enum(["idle", "down", "up"]),
	ms: z.number().min(0),
	at: z.number().min(0),
});
export type LatencyPoint = z.infer<typeof LatencyPoint>;

/** A ping burst: packets sent and answered; null when no burst could run. */
export const BurstResult = z
	.object({
		sent: z.number().int().min(0),
		received: z.number().int().min(0),
	})
	.nullable();
export type BurstResult = z.infer<typeof BurstResult>;

/** 0 (not scored) and 1 (bad) to 5 (great). */
const Stars = z.number().int().min(0).max(5);

export const SpeedtestScores = z.object({
	streaming: Stars,
	gaming: Stars,
	rtc: Stars,
});
export type SpeedtestScores = z.infer<typeof SpeedtestScores>;

export const SpeedtestPoints = z.object({
	bandwidth: z.array(BandwidthPoint),
	latency: z.array(LatencyPoint),
	bursts: z.object({ idle: BurstResult, loaded: BurstResult }),
});
export type SpeedtestPoints = z.infer<typeof SpeedtestPoints>;

const num = z.number().nullable();
const text = z.string().nullable();

export const SpeedtestRun = z.object({
	id: z.string().min(1),
	startedAt: z.number(),
	finishedAt: z.number().nullable(),
	trigger: SpeedtestTrigger,
	status: SpeedtestStatus,
	/** One plain line from neo, never text from the far side. */
	error: text,
	downBps: num,
	upBps: num,
	latencyMs: num,
	jitterMs: num,
	latencyDownMs: num,
	jitterDownMs: num,
	latencyUpMs: num,
	jitterUpMs: num,
	/** 0..1 over both ping bursts; null when ping could not run (then `lossReason` says why). */
	loss: z.number().min(0).max(1).nullable(),
	lossReason: text,
	ipVersion: z.union([z.literal(4), z.literal(6)]).nullable(),
	colo: text,
	coloCity: text,
	coloLat: num,
	coloLon: num,
	city: text,
	country: text,
	asn: text,
	publicIp: text,
	clientLat: num,
	clientLon: num,
	bytesDown: num,
	bytesUp: num,
	scores: SpeedtestScores.nullable(),
	points: SpeedtestPoints.nullable(),
});
export type SpeedtestRun = z.infer<typeof SpeedtestRun>;

export const SpeedtestSummary = SpeedtestRun.omit({ points: true });
export type SpeedtestSummary = z.infer<typeof SpeedtestSummary>;

export const SpeedtestRange = z.enum(["24h", "7d", "30d", "1y"]);
export type SpeedtestRange = z.infer<typeof SpeedtestRange>;

const Percentiles = z
	.object({ p10: z.number(), p50: z.number(), p90: z.number() })
	.nullable();

export const SpeedtestHistory = z.object({
	runs: z.array(SpeedtestSummary),
	p: z.object({ down: Percentiles, up: Percentiles, latency: Percentiles }),
});
export type SpeedtestHistory = z.infer<typeof SpeedtestHistory>;

export const SpeedtestLive = z.object({
	runId: z.string(),
	phase: SpeedtestPhase,
	startedAt: z.number(),
	bytesDown: z.number(),
	bytesUp: z.number(),
	points: SpeedtestPoints,
	/** For example "Measuring upload · 10 MB". */
	label: z.string(),
});
export type SpeedtestLive = z.infer<typeof SpeedtestLive>;

export const SpeedtestState = z.object({
	running: SpeedtestLive.nullable(),
	nextRunAt: z.number().nullable(),
	lastRunAt: z.number().nullable(),
});
export type SpeedtestState = z.infer<typeof SpeedtestState>;

/** `null` is off. */
export const SpeedtestSettings = z.strictObject({
	intervalMinutes: z
		.number()
		.int()
		.min(MIN_SPEEDTEST_INTERVAL_MINUTES)
		.max(MAX_SPEEDTEST_INTERVAL_MINUTES)
		.nullable(),
});
export type SpeedtestSettings = z.infer<typeof SpeedtestSettings>;
