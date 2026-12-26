import type { RawSystemFacts } from "@neo/host";
import {
	type ActivityEvent,
	type ActivityEventsInput,
	type ActivityHistoryInput,
	type ActivityLiveEvent,
	type ActivityPoint,
	type ActivitySeries,
	type ActivitySeriesInput,
	type ActivitySnapshot,
	type ActivitySources,
	type HardwareFacts,
	type HardwareLive,
	type HardwareSeries,
	type HardwareSeriesInput,
	type HostSample,
	NeoError,
	type SystemFacts,
} from "@neo/shared";
import type { Timers } from "../metrics/service.js";
import type { ActivityCollector } from "./collector.js";
import type { ActivityEvents } from "./events.js";
import type { HardwareCollector, HardwareRound } from "./hardware.js";
import type { MetricStore } from "./metric-store.js";
import type { ActivityStore } from "./store.js";
import { buildSystemFacts, diskRows } from "./system.js";

const LIVE_INTERVAL_MS = 5_000;
const IDLE_INTERVAL_MS = 30_000;
/** System facts are read at most this often by the sampler (a `systemctl` call is in them), and by a request this often. */
const FACTS_SAMPLER_MS = 30_000;
const FACTS_REQUEST_MS = 10_000;
/** The tables other parts of neo write (deploys, backups) are read this often. */
const POLL_MS = 60_000;
/** A hardware round that takes longer than this is given up on for the snapshot (the Activity round beside it goes on). */
const HARDWARE_TIMEOUT_MS = 4_000;
const HARDWARE_SLOW =
	"Reading the hardware is taking too long; the last reading is kept";

export interface ActivityServiceOptions {
	collector: ActivityCollector;
	store: ActivityStore;
	/** Absent for a second box: events are about the panel. */
	events?: ActivityEvents;
	/**
	 * A second box only: fetches what the round reads. "skip": nothing came, the round does not happen; "first": the first
	 * reading after a pause, which has no rates and is shown but not saved.
	 */
	beforeRound?: () => Promise<"ok" | "first" | "skip">;
	/** The newest host sample (`MetricsService.snapshot().latest`). */
	host: () => HostSample | null;
	facts: () => Promise<RawSystemFacts>;
	/** Called about once a minute to bring events out of tables the services write (see `pollRecords`). */
	poll?: (now: number) => void;
	/** The Hardware tab's collector and the table its series are saved in; without them there is no hardware round. */
	hardware?: { collector: HardwareCollector; store: MetricStore };
	/** How long a hardware round may take before the Activity round goes on without it (default 4 s). */
	hardwareTimeoutMs?: number;
	clock?: () => number;
	timers?: Timers;
	onError?: (error: unknown) => void;
}

/**
 * The Activity app's one service: samples every 5 s while a live view is subscribed and every 30 s otherwise, turns the round
 * into rows, saves them in tiers, and answers the history, system and events calls. A new subscriber gets the newest snapshot
 * first. A round that fails is reported and the next one runs on time.
 */
export class ActivityService {
	readonly #o: ActivityServiceOptions;
	readonly #clock: () => number;
	readonly #timers: Timers;
	readonly #onError: (error: unknown) => void;
	readonly #listeners = new Set<(event: ActivityLiveEvent) => void>();
	readonly #hardwareListeners = new Set<(live: HardwareLive) => void>();
	readonly #closeListeners = new Set<() => void>();
	#latest: ActivitySnapshot | null = null;
	#hardwareLatest: HardwareLive | null = null;
	#facts: RawSystemFacts | null = null;
	#factsAt = 0;
	#factsInFlight: Promise<RawSystemFacts | null> | null = null;
	#lastPoll = 0;
	#handle: unknown;
	#dueAt = 0;
	#sampling = false;
	/** A hardware round that has started and not ended: another one is not started beside it. */
	#hardwareRunning = false;
	#stopped = true;

	constructor(options: ActivityServiceOptions) {
		this.#o = options;
		this.#clock = options.clock ?? Date.now;
		this.#timers = options.timers ?? { setTimeout, clearTimeout };
		this.#onError = options.onError ?? ((error) => console.error(error));
	}

	/** The events registry other modules push into. */
	get events(): ActivityEvents {
		if (!this.#o.events) throw new NeoError("NOT_FOUND", "Not found");
		return this.#o.events;
	}

	/**
	 * Drops the newest readings, so that nobody is shown old numbers as live ones (a box went away). Who follows is told
	 * that there is no round.
	 */
	forget(): void {
		const shown = this.#latest !== null;
		this.#latest = null;
		this.#hardwareLatest = null;
		this.forgetFacts();
		if (!shown) return;
		for (const listener of this.#listeners) {
			try {
				listener({ kind: "snapshot", latest: null });
			} catch (error) {
				this.#onError(error);
			}
		}
	}

	/** Drops the System tab's facts: they could not be read, and the last ones must not stand in as new ones. */
	forgetFacts(): void {
		this.#facts = null;
		this.#factsAt = 0;
	}

	/** Calls `listener` when this service ends for good (its box was removed); returns the unsubscribe function. */
	onClose(listener: () => void): () => void {
		this.#closeListeners.add(listener);
		return () => {
			this.#closeListeners.delete(listener);
		};
	}

	/** Ends the service for good: no more rounds, and who follows it is told. */
	close(): void {
		this.stop();
		this.forget();
		for (const listener of this.#closeListeners) listener();
		this.#closeListeners.clear();
	}

	/** Begins sampling (the first round at once, so the second one has rates). */
	start(): void {
		this.#stopped = false;
		this.#arm(0);
	}

	stop(): void {
		this.#stopped = true;
		if (this.#handle !== undefined) this.#timers.clearTimeout(this.#handle);
		this.#handle = undefined;
	}

	/** Hardware subscribers (the Hardware tab; tests and the guard that nothing samples fast with nobody there). */
	get hardwareSubscriberCount(): number {
		return this.#hardwareListeners.size;
	}

	get subscriberCount(): number {
		return this.#listeners.size;
	}

	snapshot(): ActivitySnapshot | null {
		return this.#latest;
	}

	/** The newest hardware reading, without following it. */
	hardwareSnapshot(): HardwareLive | null {
		return this.#hardwareLatest;
	}

	/** Calls `listener` with the newest snapshot now, then with each new round. Returns the unsubscribe function. */
	subscribe(listener: (event: ActivityLiveEvent) => void): () => void {
		this.#listeners.add(listener);
		listener({ kind: "snapshot", latest: this.#latest });
		this.#arm(this.#latest ? LIVE_INTERVAL_MS : 0);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/**
	 * Calls `listener` with the newest hardware reading now (when there is one), then with each new round. A subscriber puts the
	 * sampler on the 5 s cadence like an Activity subscriber does. Returns the unsubscribe function.
	 */
	subscribeHardware(listener: (live: HardwareLive) => void): () => void {
		this.#hardwareListeners.add(listener);
		if (this.#hardwareLatest) {
			try {
				listener(this.#hardwareLatest);
			} catch (error) {
				this.#onError(error);
			}
		}
		this.#arm(this.#latest ? LIVE_INTERVAL_MS : 0);
		return () => {
			this.#hardwareListeners.delete(listener);
		};
	}

	/** Named hardware series over a range, from the saved history. */
	hardwareSeries(input: HardwareSeriesInput): HardwareSeries {
		return this.#hardware().store.series(input.names, input.range);
	}

	/** The Hardware tab's facts: the power profile, the CPU model and what each source said in the last round. */
	async hardwareFacts(): Promise<HardwareFacts> {
		return this.#hardware().collector.facts();
	}

	#hardware(): NonNullable<ActivityServiceOptions["hardware"]> {
		if (!this.#o.hardware) throw new NeoError("NOT_FOUND", "Not found");
		return this.#o.hardware;
	}

	history(input: ActivityHistoryInput): ActivityPoint[] {
		return this.#o.store.history(input.kind, input.key, input.range);
	}

	series(input: ActivitySeriesInput): ActivitySeries[] {
		return this.#o.store.series(input.kind, input.range);
	}

	listEvents(input: ActivityEventsInput): ActivityEvent[] {
		return this.#o.events?.list(input) ?? [];
	}

	/** The System tab's facts, at most 10 s old. */
	async system(): Promise<SystemFacts> {
		const raw = await this.#readFacts(FACTS_REQUEST_MS);
		if (!raw)
			throw new NeoError(
				"UNAVAILABLE",
				"The system numbers could not be read just now.",
			);
		return buildSystemFacts(raw, (mount) => this.#o.store.usedPoints(mount));
	}

	async #readFacts(maxAgeMs: number): Promise<RawSystemFacts | null> {
		if (this.#facts && this.#clock() - this.#factsAt < maxAgeMs)
			return this.#facts;
		this.#factsInFlight ??= this.#o
			.facts()
			.then(
				(raw) => {
					this.#facts = raw;
					this.#factsAt = this.#clock();
					return raw;
				},
				(error) => {
					this.#onError(error);
					// the last good reading stands in, so a hiccup is not an error page
					return this.#facts;
				},
			)
			.finally(() => {
				this.#factsInFlight = null;
			});
		return this.#factsInFlight;
	}

	/** Schedules a tick, keeping an earlier pending one. */
	#arm(delayMs: number): void {
		if (this.#sampling || this.#stopped) return;
		const dueAt = this.#clock() + delayMs;
		if (this.#handle !== undefined && this.#dueAt <= dueAt) return;
		if (this.#handle !== undefined) this.#timers.clearTimeout(this.#handle);
		this.#dueAt = dueAt;
		this.#handle = this.#timers.setTimeout(() => void this.#tick(), delayMs);
	}

	async #tick(): Promise<void> {
		this.#handle = undefined;
		this.#sampling = true;
		try {
			await this.#round();
		} catch (error) {
			this.#onError(error);
		} finally {
			this.#sampling = false;
			this.#arm(
				this.#listeners.size + this.#hardwareListeners.size > 0
					? LIVE_INTERVAL_MS
					: IDLE_INTERVAL_MS,
			);
		}
	}

	/**
	 * The hardware round, which can never fail or hold up the Activity round beside it. A round that is still running when
	 * the limit is reached (a stuck read) is answered with "slow" and left to end by itself; a new one is not started until it
	 * has, and its late result is dropped.
	 */
	async #hardwareRound(): Promise<HardwareRound | "slow" | null> {
		const hardware = this.#o.hardware;
		if (!hardware) return null;
		if (this.#hardwareRunning) return "slow";
		this.#hardwareRunning = true;
		const run = hardware.collector.round().then(
			(round) => round,
			(error: unknown) => {
				this.#onError(error);
				return null;
			},
		);
		void run.finally(() => {
			this.#hardwareRunning = false;
		});
		// a real timer: the injected ones are the sampler's own clock
		let limit: ReturnType<typeof setTimeout> | undefined;
		const slow = new Promise<"slow">((resolve) => {
			limit = setTimeout(
				() => resolve("slow"),
				this.#o.hardwareTimeoutMs ?? HARDWARE_TIMEOUT_MS,
			);
			limit.unref?.();
		});
		try {
			return await Promise.race([run, slow]);
		} finally {
			clearTimeout(limit);
		}
	}

	async #round(): Promise<void> {
		const reading = this.#o.beforeRound ? await this.#o.beforeRound() : "ok";
		if (reading === "skip" || (this.#o.beforeRound && this.#stopped)) return;
		// the two rounds read different files and run side by side; the hardware one never throws
		const [snapshot, hardware] = await Promise.all([
			this.#o.collector.collect(this.#o.host()),
			this.#hardwareRound(),
		]);
		const facts = await this.#readFacts(FACTS_SAMPLER_MS);
		const rows = facts ? [...snapshot.rows, ...diskRows(facts)] : snapshot.rows;
		const full: ActivitySnapshot = {
			...snapshot,
			rows,
			...(hardware
				? {
						sources: {
							...snapshot.sources,
							hardware:
								hardware === "slow"
									? { ok: false, reason: HARDWARE_SLOW }
									: summary(hardware),
						},
					}
				: {}),
		};
		this.#latest = full;
		if (hardware && hardware !== "slow") {
			this.#hardwareLatest = hardware.live;
			for (const listener of this.#hardwareListeners) {
				try {
					listener(hardware.live);
				} catch (error) {
					this.#onError(error);
				}
			}
		}
		for (const listener of this.#listeners) {
			try {
				listener({ kind: "delta", snapshot: full });
			} catch (error) {
				this.#onError(error);
			}
		}
		// Live subscribers are told first, so a database problem cannot stall them.
		// A first reading has no rates: saved, it would draw a dip to zero.
		const save = reading === "ok";
		try {
			if (save) this.#o.store.record(rows, snapshot.at);
		} catch (error) {
			this.#onError(error);
		}
		if (save && hardware && hardware !== "slow" && this.#o.hardware) {
			try {
				this.#o.hardware.store.record(hardware.values, snapshot.at);
			} catch (error) {
				this.#onError(error);
			}
		}
		const now = this.#clock();
		if (this.#o.poll && now - this.#lastPoll >= POLL_MS) {
			this.#lastPoll = now;
			try {
				this.#o.poll(now);
			} catch (error) {
				this.#onError(error);
			}
		}
	}
}

/** One line for the Activity snapshot: the hardware sources are fine when at least one answered (detail is in the facts). */
function summary(
	round: HardwareRound,
): NonNullable<ActivitySources["hardware"]> {
	const all = Object.values(round.sources);
	const ok = all.some((s) => s.ok);
	return {
		ok,
		reason: ok ? null : (all.find((s) => s.reason)?.reason ?? null),
	};
}
