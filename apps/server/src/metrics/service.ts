import type { MetricsDriver } from "@neo/host";
import type { HostSample } from "@neo/shared";
import { and, asc, eq, gte, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { metricSample } from "../db/schema.js";
import { RingBuffer } from "./ring.js";

export type HistoryRange = "1h" | "6h" | "24h" | "7d";

export type MetricsSnapshot = { kind: "snapshot"; latest: HostSample | null };
export type MetricsDelta = { kind: "delta"; sample: HostSample };
export type MetricsEvent = MetricsSnapshot | MetricsDelta;

export interface Timers {
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface MetricsServiceOptions {
	driver: MetricsDriver;
	/** Epoch ms, used only to schedule the next sample. */
	clock?: () => number;
	timers?: Timers;
	/** Called when a sample fails; sampling continues at the usual cadence. */
	onError?: (error: unknown) => void;
	/** Keeps history in metric_sample, so it survives a restart. Without it, history is memory only. */
	db?: Db;
}

const LIVE_INTERVAL_MS = 5_000;
const IDLE_INTERVAL_MS = 30_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** Each tier keeps span / step points, so its ring holds exactly its span at its step. */
const TIER_SHAPE = {
	fine: { spanMs: HOUR_MS, stepMs: 10_000 },
	medium: { spanMs: DAY_MS, stepMs: 60_000 },
	coarse: { spanMs: WEEK_MS, stepMs: 300_000 },
} as const;
type TierName = keyof typeof TIER_SHAPE;
const TIER_NAMES = Object.keys(TIER_SHAPE) as TierName[];

/** Which tier answers each range, and how far back it reaches. */
const RANGES: Record<HistoryRange, { tier: TierName; spanMs: number }> = {
	"1h": { tier: "fine", spanMs: HOUR_MS },
	"6h": { tier: "medium", spanMs: 6 * HOUR_MS },
	"24h": { tier: "medium", spanMs: DAY_MS },
	"7d": { tier: "coarse", spanMs: WEEK_MS },
};

interface Tier {
	stepMs: number;
	lastAt: number | undefined;
	ring: RingBuffer<HostSample>;
}

function newTier(shape: { spanMs: number; stepMs: number }): Tier {
	return {
		stepMs: shape.stepMs,
		lastAt: undefined,
		ring: new RingBuffer<HostSample>(shape.spanMs / shape.stepMs),
	};
}

/**
 * Samples the host on a timer (5 s while a subscriber exists, 30 s otherwise),
 * keeps downsampled history, and fans each sample out to subscribers. A new
 * subscriber always gets a snapshot first.
 */
export class MetricsService {
	readonly #driver: MetricsDriver;
	readonly #clock: () => number;
	readonly #timers: Timers;
	readonly #onError: (error: unknown) => void;
	readonly #db: Db | undefined;
	readonly #listeners = new Set<(event: MetricsEvent) => void>();
	readonly #tiers: Record<TierName, Tier> = {
		fine: newTier(TIER_SHAPE.fine),
		medium: newTier(TIER_SHAPE.medium),
		coarse: newTier(TIER_SHAPE.coarse),
	};
	#latest: HostSample | null = null;
	#handle: unknown;
	#dueAt = 0;
	#sampling = false;
	#stopped = false;

	constructor(options: MetricsServiceOptions) {
		this.#driver = options.driver;
		this.#clock = options.clock ?? Date.now;
		this.#timers = options.timers ?? { setTimeout, clearTimeout };
		this.#onError = options.onError ?? ((error) => console.error(error));
		this.#db = options.db;
		if (this.#db) this.#restore(this.#db);
	}

	/** Begin idle sampling (30 s until a subscriber arrives). */
	start(): void {
		this.#stopped = false;
		this.#arm(0);
	}

	stop(): void {
		this.#stopped = true;
		if (this.#handle !== undefined) this.#timers.clearTimeout(this.#handle);
		this.#handle = undefined;
	}

	get subscriberCount(): number {
		return this.#listeners.size;
	}

	snapshot(): MetricsSnapshot {
		return { kind: "snapshot", latest: this.#latest };
	}

	/** Calls `listener` with a snapshot now, then with each new sample. Returns the unsubscribe function. */
	subscribe(listener: (event: MetricsEvent) => void): () => void {
		this.#listeners.add(listener);
		listener(this.snapshot());
		this.#arm(this.#latest ? LIVE_INTERVAL_MS : 0);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/** Oldest first, at the resolution of the tier that answers the range. */
	history(range: HistoryRange): HostSample[] {
		const { tier, spanMs } = RANGES[range];
		// Before the first live sample (after a restart) the newest stored point stands in.
		const newest = this.#latest?.timestamp ?? this.#tiers[tier].lastAt;
		if (newest === undefined) return [];
		const since = newest - spanMs;
		return this.#tiers[tier].ring
			.toArray()
			.filter((sample) => sample.timestamp >= since);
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
			this.#record(await this.#driver.sample());
		} catch (error) {
			this.#onError(error);
		} finally {
			this.#sampling = false;
			this.#arm(this.#listeners.size > 0 ? LIVE_INTERVAL_MS : IDLE_INTERVAL_MS);
		}
	}

	#record(sample: HostSample): void {
		this.#latest = sample;
		const kept: TierName[] = [];
		for (const name of TIER_NAMES) {
			const tier = this.#tiers[name];
			if (tier.lastAt !== undefined && sample.timestamp < tier.lastAt) {
				this.#rewind(name, sample.timestamp);
			}
			if (
				tier.lastAt === undefined ||
				sample.timestamp - tier.lastAt >= tier.stepMs
			) {
				tier.ring.push(sample);
				tier.lastAt = sample.timestamp;
				kept.push(name);
			}
		}
		for (const listener of this.#listeners) {
			listener({ kind: "delta", sample });
		}
		// Live subscribers are notified first, so a database error cannot stall them.
		for (const name of kept) this.#store(name, sample);
	}

	/** Refills each tier from its stored rows, oldest first, so history survives a restart. */
	#restore(db: Db): void {
		for (const name of TIER_NAMES) {
			const tier = this.#tiers[name];
			const rows = db
				.select({ ts: metricSample.ts, value: metricSample.value })
				.from(metricSample)
				.where(eq(metricSample.kind, name))
				.orderBy(asc(metricSample.ts))
				.all();
			for (const row of rows) tier.ring.push(row.value as HostSample);
			tier.lastAt = rows.at(-1)?.ts;
		}
	}

	#store(name: TierName, sample: HostSample): void {
		if (!this.#db) return;
		this.#db
			.insert(metricSample)
			.values({ ts: sample.timestamp, kind: name, value: sample })
			.run();
		this.#db
			.delete(metricSample)
			.where(
				and(
					eq(metricSample.kind, name),
					lt(metricSample.ts, sample.timestamp - TIER_SHAPE[name].spanMs),
				),
			)
			.run();
	}

	/**
	 * The wall clock stepped back (NTP). Points at or after `timestamp` belong to a
	 * timeline that is gone, so they are dropped and the tier starts again from here.
	 */
	#rewind(name: TierName, timestamp: number): void {
		const tier = this.#tiers[name];
		const kept = tier.ring
			.toArray()
			.filter((sample) => sample.timestamp < timestamp);
		tier.ring = new RingBuffer<HostSample>(tier.ring.capacity);
		for (const sample of kept) tier.ring.push(sample);
		tier.lastAt = undefined;
		this.#db
			?.delete(metricSample)
			.where(and(eq(metricSample.kind, name), gte(metricSample.ts, timestamp)))
			.run();
	}
}
