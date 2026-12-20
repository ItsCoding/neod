import {
	NeoError,
	type SpeedtestLive,
	type SpeedtestRange,
	type SpeedtestRun,
	type SpeedtestSettings,
	type SpeedtestState,
	type SpeedtestTrigger,
} from "@neo/shared";
import type { EngineDeps, EngineResult } from "./engine.js";
import type { Colo } from "./locations.js";
import { nextRunAt } from "./stats.js";
import { INTERRUPTED, type SpeedtestStore } from "./store.js";

// The speed test service: the schedule, one run at a time, the rate limit of manual runs and the live state of a run. A run is a
// row in the store from its start on; the engine fills it in when it ends. Nothing here retries: the next slot is the retry.

export const TICK_MS = 30_000;
export const RUN_LIMIT_MS = 180_000;
export const MANUAL_MIN_GAP_MS = 60_000;
const DAY = 86_400_000;

export const ERR_UNEXPECTED = "The test stopped unexpectedly";
export const ERR_OFFLINE = "No internet connection";
export const MSG_WAIT = "Wait a minute before the next test";

export type EngineRun = (
	deps: Pick<EngineDeps, "signal" | "onProgress">,
) => Promise<EngineResult>;

export interface SpeedtestServiceDeps {
	store: SpeedtestStore;
	clock: () => number;
	engine: EngineRun;
	colo: (iata: string) => Promise<Colo | null>;
	/** The connectivity monitor's internet state; undefined when there is no monitor. */
	internet: () => "up" | "down" | "unknown" | undefined;
	/** The catch-up gate: false for the first minutes after neo started. */
	gate: () => boolean;
	setTimer?: typeof setInterval;
	clearTimer?: typeof clearInterval;
	onError: (what: string, e: unknown) => void;
	newId: () => string;
}

interface Running {
	id: string;
	controller: AbortController;
	live: SpeedtestLive;
	stopped: boolean;
	done: Promise<void>;
}

export class SpeedtestService {
	private timer: ReturnType<typeof setInterval> | undefined;
	private running: Running | null = null;
	private lastManualAt: number | null = null;
	private lastPruneAt = 0;

	constructor(private readonly d: SpeedtestServiceDeps) {}

	// ---- life cycle ----

	/** Closes a run that neo's stop cut off, prunes, and starts the timer. */
	start(): void {
		if (this.timer) return;
		const now = this.d.clock();
		this.guard("speedtest start", () => {
			this.d.store.closeInterrupted(now);
			this.d.store.prune(now);
		});
		this.lastPruneAt = now;
		this.timer = (this.d.setTimer ?? setInterval)(() => {
			void this.tick().catch((e) => this.d.onError("speedtest tick", e));
		}, TICK_MS);
		this.timer.unref?.();
	}

	/** Stops the timer and ends a run that goes on: it is stored as failed, at once, so a closing database still has it. */
	stop(): void {
		if (this.timer) (this.d.clearTimer ?? clearInterval)(this.timer);
		this.timer = undefined;
		const run = this.running;
		if (!run) return;
		run.stopped = true;
		this.guard("speedtest stop", () =>
			this.d.store.update(run.id, {
				status: "failed",
				error: INTERRUPTED,
				finishedAt: this.d.clock(),
			}),
		);
		run.controller.abort();
	}

	private guard(what: string, fn: () => void): void {
		try {
			fn();
		} catch (e) {
			this.d.onError(what, e);
		}
	}

	// ---- schedule ----

	/** Prunes once a day and starts a scheduled run when one is due. Resolves when the run it started has ended. */
	async tick(): Promise<void> {
		const now = this.d.clock();
		if (now - this.lastPruneAt >= DAY) {
			this.lastPruneAt = now;
			this.guard("speedtest prune", () => this.d.store.prune(now));
		}
		if (this.running || !this.d.gate()) return;
		const due = nextRunAt(
			this.d.store.lastStartedAt(),
			this.d.store.settings().intervalMinutes,
			now,
		);
		if (due === null || due > now) return;
		// A slot that came due while neo was stopped runs once: the next one counts from this start.
		await this.begin("schedule")?.done;
	}

	// ---- runs ----

	/**
	 * Starts a manual run, or returns the run that is going (`started` false). Manual starts need a minute between them; a start
	 * that fails (the store is not writable) does not use up the minute.
	 */
	runNow(): { runId: string; started: boolean } {
		if (this.running) return { runId: this.running.id, started: false };
		const now = this.d.clock();
		if (
			this.lastManualAt !== null &&
			now - this.lastManualAt < MANUAL_MIN_GAP_MS
		)
			throw new NeoError("UNAVAILABLE", MSG_WAIT);
		const run = this.begin("manual");
		if (!run) throw new NeoError("INTERNAL", "The test was not started");
		this.lastManualAt = now;
		return { runId: run.id, started: true };
	}

	private begin(trigger: SpeedtestTrigger): Running | null {
		const startedAt = this.d.clock();
		const id = this.d.newId();
		if (trigger === "schedule" && this.d.internet() === "down") {
			this.d.store.insert(
				blankRun(id, startedAt, trigger, "skipped", ERR_OFFLINE, startedAt),
			);
			return null;
		}
		// While it runs the row says `failed` without a finish time; `finished_at` is what tells a running row from a failed one.
		this.d.store.insert(blankRun(id, startedAt, trigger, "failed", null, null));
		const controller = new AbortController();
		const run: Running = {
			id,
			controller,
			stopped: false,
			live: {
				runId: id,
				phase: "latency",
				startedAt,
				bytesDown: 0,
				bytesUp: 0,
				points: {
					bandwidth: [],
					latency: [],
					bursts: { idle: null, loaded: null },
				},
				label: "Measuring latency",
			},
			done: Promise.resolve(),
		};
		this.running = run;
		run.done = this.execute(run);
		return run;
	}

	private async execute(run: Running): Promise<void> {
		const signal = AbortSignal.any([
			run.controller.signal,
			AbortSignal.timeout(RUN_LIMIT_MS),
		]);
		try {
			let result: EngineResult | null = null;
			try {
				result = await this.d.engine({
					signal,
					onProgress: (live) => {
						if (!run.stopped) run.live = { ...run.live, ...live };
					},
				});
			} catch (e) {
				this.d.onError("speedtest run", e);
			}
			if (run.stopped) return;
			const finishedAt = this.d.clock();
			if (!result) {
				this.d.store.update(run.id, {
					status: "failed",
					error: ERR_UNEXPECTED,
					finishedAt,
				});
				return;
			}
			let place: Pick<SpeedtestRun, "coloCity" | "coloLat" | "coloLon"> = {
				coloCity: null,
				coloLat: null,
				coloLon: null,
			};
			if (result.colo) {
				try {
					const colo = await this.d.colo(result.colo);
					if (colo)
						place = {
							coloCity: colo.city,
							coloLat: colo.lat,
							coloLon: colo.lon,
						};
				} catch (e) {
					this.d.onError("speedtest locations", e);
				}
			}
			if (run.stopped) return;
			this.d.store.update(run.id, { ...result, ...place, finishedAt });
		} catch (e) {
			this.d.onError("speedtest store", e);
		} finally {
			if (this.running === run) this.running = null;
		}
	}

	// ---- reading ----

	state(): SpeedtestState {
		const now = this.d.clock();
		const last = this.d.store.lastStartedAt();
		return {
			running: this.running?.live ?? null,
			nextRunAt: nextRunAt(last, this.d.store.settings().intervalMinutes, now),
			lastRunAt: last,
		};
	}

	latest(): SpeedtestRun | null {
		return this.d.store.latest();
	}

	get(id: string): SpeedtestRun | null {
		return this.d.store.get(id);
	}

	history(range: SpeedtestRange) {
		return this.d.store.history(range, this.d.clock());
	}

	settings(): SpeedtestSettings {
		return this.d.store.settings();
	}

	setSettings(next: SpeedtestSettings): SpeedtestSettings {
		return this.d.store.setSettings(next);
	}
}

function blankRun(
	id: string,
	startedAt: number,
	trigger: SpeedtestTrigger,
	status: SpeedtestRun["status"],
	error: string | null,
	finishedAt: number | null,
): SpeedtestRun {
	return {
		id,
		startedAt,
		finishedAt,
		trigger,
		status,
		error,
		downBps: null,
		upBps: null,
		latencyMs: null,
		jitterMs: null,
		latencyDownMs: null,
		jitterDownMs: null,
		latencyUpMs: null,
		jitterUpMs: null,
		loss: null,
		lossReason: null,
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
}
