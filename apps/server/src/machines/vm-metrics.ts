import type { DomainStats, VmDriver } from "@neo/host";
import type { VmStatsPoint, VmStatsRange } from "@neo/shared";
import { and, eq, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { vmMetricSample } from "../db/schema.js";
import { RingBuffer } from "../metrics/ring.js";
import type { Timers } from "../metrics/service.js";

const LIVE_INTERVAL_MS = 5_000;
const IDLE_INTERVAL_MS = 30_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** libvirt's state number of a shut-off domain: its counters are stale. */
const SHUTOFF = 5;
const NOSTATE = 0;

const TIER_SHAPE = {
	fine: { spanMs: HOUR_MS, stepMs: 10_000 },
	medium: { spanMs: DAY_MS, stepMs: 60_000 },
	coarse: { spanMs: WEEK_MS, stepMs: 300_000 },
} as const;
type TierName = keyof typeof TIER_SHAPE;
const TIER_NAMES = Object.keys(TIER_SHAPE) as TierName[];

const RANGES: Record<VmStatsRange, { tier: TierName; spanMs: number }> = {
	"1h": { tier: "fine", spanMs: HOUR_MS },
	"6h": { tier: "medium", spanMs: 6 * HOUR_MS },
	"24h": { tier: "medium", spanMs: DAY_MS },
	"7d": { tier: "coarse", spanMs: WEEK_MS },
};

interface Tier {
	lastAt: number | undefined;
	ring: RingBuffer<VmStatsPoint>;
}

interface Series {
	prev: DomainStats | null;
	latest: VmStatsPoint | null;
	tiers: Record<TierName, Tier>;
	listeners: Set<(point: VmStatsPoint) => void>;
	/** When libvirt last listed the machine (a stopped one counts); a week without it and the machine is gone. */
	listedAt: number;
}

const newSeries = (now: number): Series => ({
	prev: null,
	latest: null,
	tiers: Object.fromEntries(
		TIER_NAMES.map((name) => [
			name,
			{
				lastAt: undefined,
				ring: new RingBuffer<VmStatsPoint>(
					TIER_SHAPE[name].spanMs / TIER_SHAPE[name].stepMs,
				),
			},
		]),
	) as Record<TierName, Tier>,
	listeners: new Set(),
	listedAt: now,
});

/** Bytes per second between two counter readings. A counter that went backwards (a restart) is 0, never negative. */
const perSecond = (before: number, after: number, seconds: number): number =>
	seconds > 0 && after >= before ? (after - before) / seconds : 0;

/** The point between two samples of one domain (L12), or null when no time passed. */
export function pointBetween(
	prev: DomainStats,
	next: DomainStats,
): VmStatsPoint | null {
	const seconds = (next.at - prev.at) / 1000;
	if (!(seconds > 0)) return null;
	const cpuDelta = next.cpuTimeNs - prev.cpuTimeNs;
	const cpu =
		cpuDelta > 0 && next.vcpus > 0
			? Math.min(100, (cpuDelta / (seconds * next.vcpus * 1e9)) * 100)
			: 0;
	const memory =
		next.balloonAvailableKiB !== null && next.balloonUnusedKiB !== null
			? Math.max(0, (next.balloonAvailableKiB - next.balloonUnusedKiB) / 1024)
			: null;
	return {
		at: next.at,
		cpuPercent: cpu,
		memoryUsedMiB: memory,
		diskReadBps: perSecond(prev.blockRdBytes, next.blockRdBytes, seconds),
		diskWriteBps: perSecond(prev.blockWrBytes, next.blockWrBytes, seconds),
		netRxBps: perSecond(prev.netRxBytes, next.netRxBytes, seconds),
		netTxBps: perSecond(prev.netTxBytes, next.netTxBytes, seconds),
	};
}

export interface VmMetricsOptions {
	driver: Pick<VmDriver, "stats">;
	clock?: () => number;
	timers?: Timers;
	onError?: (error: unknown) => void;
	/** Where the tiers are kept between runs (`vm_metric_sample`); without it the history lives in memory only. */
	db?: Db;
}

/** A row of `vm_metric_sample` about to be written. */
interface Row {
	uuid: string;
	tier: TierName;
	ts: number;
	point: VmStatsPoint;
}

const isBusy = (error: unknown): boolean =>
	String((error as { code?: unknown } | null)?.code ?? "").startsWith(
		"SQLITE_BUSY",
	);

/**
 * Samples all machines with one `stats()` call (5 s while a `statsLive` subscriber exists, 30 s otherwise), turns
 * consecutive samples into points and keeps downsampled history (1 h at 10 s, 24 h at 1 min, 7 d at 5 min) in
 * memory and, with a database, in `vm_metric_sample`: every new tier point of a round is written in one transaction
 * together with the deletion of rows older than their tier, and a new service refills its rings from the table. A
 * write that finds the database busy is skipped and counted, never waited for. A stopped machine has no point.
 */
export class VmMetricsService {
	private readonly driver: Pick<VmDriver, "stats">;
	private readonly clock: () => number;
	private readonly timers: Timers;
	private readonly onError: (error: unknown) => void;
	private readonly sampleListeners = new Set<(uuids: string[]) => void>();
	private readonly series = new Map<string, Series>();
	private subscribers = 0;
	private handle: unknown;
	private dueAt = 0;
	private sampling = false;
	private stopped = true;

	private readonly db: Db | undefined;
	private skipped = 0;

	constructor(opts: VmMetricsOptions) {
		this.driver = opts.driver;
		this.clock = opts.clock ?? Date.now;
		this.timers = opts.timers ?? { setTimeout, clearTimeout };
		this.onError = opts.onError ?? ((error) => console.error(error));
		this.db = opts.db;
		if (this.db) this.restore(this.db);
	}

	/** How many rounds were not written because the database was busy. */
	get skippedWrites(): number {
		return this.skipped;
	}

	/**
	 * The machine was deleted: its history is of no use to anyone (and a machine made again with the same UUID must not
	 * inherit it). A busy database leaves the rows to expire with their tier.
	 */
	forget(uuid: string): void {
		this.series.delete(uuid);
		this.write(() => {
			this.db
				?.delete(vmMetricSample)
				.where(eq(vmMetricSample.uuid, uuid))
				.run();
		});
	}

	/** Refills each machine's rings from the table (newest rows up to the ring size, oldest first) and drops stale rows. */
	private restore(db: Db): void {
		try {
			const now = this.clock();
			for (const name of TIER_NAMES) {
				const { spanMs } = TIER_SHAPE[name];
				db.delete(vmMetricSample)
					.where(
						and(
							eq(vmMetricSample.tier, name),
							lt(vmMetricSample.ts, now - spanMs),
						),
					)
					.run();
				// rowid is the order the points were taken in, which is the order of the ring even if the clock stepped back
				const rows = db
					.select({
						uuid: vmMetricSample.uuid,
						ts: vmMetricSample.ts,
						point: vmMetricSample.point,
					})
					.from(vmMetricSample)
					.where(eq(vmMetricSample.tier, name))
					.orderBy(sql`rowid`)
					.all();
				for (const row of rows) {
					const s = this.series.get(row.uuid) ?? this.add(row.uuid);
					const tier = s.tiers[name];
					tier.ring.push(row.point as VmStatsPoint);
					tier.lastAt = row.ts;
				}
			}
		} catch (error) {
			this.onError(error);
		}
	}

	/**
	 * Runs one database change without waiting for a busy database: better-sqlite3 blocks the whole process for
	 * `busy_timeout` (5 s), which the sampler must never do. The timeout is put back before anything else runs.
	 */
	private write(change: () => void): void {
		const db = this.db;
		if (!db) return;
		const client = db.$client;
		const timeout = client.pragma("busy_timeout", { simple: true });
		client.pragma("busy_timeout = 0");
		try {
			change();
		} catch (error) {
			if (isBusy(error)) this.skipped++;
			else this.onError(error);
		} finally {
			client.pragma(`busy_timeout = ${Number(timeout)}`);
		}
	}

	/** One transaction for the round: the new rows, and every row older than its tier goes. */
	private persist(rows: Row[]): void {
		const db = this.db;
		if (!db || rows.length === 0) return;
		const now = this.clock();
		this.write(() => {
			db.transaction(
				(tx) => {
					tx.insert(vmMetricSample)
						.values(
							rows.map((r) => ({
								uuid: r.uuid,
								tier: r.tier,
								ts: r.ts,
								point: r.point,
							})),
						)
						.run();
					for (const name of TIER_NAMES)
						tx.delete(vmMetricSample)
							.where(
								and(
									eq(vmMetricSample.tier, name),
									lt(vmMetricSample.ts, now - TIER_SHAPE[name].spanMs),
								),
							)
							.run();
				},
				{ behavior: "immediate" },
			);
		});
	}

	start(): void {
		this.stopped = false;
		this.arm(0);
	}

	stop(): void {
		this.stopped = true;
		if (this.handle !== undefined) this.timers.clearTimeout(this.handle);
		this.handle = undefined;
	}

	get subscriberCount(): number {
		return this.subscribers;
	}

	/** Calls `cb` after each sample with the machines whose current numbers changed (a new point, or gone). */
	onSample(cb: (uuids: string[]) => void): () => void {
		this.sampleListeners.add(cb);
		return () => {
			this.sampleListeners.delete(cb);
		};
	}

	/** The newest point of a running machine; null for a stopped or unknown one. */
	latest(uuid: string): VmStatsPoint | null {
		return this.series.get(uuid)?.latest ?? null;
	}

	/** Oldest first, at the resolution of the tier that answers the range. */
	history(uuid: string, range: VmStatsRange): VmStatsPoint[] {
		const s = this.series.get(uuid);
		if (!s) return [];
		const { tier, spanMs } = RANGES[range];
		const newest = s.tiers[tier].lastAt;
		if (newest === undefined) return [];
		return s.tiers[tier].ring.toArray().filter((p) => p.at >= newest - spanMs);
	}

	/** Calls `cb` with each new point of the machine. The first subscriber speeds the sampling up to 5 s. */
	subscribe(uuid: string, cb: (point: VmStatsPoint) => void): () => void {
		const s = this.series.get(uuid) ?? this.add(uuid);
		s.listeners.add(cb);
		this.subscribers++;
		this.arm(LIVE_INTERVAL_MS);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			s.listeners.delete(cb);
			this.subscribers--;
		};
	}

	private add(uuid: string): Series {
		const s = newSeries(this.clock());
		this.series.set(uuid, s);
		return s;
	}

	/** Schedules a tick, keeping an earlier pending one. */
	private arm(delayMs: number): void {
		if (this.sampling || this.stopped) return;
		const dueAt = this.clock() + delayMs;
		if (this.handle !== undefined && this.dueAt <= dueAt) return;
		if (this.handle !== undefined) this.timers.clearTimeout(this.handle);
		this.dueAt = dueAt;
		this.handle = this.timers.setTimeout(() => void this.tick(), delayMs);
	}

	private async tick(): Promise<void> {
		this.handle = undefined;
		this.sampling = true;
		try {
			this.record(await this.driver.stats());
		} catch (error) {
			this.onError(error);
		} finally {
			this.sampling = false;
			this.arm(this.subscribers > 0 ? LIVE_INTERVAL_MS : IDLE_INTERVAL_MS);
		}
	}

	private record(stats: DomainStats[]): void {
		const changed: string[] = [];
		const active = new Set<string>();
		const listed = new Set<string>();
		const rows: Row[] = [];
		const now = this.clock();
		for (const next of stats) {
			listed.add(next.uuid);
			if (next.state === SHUTOFF || next.state === NOSTATE) {
				// still defined: not a machine that is gone
				const known = this.series.get(next.uuid);
				if (known) known.listedAt = now;
				continue;
			}
			active.add(next.uuid);
			const s = this.series.get(next.uuid) ?? this.add(next.uuid);
			s.listedAt = now;
			const prev = s.prev;
			s.prev = next;
			if (!prev) continue;
			const point = pointBetween(prev, next);
			if (!point) continue;
			s.latest = point;
			for (const name of TIER_NAMES) {
				const tier = s.tiers[name];
				if (
					tier.lastAt === undefined ||
					point.at < tier.lastAt ||
					point.at - tier.lastAt >= TIER_SHAPE[name].stepMs
				) {
					tier.ring.push(point);
					tier.lastAt = point.at;
					rows.push({ uuid: next.uuid, tier: name, ts: point.at, point });
				}
			}
			changed.push(next.uuid);
			for (const cb of [...s.listeners]) {
				try {
					cb(point);
				} catch (error) {
					this.onError(error);
				}
			}
		}
		// A machine that is not running any more keeps its history but has no current numbers.
		for (const [uuid, s] of this.series) {
			if (active.has(uuid) || (s.prev === null && s.latest === null)) continue;
			s.prev = null;
			s.latest = null;
			changed.push(uuid);
		}
		this.persist(rows);
		// A machine libvirt has not listed for a week is gone: its history leaves memory (its rows leave with their tier).
		for (const [uuid, s] of this.series)
			if (
				!listed.has(uuid) &&
				s.listeners.size === 0 &&
				now - s.listedAt >= WEEK_MS
			)
				this.series.delete(uuid);
		if (changed.length > 0)
			for (const cb of [...this.sampleListeners]) {
				try {
					cb(changed);
				} catch (error) {
					this.onError(error);
				}
			}
	}
}
