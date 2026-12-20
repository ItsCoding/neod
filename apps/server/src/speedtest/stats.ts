import type { BandwidthPoint, SpeedtestScores } from "@neo/shared";

// The pure part of the speed test: reductions, the finish rule, the AIM scores and the schedule arithmetic. The formulas and
// thresholds follow cloudflare/speedtest (MIT, see THIRD-PARTY-NOTICES.md): src/utils/numbers.ts (percentile),
// src/Results/MeasurementCalculations.ts (bandwidth, latency, jitter), src/config/defaultConfig.ts (10 ms and 1000 ms),
// src/config/internalConfig.ts and src/Results/ScoresCalculations.ts (AIM). Exact copies are listed in the as-built doc.

/** A request shorter than this does not count toward the bandwidth (`bandwidthMinRequestDuration`). */
export const MIN_REQUEST_MS = 10;
/** When the shortest request of a set lasts longer than this, the larger sets of that direction are skipped (`bandwidthFinishRequestDuration`). */
export const FINISH_REQUEST_MS = 1000;
/** A set loads the line when its shortest request lasted this long (`loadedRequestMinDuration`). */
export const LOADED_REQUEST_MIN_MS = 250;
/** The loaded latency keeps the last this many probes (`loadedLatencyMaxPoints`). */
export const LOADED_LATENCY_MAX_POINTS = 20;
/** Headers and framing are about half a percent on top of the payload (`ESTIMATED_HEADER_FRACTION`). */
export const HEADER_FRACTION = 0.005;
/** A server time at or below this is taken as absent (`SERVER_TIME_MIN_DURATION`). */
const SERVER_TIME_MIN_MS = 0.01;

const finite = (xs: number[]): number[] => xs.filter((x) => Number.isFinite(x));

/**
 * The value at `p` percent (0 to 100) by linear interpolation between the two nearest ranks, at index `(n - 1) * p / 100` of the
 * sorted values: the method of cloudflare/speedtest. Null for an empty list (the source answers 0).
 */
export function percentile(xs: number[], p: number): number | null {
	const sorted = finite(xs).sort((a, b) => a - b);
	if (sorted.length === 0) return null;
	const idx = ((sorted.length - 1) * p) / 100;
	const lo = Math.floor(idx);
	const hi = Math.ceil(idx);
	const a = sorted[lo] as number;
	const b = sorted[hi] as number;
	return lo === hi ? a : a + (b - a) * (idx - lo);
}

export const median = (xs: number[]): number | null => percentile(xs, 50);

/** Mean absolute difference of consecutive values; null under two values. */
export function jitter(xs: number[]): number | null {
	const v = finite(xs);
	if (v.length < 2) return null;
	let sum = 0;
	for (let i = 1; i < v.length; i += 1)
		sum += Math.abs((v[i] as number) - (v[i - 1] as number));
	return sum / (v.length - 1);
}

/**
 * The `dur` of every Server-Timing entry that has one, by entry name. Quoted descriptions are blanked first so that a comma inside
 * one does not split an entry. Entries without a duration (`cfL4;desc=...`) are left out.
 */
export function parseServerTiming(headerValues: string[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const value of headerValues) {
		for (const entry of value.replace(/"[^"]*"/g, '""').split(",")) {
			const name = entry.split(";")[0]?.trim();
			const dur = /(?:^|;)\s*dur=([0-9]+(?:\.[0-9]+)?)/i.exec(entry)?.[1];
			if (name && dur !== undefined) map.set(name, Number(dur));
		}
	}
	return map;
}

/**
 * The server's own time in ms, which is taken off a request's duration: `cfReqDur` (also `cfRequestDuration`) when present,
 * else the sum of the `cfSpeed*` entries; 0 when neither is above 0.01 ms.
 */
export function serverTimeMs(map: Map<string, number>): number {
	let speed = 0;
	for (const [name, dur] of map) {
		if (/^cfReq(?:uest)?Dur(?:ation)?$/i.test(name)) {
			if (dur > SERVER_TIME_MIN_MS) return dur;
		} else if (/^cfSpeed[a-zA-Z]*$/i.test(name)) speed += dur;
	}
	return speed > SERVER_TIME_MIN_MS ? speed : 0;
}

export interface RunMeta {
	colo: string | null;
	city: string | null;
	country: string | null;
	asn: string | null;
	publicIp: string | null;
	clientLat: number | null;
	clientLon: number | null;
	ipVersion: 4 | 6 | null;
}

const MAX_META_TEXT = 100;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6 = /^[0-9a-fA-F:.]+$/;

/** Text from a header, trimmed and short; nothing otherwise. The far side's text is only kept in these narrow forms. */
const metaText = (h: Headers, name: string): string | null => {
	const v = h.get(name)?.trim();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
	return v && v.length <= MAX_META_TEXT && !/[\u0000-\u001f\u007f]/.test(v)
		? v
		: null;
};

const metaCoord = (h: Headers, name: string, limit: number): number | null => {
	const v = h.get(name)?.trim();
	if (!v || !/^-?\d+(?:\.\d+)?$/.test(v)) return null;
	const n = Number(v);
	return Math.abs(n) <= limit ? n : null;
};

/** What Cloudflare says about the client and the edge in the headers of a `__down` answer. Anything missing or odd is null. */
export function parseMeta(headers: Headers): RunMeta {
	const ip = metaText(headers, "cf-meta-ip");
	const publicIp =
		ip && (IPV4.test(ip) || (ip.includes(":") && IPV6.test(ip))) ? ip : null;
	return {
		colo: metaText(headers, "colo"),
		city: metaText(headers, "city"),
		country: metaText(headers, "country"),
		asn: metaText(headers, "asn"),
		publicIp,
		clientLat: metaCoord(headers, "latitude", 90),
		clientLon: metaCoord(headers, "longitude", 180),
		ipVersion: publicIp ? (publicIp.includes(":") ? 6 : 4) : null,
	};
}

/** The bandwidth of one direction: the 90th percentile of the speeds of its requests that lasted at least 10 ms. */
export function reduceBandwidth(
	points: BandwidthPoint[],
	dir: "down" | "up",
): number | null {
	return percentile(
		points
			.filter(
				(p) => p.dir === dir && p.durationMs >= MIN_REQUEST_MS && p.bps > 0,
			)
			.map((p) => p.bps),
		90,
	);
}

/**
 * Cloudflare's rule, given the requests of one finished set: the direction is done when even the shortest request of the set lasted
 * more than a second (`bandwidthFinishRequestDuration`), so the larger sets of the direction are not needed. A set without a request
 * of that direction never finishes it.
 */
export const finishedDirection = (
	setPoints: BandwidthPoint[],
	dir: "down" | "up",
): boolean => {
	const durations = setPoints
		.filter((p) => p.dir === dir)
		.map((p) => p.durationMs);
	return durations.length > 0 && Math.min(...durations) > FINISH_REQUEST_MS;
};

// ---- AIM scores ----

/** The d3-style threshold scale of the source: the range entry after the last threshold the value reaches. */
const scale =
	(domain: number[], range: number[]) =>
	(value: number): number => {
		let i = 0;
		while (i < domain.length && value >= (domain[i] as number)) i += 1;
		return range[i] as number;
	};

const POINTS = {
	packetLoss: scale([0.01, 0.05, 0.25, 0.5], [10, 5, 0, -10, -20]),
	latency: scale([10, 20, 50, 100, 500], [20, 10, 5, 0, -10, -20]),
	loadedLatencyIncrease: scale(
		[10, 20, 50, 100, 500],
		[20, 10, 5, 0, -10, -20],
	),
	jitter: scale([10, 20, 100, 500], [10, 5, 0, -10, -20]),
	download: scale([1e6, 10e6, 50e6, 100e6], [0, 5, 10, 20, 30]),
};
type Metric = keyof typeof POINTS;

const EXPERIENCES: Record<
	keyof SpeedtestScores,
	{ input: Metric[]; thresholds: number[] }
> = {
	streaming: {
		input: ["latency", "packetLoss", "download", "loadedLatencyIncrease"],
		thresholds: [15, 20, 40, 60],
	},
	gaming: {
		input: ["latency", "packetLoss", "loadedLatencyIncrease"],
		thresholds: [5, 15, 25, 30],
	},
	rtc: {
		input: ["latency", "jitter", "packetLoss", "loadedLatencyIncrease"],
		thresholds: [5, 15, 25, 40],
	},
};

export interface AimInput {
	downBps: number | null;
	upBps: number | null;
	latencyMs: number | null;
	/** The worse of the loaded latency of the downloads and of the uploads. */
	loadedLatencyMs: number | null;
	jitterMs: number | null;
	loss: number | null;
}

/**
 * Streaming, gaming and video call scores from 0 to 5: the AIM classification of cloudflare/speedtest (bad, poor, average, good,
 * great) as 1 to 5, and 0 when the inputs of the experience are missing. Like the source: a missing loss counts as 0 points,
 * any other missing input leaves the experience unscored. (The source takes the loaded latency increase from the larger of the
 * two loaded values; with one of them missing it computes NaN, here the one that exists is used.)
 */
export function aimScores(m: AimInput): SpeedtestScores {
	const have = (x: number | null): x is number =>
		x !== null && Number.isFinite(x);
	const points: Partial<Record<Metric, number>> = { packetLoss: 0 };
	if (have(m.latencyMs)) points.latency = POINTS.latency(m.latencyMs);
	if (have(m.jitterMs)) points.jitter = POINTS.jitter(m.jitterMs);
	if (have(m.downBps)) points.download = POINTS.download(m.downBps);
	if (have(m.loss)) points.packetLoss = POINTS.packetLoss(m.loss);
	if (have(m.latencyMs) && have(m.loadedLatencyMs))
		points.loadedLatencyIncrease = POINTS.loadedLatencyIncrease(
			m.loadedLatencyMs - m.latencyMs,
		);
	const out: SpeedtestScores = { streaming: 0, gaming: 0, rtc: 0 };
	for (const key of Object.keys(EXPERIENCES) as (keyof SpeedtestScores)[]) {
		const { input, thresholds } = EXPERIENCES[key];
		const parts = input.map((metric) => points[metric]);
		if (parts.some((p) => p === undefined)) continue;
		const sum = Math.max(
			0,
			(parts as number[]).reduce((a, b) => a + b, 0),
		);
		out[key] = scale(thresholds, [1, 2, 3, 4, 5])(sum);
	}
	return out;
}

// ---- data and schedule ----

/** When the next scheduled run is due: null when off, now when there was none yet, else the last start plus the interval. */
export function nextRunAt(
	lastStartedAt: number | null,
	intervalMinutes: number | null,
	now: number,
): number | null {
	if (intervalMinutes === null) return null;
	if (lastStartedAt === null) return now;
	return lastStartedAt + intervalMinutes * 60_000;
}
