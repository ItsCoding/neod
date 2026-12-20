import type {
	BandwidthPoint,
	BurstResult,
	LatencyPoint,
	SpeedtestLive,
	SpeedtestPhase,
	SpeedtestPoints,
	SpeedtestRun,
} from "@neo/shared";
import type { Burst, startBurst } from "./ping-burst.js";
import { SEQUENCE, type SequenceStep } from "./sequence.js";
import {
	aimScores,
	finishedDirection,
	HEADER_FRACTION,
	jitter,
	LOADED_LATENCY_MAX_POINTS,
	LOADED_REQUEST_MIN_MS,
	median,
	parseMeta,
	parseServerTiming,
	type RunMeta,
	reduceBandwidth,
	serverTimeMs,
} from "./stats.js";

// One speed test run against Cloudflare's speed test edge, with Node's `fetch` and two ping bursts (spec "Measurement sequence"):
// idle latency, an idle burst, then Cloudflare's sets of downloads and uploads with a latency probe every 400 ms next to them and
// a second burst under load. It follows cloudflare/speedtest (MIT) where that is stated in stats.ts; the host and the paths are
// constants and nothing in a run can change them. A run stores what it measured and one plain line of neo's own on an error.

export const SPEED_HOST = "https://speed.cloudflare.com";
export const DOWN_PATH = "/__down";
export const UP_PATH = "/__up";
/** Cloudflare's edge refuses the largest downloads (403) without this Referer; the test host's base URL never changes it. */
const CLOUDFLARE_HEADERS = { Referer: `${SPEED_HOST}/` } as const;

const REQUEST_TIMEOUT_MS = 30_000;
const PROBE_INTERVAL_MS = 400;
/** A probe next to a set starts a moment after the set does, so a set that ends at once gets none. */
const PROBE_FIRST_DELAY_MS = 20;
const IDLE_PROBES = 20;

export type EngineProgress = Omit<SpeedtestLive, "runId" | "startedAt">;

export interface EngineDeps {
	fetch: typeof fetch;
	/** `https://speed.cloudflare.com`; injected by tests only. */
	baseUrl: string;
	/** Monotonic ms (performance.now). */
	now: () => number;
	burst: typeof startBurst;
	/** Aborts the run (the 3 minute limit, a stop of neo). */
	signal: AbortSignal;
	onProgress: (live: EngineProgress) => void;
	/** Tests only. */
	sequence?: readonly SequenceStep[];
	/** Tests only: the limit of one request, 30 s in a real run. */
	requestTimeoutMs?: number;
}

export type EngineResult = Omit<
	SpeedtestRun,
	| "id"
	| "startedAt"
	| "finishedAt"
	| "trigger"
	| "coloCity"
	| "coloLat"
	| "coloLon"
>;

export const ERR_NO_INTERNET = "No internet connection";
export const ERR_TOO_LONG = "The test took longer than 3 minutes";
export const ERR_REQUEST_TIMEOUT = "A request timed out after 30 s";

/** "100 kB", "1 MB", "250 MB". */
export function sizeLabel(bytes: number): string {
	return bytes >= 1e6 ? `${bytes / 1e6} MB` : `${bytes / 1e3} kB`;
}

export const progressLabel = (dir: "down" | "up", bytes: number): string =>
	`Measuring ${dir === "down" ? "download" : "upload"} · ${sizeLabel(bytes)}`;

class HttpError extends Error {
	constructor(readonly status: number) {
		super(`HTTP ${status}`);
	}
}

const round = (x: number, digits: number): number => {
	const f = 10 ** digits;
	return Math.round(x * f) / f;
};
const orNull = (x: number | null, digits = 2): number | null =>
	x === null ? null : round(x, digits);

/** A pause that ends early, without an error, when the signal aborts. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = (): void => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});

interface SetRecord {
	dir: "down" | "up";
	durations: number[];
	probes: number[];
}

export async function runEngine(d: EngineDeps): Promise<EngineResult> {
	const startedAt = d.now();
	const sequence = d.sequence ?? SEQUENCE;
	const timeoutMs = d.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
	const points: SpeedtestPoints = {
		bandwidth: [],
		latency: [],
		bursts: { idle: null, loaded: null },
	};
	const sets: SetRecord[] = [];
	let meta: RunMeta | null = null;
	let lossReason: string | null = null;
	let bytesDown = 0;
	let bytesUp = 0;
	let phase: SpeedtestPhase = "latency";
	let label = "Measuring latency";
	let loadedBurst: Burst | null = null;
	let stopLoaded: (() => void) | null = null;

	const emit = (): void =>
		d.onProgress({
			phase,
			bytesDown,
			bytesUp,
			label,
			points: {
				bandwidth: [...points.bandwidth],
				latency: [...points.latency],
				bursts: { ...points.bursts },
			},
		});
	const at = (): number => round(d.now() - startedAt, 0);
	const signalFor = (...more: AbortSignal[]): AbortSignal =>
		AbortSignal.any([d.signal, AbortSignal.timeout(timeoutMs), ...more]);

	/** One `__down?bytes=0` request: the time to the answer's headers minus the server's own time, and the answer's headers. */
	const probe = async (
		extra?: AbortSignal,
	): Promise<{ ms: number; headers: Headers }> => {
		const began = d.now();
		const res = await d.fetch(`${d.baseUrl}${DOWN_PATH}?bytes=0`, {
			signal: signalFor(...(extra ? [extra] : [])),
			redirect: "error",
			headers: { "Cache-Control": "no-store", ...CLOUDFLARE_HEADERS },
		});
		const headed = d.now();
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			throw new HttpError(res.status);
		}
		await res.arrayBuffer();
		const serverMs = serverTimeMs(
			parseServerTiming([res.headers.get("server-timing") ?? ""]),
		);
		return {
			ms: Math.max(0, headed - began - serverMs),
			headers: res.headers,
		};
	};

	const download = async (bytes: number): Promise<void> => {
		const began = d.now();
		const res = await d.fetch(`${d.baseUrl}${DOWN_PATH}?bytes=${bytes}`, {
			signal: signalFor(),
			redirect: "error",
			headers: { "Cache-Control": "no-store", ...CLOUDFLARE_HEADERS },
		});
		const headed = d.now();
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			throw new HttpError(res.status);
		}
		let received = 0;
		if (res.body) {
			const reader = res.body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				received += value.byteLength;
				bytesDown += value.byteLength;
			}
		}
		const ended = d.now();
		const serverMs = serverTimeMs(
			parseServerTiming([res.headers.get("server-timing") ?? ""]),
		);
		// The source takes the server's time off the whole request (first byte to last), but never more than the wait for the first byte.
		const duration = Math.max(
			0,
			ended - began - Math.min(serverMs, headed - began),
		);
		record("down", received, duration, serverMs);
	};

	let zeros = new Uint8Array(0);
	const upload = async (bytes: number): Promise<void> => {
		if (zeros.byteLength !== bytes) zeros = new Uint8Array(bytes);
		const began = d.now();
		const res = await d.fetch(`${d.baseUrl}${UP_PATH}`, {
			method: "POST",
			body: zeros,
			headers: { "Content-Type": "text/plain", ...CLOUDFLARE_HEADERS },
			signal: signalFor(),
			redirect: "error",
		});
		const headed = d.now();
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			throw new HttpError(res.status);
		}
		await res.arrayBuffer();
		bytesUp += bytes;
		const serverMs = serverTimeMs(
			parseServerTiming([res.headers.get("server-timing") ?? ""]),
		);
		// The source's upload duration is the time to the final response headers.
		record("up", bytes, headed - began, serverMs);
	};

	let current: SetRecord | null = null;
	const record = (
		dir: "down" | "up",
		bytes: number,
		duration: number,
		serverMs: number,
	): void => {
		// A request without a duration has no speed: it is dropped, as the source does.
		if (!(duration > 0) || bytes <= 0) return;
		const point: BandwidthPoint = {
			dir,
			bytes,
			bps: Math.round((8 * bytes * (1 + HEADER_FRACTION)) / (duration / 1000)),
			durationMs: round(duration, 1),
			serverMs: round(serverMs, 2),
			at: at(),
		};
		points.bandwidth.push(point);
		current?.durations.push(duration);
	};

	/** Latency probes next to a set, every 400 ms; stopped (and awaited) when the set ends. A failed probe is not the run's failure. */
	const startProber = (dir: "down" | "up", set: SetRecord) => {
		const ctl = new AbortController();
		const loop = (async () => {
			await sleep(PROBE_FIRST_DELAY_MS, ctl.signal);
			while (!ctl.signal.aborted) {
				const began = d.now();
				try {
					const { ms } = await probe(ctl.signal);
					if (!ctl.signal.aborted) {
						const p: LatencyPoint = { kind: dir, ms: round(ms, 2), at: at() };
						points.latency.push(p);
						set.probes.push(ms);
					}
				} catch {
					// not the run's failure
				}
				await sleep(
					Math.max(0, PROBE_INTERVAL_MS - (d.now() - began)),
					ctl.signal,
				);
			}
		})();
		return async (): Promise<void> => {
			ctl.abort();
			await loop;
		};
	};

	const classify = (e: unknown): string => {
		if (d.signal.aborted) return ERR_TOO_LONG;
		if (e instanceof HttpError)
			return e.status === 429 || e.status === 403
				? `Cloudflare refused the request (${e.status})`
				: `Cloudflare answered ${e.status}`;
		const timedOut = (x: unknown): boolean =>
			x instanceof Error &&
			(x.name === "TimeoutError" ||
				(x.cause !== undefined && timedOut(x.cause)));
		if (timedOut(e)) return ERR_REQUEST_TIMEOUT;
		return ERR_NO_INTERNET;
	};

	let error: string | null = null;
	try {
		// 1. metadata and idle latency: a warm-up (connection set-up, meta headers), then 20 probes
		emit();
		const warm = await probe();
		meta = parseMeta(warm.headers);
		for (let i = 0; i < IDLE_PROBES; i += 1) {
			d.signal.throwIfAborted();
			const { ms } = await probe();
			points.latency.push({ kind: "idle", ms: round(ms, 2), at: at() });
			emit();
		}

		// 2. the idle ping burst, awaited
		phase = "loss";
		label = "Measuring packet loss";
		emit();
		d.signal.throwIfAborted();
		const idle = d.burst();
		const stopIdle = (): void => idle.stop();
		d.signal.addEventListener("abort", stopIdle, { once: true });
		const idleOutcome = await idle.done;
		d.signal.removeEventListener("abort", stopIdle);
		if (idleOutcome.kind === "result") {
			points.bursts.idle = {
				sent: idleOutcome.sent,
				received: idleOutcome.received,
			};
		} else lossReason = idleOutcome.why;
		d.signal.throwIfAborted();

		// 3. the bandwidth sets, with probes next to each and a second burst under load
		const finished = { down: false, up: false };
		for (const step of sequence) {
			if (finished[step.dir]) continue;
			d.signal.throwIfAborted();
			phase = step.dir === "down" ? "download" : "upload";
			label = progressLabel(step.dir, step.bytes);
			if (loadedBurst === null && points.bursts.idle !== null) {
				const burst = d.burst();
				loadedBurst = burst;
				// ping must not outlive an aborted run, whatever the requests are still doing
				stopLoaded = (): void => burst.stop();
				d.signal.addEventListener("abort", stopLoaded, { once: true });
			}
			emit();
			const set: SetRecord = { dir: step.dir, durations: [], probes: [] };
			current = set;
			sets.push(set);
			const before = points.bandwidth.length;
			const stopProbes = startProber(step.dir, set);
			try {
				for (let i = 0; i < step.count; i += 1) {
					d.signal.throwIfAborted();
					if (step.dir === "down") await download(step.bytes);
					else await upload(step.bytes);
					emit();
				}
			} finally {
				current = null;
				await stopProbes();
			}
			if (
				!step.bypassMinDuration &&
				finishedDirection(points.bandwidth.slice(before), step.dir)
			)
				finished[step.dir] = true;
		}
	} catch (e) {
		error = classify(e);
	}

	// The loaded burst ends with the sets, or with the error.
	if (loadedBurst) {
		const b = loadedBurst;
		b.stop();
		if (stopLoaded) d.signal.removeEventListener("abort", stopLoaded);
		const outcome = await b.done;
		if (outcome.kind === "result")
			points.bursts.loaded = {
				sent: outcome.sent,
				received: outcome.received,
			};
		else lossReason ??= outcome.why;
	}
	phase = "done";
	label = error ? "Stopped" : "Done";
	emit();

	// ---- the numbers ----
	const idleMs = points.latency
		.filter((p) => p.kind === "idle")
		.map((p) => p.ms);
	/** The probes of the sets that loaded the line (their shortest request lasted 250 ms), the last 20. */
	const loaded = (dir: "down" | "up"): number[] =>
		sets
			.filter(
				(s) =>
					s.dir === dir &&
					s.durations.length > 0 &&
					Math.min(...s.durations) >= LOADED_REQUEST_MIN_MS,
			)
			.flatMap((s) => s.probes)
			.slice(-LOADED_LATENCY_MAX_POINTS);
	const downLoaded = loaded("down");
	const upLoaded = loaded("up");

	const downBps = orNull(reduceBandwidth(points.bandwidth, "down"), 0);
	const upBps = orNull(reduceBandwidth(points.bandwidth, "up"), 0);
	const latencyMs = orNull(median(idleMs));
	const jitterMs = orNull(jitter(idleMs));
	const latencyDownMs = orNull(median(downLoaded));
	const latencyUpMs = orNull(median(upLoaded));

	const bursts = [points.bursts.idle, points.bursts.loaded].filter(
		(b): b is NonNullable<BurstResult> => b !== null && b.sent > 0,
	);
	const sent = bursts.reduce((n, b) => n + b.sent, 0);
	const lost = bursts.reduce((n, b) => n + Math.max(0, b.sent - b.received), 0);
	const loss = sent > 0 ? round(lost / sent, 4) : null;
	if (loss !== null) lossReason = null;
	else lossReason ??= "No ping was sent";

	const loadedLatency = [latencyDownMs, latencyUpMs].filter(
		(x): x is number => x !== null,
	);
	const measured = downBps !== null || upBps !== null || latencyMs !== null;
	const scores = measured
		? aimScores({
				downBps,
				upBps,
				latencyMs,
				loadedLatencyMs: loadedLatency.length
					? Math.max(...loadedLatency)
					: null,
				jitterMs,
				loss,
			})
		: null;

	return {
		status: error === null ? "ok" : measured ? "partial" : "failed",
		error,
		downBps,
		upBps,
		latencyMs,
		jitterMs,
		latencyDownMs,
		jitterDownMs: orNull(jitter(downLoaded)),
		latencyUpMs,
		jitterUpMs: orNull(jitter(upLoaded)),
		loss,
		lossReason,
		ipVersion: meta?.ipVersion ?? null,
		colo: meta?.colo ?? null,
		city: meta?.city ?? null,
		country: meta?.country ?? null,
		asn: meta?.asn ?? null,
		publicIp: meta?.publicIp ?? null,
		clientLat: meta?.clientLat ?? null,
		clientLon: meta?.clientLon ?? null,
		bytesDown: bytesDown > 0 ? bytesDown : null,
		bytesUp: bytesUp > 0 ? bytesUp : null,
		scores:
			scores && (scores.streaming || scores.gaming || scores.rtc)
				? scores
				: null,
		points: measured || bursts.length > 0 ? points : null,
	};
}
