import type { SpeedtestPhase, SpeedtestPoints } from "@neo/shared";
import {
	type EngineDeps,
	type EngineResult,
	ERR_TOO_LONG,
	progressLabel,
} from "./engine.js";
import {
	aimScores,
	HEADER_FRACTION,
	jitter,
	median,
	reduceBandwidth,
} from "./stats.js";

// The speed test of the mock host (`NEO_HOST=mock`): about ten seconds of plausible points, no network and no process. It makes
// the Network › Speed page testable without a line: a download near 150 Mbps, an upload near 25 Mbps, 20 ms, no loss.

const PROBE_STEP_MS = 100;
const LOSS_PAUSE_MS = 1500;
const SET_STEP_MS = 250;
const TAIL_MS = 500;

const DOWN_BYTES = [
	1e5, 1e5, 1e6, 1e6, 1e7, 1e7, 1e7, 2.5e7, 2.5e7, 2.5e7, 2.5e7, 2.5e7,
];
const UP_BYTES = [
	1e5, 1e5, 1e6, 1e6, 1e6, 1e7, 1e7, 1e7, 2.5e7, 2.5e7, 2.5e7, 2.5e7,
];

const wobble = (i: number, k: number): number => Math.sin(i * k);

export async function runMockEngine(
	deps: Pick<EngineDeps, "onProgress" | "signal">,
): Promise<EngineResult> {
	const points: SpeedtestPoints = {
		bandwidth: [],
		latency: [],
		bursts: { idle: null, loaded: null },
	};
	let elapsed = 0;
	let bytesDown = 0;
	let bytesUp = 0;
	let phase: SpeedtestPhase = "latency";
	let label = "Measuring latency";

	const emit = (): void =>
		deps.onProgress({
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

	/** Waits `ms` (a timer, so fake timers drive it); false when the run was aborted meanwhile. */
	const wait = (ms: number): Promise<boolean> =>
		new Promise((resolve) => {
			if (deps.signal.aborted) return resolve(false);
			const done = (ok: boolean) => (): void => {
				clearTimeout(timer);
				deps.signal.removeEventListener("abort", onAbort);
				elapsed += ok ? ms : 0;
				resolve(ok);
			};
			const onAbort = done(false);
			const timer = setTimeout(done(true), ms);
			deps.signal.addEventListener("abort", onAbort, { once: true });
		});

	const finish = (error: string | null): EngineResult => {
		const idle = points.latency
			.filter((p) => p.kind === "idle")
			.map((p) => p.ms);
		const down = points.latency
			.filter((p) => p.kind === "down")
			.map((p) => p.ms);
		const up = points.latency.filter((p) => p.kind === "up").map((p) => p.ms);
		const downBps = reduceBandwidth(points.bandwidth, "down");
		const upBps = reduceBandwidth(points.bandwidth, "up");
		const latencyMs = median(idle);
		const latencyDownMs = median(down);
		const latencyUpMs = median(up);
		const loss = points.bursts.idle ? 0 : null;
		const loaded = [latencyDownMs, latencyUpMs].filter(
			(x): x is number => x !== null,
		);
		const scores = aimScores({
			downBps,
			upBps,
			latencyMs,
			loadedLatencyMs: loaded.length ? Math.max(...loaded) : null,
			jitterMs: jitter(idle),
			loss,
		});
		const measured = downBps !== null || upBps !== null || latencyMs !== null;
		phase = "done";
		label = error ? "Stopped" : "Done";
		emit();
		return {
			status: error === null ? "ok" : measured ? "partial" : "failed",
			error,
			downBps: downBps === null ? null : Math.round(downBps),
			upBps: upBps === null ? null : Math.round(upBps),
			latencyMs: latencyMs === null ? null : Math.round(latencyMs * 100) / 100,
			jitterMs:
				jitter(idle) === null
					? null
					: Math.round((jitter(idle) ?? 0) * 100) / 100,
			latencyDownMs,
			jitterDownMs: jitter(down),
			latencyUpMs,
			jitterUpMs: jitter(up),
			loss,
			lossReason: null,
			ipVersion: 4,
			colo: "FRA",
			city: "Cologne",
			country: "DE",
			asn: "64500",
			publicIp: "192.0.2.10",
			clientLat: 50.93753,
			clientLon: 6.96028,
			bytesDown: bytesDown > 0 ? bytesDown : null,
			bytesUp: bytesUp > 0 ? bytesUp : null,
			scores: scores.streaming || scores.gaming || scores.rtc ? scores : null,
			points: measured ? points : null,
		};
	};

	emit();
	for (let i = 0; i < 20; i += 1) {
		if (!(await wait(PROBE_STEP_MS))) return finish(ERR_TOO_LONG);
		points.latency.push({
			kind: "idle",
			ms: Math.round((20 + 2 * wobble(i, 1.7)) * 100) / 100,
			at: elapsed,
		});
		emit();
	}

	phase = "loss";
	label = "Measuring packet loss";
	emit();
	if (!(await wait(LOSS_PAUSE_MS))) return finish(ERR_TOO_LONG);
	points.bursts.idle = { sent: 100, received: 100 };

	for (const dir of ["down", "up"] as const) {
		const sizes = dir === "down" ? DOWN_BYTES : UP_BYTES;
		const rate = dir === "down" ? 150e6 : 25e6;
		for (let i = 0; i < sizes.length; i += 1) {
			const bytes = sizes[i] as number;
			phase = dir === "down" ? "download" : "upload";
			label = progressLabel(dir, bytes);
			emit();
			if (!(await wait(SET_STEP_MS))) return finish(ERR_TOO_LONG);
			// the first requests are slower (the line has not opened up yet)
			const bps = Math.round(
				rate *
					(i < 4 ? 0.6 : 0.9) *
					(1 + 0.08 * wobble(i, dir === "down" ? 1.1 : 1.3)),
			);
			points.bandwidth.push({
				dir,
				bytes,
				bps,
				durationMs:
					Math.round(((8 * bytes * (1 + HEADER_FRACTION)) / bps) * 1e4) / 10,
				serverMs: 1.5,
				at: elapsed,
			});
			if (dir === "down") bytesDown += bytes;
			else bytesUp += bytes;
			// a latency probe next to every other request, higher than idle
			if (i % 2 === 1)
				points.latency.push({
					kind: dir,
					ms:
						Math.round(
							((dir === "down" ? 45 : 32) + 5 * wobble(i, 2.1)) * 100,
						) / 100,
					at: elapsed,
				});
			emit();
		}
	}
	points.bursts.loaded = { sent: 60, received: 60 };
	if (!(await wait(TAIL_MS))) return finish(ERR_TOO_LONG);
	return finish(null);
}
