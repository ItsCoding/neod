import {
	addToHistogram,
	emptyHistogram,
	type HistoryPoint,
	type HistoryRange,
	histogramIndex,
	type OutageRecord,
	percentileOf,
} from "@neo/shared";
import {
	and,
	asc,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	lt,
	sql,
} from "drizzle-orm";
import type { Db } from "../db/open.js";
import { connectivityOutage, connectivityResult } from "../db/schema.js";

// Persistence of what the monitor saw: probe results in 5 minute buckets (with a latency histogram so percentiles merge over
// any range) and outage records. Both are pruned by age and by a hard row cap; an open outage is never pruned.

export const BUCKET_MS = 5 * 60_000;
const DAY = 24 * 3_600_000;
export const RESULT_RETENTION_MS = 30 * DAY;
export const OUTAGE_RETENTION_MS = 90 * DAY;
export const RESULT_ROW_CAP = 400_000;
export const OUTAGE_ROW_CAP = 2000;
/** The newest points of every target are also kept in memory, for the live chart of the last hour. */
const RAW_MAX_POINTS = 720;
const RAW_MAX_AGE_MS = 3_600_000;

interface Bucket {
	ts: number;
	ok: number;
	fail: number;
	latSum: number;
	latMax: number | null;
	hist: number[];
	dirty: boolean;
}

export interface RawPoint {
	t: number;
	ok: boolean;
	latencyMs: number | null;
}

export interface WindowStats {
	ok: number;
	fail: number;
	/** Share of probes that answered; null without probes. */
	okRatio: number | null;
	p50Ms: number | null;
	p95Ms: number | null;
}

const bucketStart = (at: number) => Math.floor(at / BUCKET_MS) * BUCKET_MS;

/** How many 5 minute buckets one chart point of a range merges. */
const MERGE: Record<
	Exclude<HistoryRange, "1h">,
	{ windowMs: number; every: number }
> = {
	"24h": { windowMs: DAY, every: 1 },
	"7d": { windowMs: 7 * DAY, every: 6 },
	"30d": { windowMs: 30 * DAY, every: 24 },
};

const isBusy = (error: unknown): boolean =>
	String((error as { code?: unknown } | null)?.code ?? "").startsWith(
		"SQLITE_BUSY",
	);

/**
 * Runs one database change without waiting for a busy database: better-sqlite3 blocks the whole process for `busy_timeout`
 * (5 s), which the monitor must never do. Returns whether the change was made; any error but "busy" is thrown. The timeout is
 * put back before anything else runs. (The Activity lane's store does the same.)
 */
export function writeUnlessBusy(db: Db, change: () => void): boolean {
	const client = db.$client;
	const timeout = client.pragma("busy_timeout", { simple: true });
	client.pragma("busy_timeout = 0");
	try {
		change();
		return true;
	} catch (error) {
		if (isBusy(error)) return false;
		throw error;
	} finally {
		client.pragma(`busy_timeout = ${Number(timeout)}`);
	}
}

/** Finished buckets that could not be written yet (a busy database) are kept at most this many. */
const FINISHED_MAX = 2000;
/** Outage changes waiting for a busy database; far more than a day of flapping makes. */
const OUTAGE_QUEUE_MAX = 500;

interface BucketRow {
	bucketTs: number;
	ok: number;
	fail: number;
	latMax: number | null;
	hist: unknown;
}

export class ResultStore {
	/** The bucket of the window each target is in now. */
	private readonly buckets = new Map<string, Bucket>();
	/** Buckets of finished windows that are not written yet; they go out with the next flush. */
	private finished: { id: string; b: Bucket }[] = [];
	private readonly raw = new Map<string, RawPoint[]>();
	/** Flushes that found the database busy (the buckets stay in memory and go out with the next one). */
	skipped = 0;

	constructor(
		private readonly db: Db,
		private readonly rowCap = RESULT_ROW_CAP,
	) {}

	/** Adds one probe result. A failed probe counts as a failure and has no latency. */
	record(
		targetId: string,
		at: number,
		answered: boolean,
		latencyMs: number | null,
	): void {
		const ts = bucketStart(at);
		let bucket = this.buckets.get(targetId);
		if (bucket && bucket.ts !== ts) {
			// The bucket of the last five minutes is complete: the next flush writes it; the next window starts.
			if (bucket.dirty) {
				this.finished.push({ id: targetId, b: bucket });
				if (this.finished.length > FINISHED_MAX)
					this.finished = this.finished.slice(-FINISHED_MAX);
			}
			bucket = undefined;
		}
		if (!bucket) {
			bucket = this.load(targetId, ts) ?? {
				ts,
				ok: 0,
				fail: 0,
				latSum: 0,
				latMax: null,
				hist: emptyHistogram(),
				dirty: false,
			};
			this.buckets.set(targetId, bucket);
		}
		if (answered) {
			bucket.ok += 1;
			if (latencyMs !== null) {
				bucket.latSum += latencyMs;
				bucket.latMax = Math.max(bucket.latMax ?? 0, latencyMs);
				const index = histogramIndex(latencyMs);
				bucket.hist[index] = (bucket.hist[index] ?? 0) + 1;
			}
		} else bucket.fail += 1;
		bucket.dirty = true;
		const ring = this.raw.get(targetId) ?? [];
		ring.push({ t: at, ok: answered, latencyMs });
		while (
			ring.length > RAW_MAX_POINTS ||
			(ring[0] && at - ring[0].t > RAW_MAX_AGE_MS)
		)
			ring.shift();
		this.raw.set(targetId, ring);
	}

	private load(targetId: string, ts: number): Bucket | null {
		const row = this.db
			.select()
			.from(connectivityResult)
			.where(
				and(
					eq(connectivityResult.targetId, targetId),
					eq(connectivityResult.bucketTs, ts),
				),
			)
			.get();
		if (!row) return null;
		return {
			ts,
			ok: row.ok,
			fail: row.fail,
			latSum: row.latSum,
			latMax: row.latMax,
			hist: this.histOf(row.hist),
			dirty: false,
		};
	}

	private histOf(value: unknown): number[] {
		const hist = emptyHistogram();
		if (Array.isArray(value))
			value.forEach((n, i) => {
				if (i < hist.length && typeof n === "number" && n >= 0) hist[i] = n;
			});
		return hist;
	}

	private writeBucket(targetId: string, b: Bucket): void {
		if (!b.dirty) return;
		this.db
			.insert(connectivityResult)
			.values({
				targetId,
				bucketTs: b.ts,
				ok: b.ok,
				fail: b.fail,
				latSum: b.latSum,
				latMax: b.latMax,
				hist: b.hist,
			})
			.onConflictDoUpdate({
				target: [connectivityResult.targetId, connectivityResult.bucketTs],
				set: {
					ok: b.ok,
					fail: b.fail,
					latSum: b.latSum,
					latMax: b.latMax,
					hist: b.hist,
				},
			})
			.run();
		b.dirty = false;
	}

	/**
	 * Writes the finished buckets and every open bucket that changed, in one transaction. Called by the minute timer and at
	 * shutdown, never by a read. A busy database skips the round (nothing is lost: the buckets stay in memory); returns whether
	 * it wrote.
	 */
	flush(wait = false): boolean {
		const finished = this.finished;
		const write = () =>
			this.db.transaction(() => {
				for (const { id, b } of finished) this.writeBucket(id, b);
				for (const [id, b] of this.buckets) this.writeBucket(id, b);
			});
		// at shutdown (`wait`) the database may take its time: nothing runs after this anyway
		const wrote = wait
			? (write(), true)
			: writeUnlessBusy(this.db, () => void write());
		if (!wrote) {
			this.skipped += 1;
			// a rolled-back transaction leaves the in-memory flags wrong: everything is written again next time
			for (const { b } of finished) b.dirty = true;
			for (const b of this.buckets.values()) b.dirty = true;
			return false;
		}
		this.finished = this.finished.filter((f) => !finished.includes(f));
		return true;
	}

	/** Forgets a target: its stored buckets and its live points. */
	forget(targetId: string): void {
		this.buckets.delete(targetId);
		this.finished = this.finished.filter((f) => f.id !== targetId);
		this.raw.delete(targetId);
		this.db
			.delete(connectivityResult)
			.where(eq(connectivityResult.targetId, targetId))
			.run();
	}

	rawPoints(targetId: string): RawPoint[] {
		return [...(this.raw.get(targetId) ?? [])];
	}

	/**
	 * The buckets of a target that are in memory (finished but not written, and the open one): they are the newest and complete
	 * (the open one was loaded with what the database had), so they replace whatever the database holds from their first window on.
	 * Reads therefore never need a write first.
	 */
	private inMemory(targetId: string): Bucket[] {
		const list = this.finished.filter((f) => f.id === targetId).map((f) => f.b);
		const open = this.buckets.get(targetId);
		if (open) list.push(open);
		return list;
	}

	private rows(targetId: string, from: number, to: number): BucketRow[] {
		const memory = this.inMemory(targetId);
		const firstInMemory = memory.reduce(
			(min, b) => Math.min(min, b.ts),
			Number.MAX_SAFE_INTEGER,
		);
		const stored: BucketRow[] = this.db
			.select()
			.from(connectivityResult)
			.where(
				and(
					eq(connectivityResult.targetId, targetId),
					gte(connectivityResult.bucketTs, bucketStart(from)),
					lt(connectivityResult.bucketTs, Math.min(to + 1, firstInMemory)),
				),
			)
			.orderBy(asc(connectivityResult.bucketTs))
			.all();
		const byTs = new Map<number, BucketRow>();
		for (const b of memory)
			if (b.ts >= bucketStart(from) && b.ts < to + 1) {
				const seen = byTs.get(b.ts);
				// two buckets of one window (a clock that went back): the later one has the later counts
				if (!seen || b.ok + b.fail >= seen.ok + seen.fail)
					byTs.set(b.ts, {
						bucketTs: b.ts,
						ok: b.ok,
						fail: b.fail,
						latMax: b.latMax,
						hist: b.hist,
					});
			}
		return [
			...stored,
			...[...byTs.values()].sort((a, b) => a.bucketTs - b.bucketTs),
		];
	}

	/** Probes, success ratio and latency percentiles of a target over the last `windowMs`. */
	stats(targetId: string, windowMs: number, now: number): WindowStats {
		const hist = emptyHistogram();
		let ok = 0;
		let fail = 0;
		for (const row of this.rows(targetId, now - windowMs, now)) {
			ok += row.ok;
			fail += row.fail;
			addToHistogram(hist, this.histOf(row.hist));
		}
		return {
			ok,
			fail,
			okRatio: ok + fail === 0 ? null : ok / (ok + fail),
			p50Ms: percentileOf(hist, 0.5),
			p95Ms: percentileOf(hist, 0.95),
		};
	}

	/** Share of probes that answered over the last `windowMs`, from sums in the database (cheap for 30 days). Null without probes. */
	ratio(targetId: string, windowMs: number, now: number): number | null {
		const from = bucketStart(now - windowMs);
		const memory = this.inMemory(targetId).filter((b) => b.ts >= from);
		const firstInMemory = this.inMemory(targetId).reduce(
			(min, b) => Math.min(min, b.ts),
			Number.MAX_SAFE_INTEGER,
		);
		const sums = this.db
			.select({
				ok: sql<number>`coalesce(sum(${connectivityResult.ok}), 0)`,
				fail: sql<number>`coalesce(sum(${connectivityResult.fail}), 0)`,
			})
			.from(connectivityResult)
			.where(
				and(
					eq(connectivityResult.targetId, targetId),
					gte(connectivityResult.bucketTs, from),
					lt(connectivityResult.bucketTs, firstInMemory),
				),
			)
			.get();
		const ok = (sums?.ok ?? 0) + memory.reduce((n, b) => n + b.ok, 0);
		const fail = (sums?.fail ?? 0) + memory.reduce((n, b) => n + b.fail, 0);
		return ok + fail === 0 ? null : ok / (ok + fail);
	}

	/** The series of a chart: raw points for the last hour, merged buckets for longer ranges. */
	history(targetId: string, range: HistoryRange, now: number): HistoryPoint[] {
		if (range === "1h")
			return this.rawPoints(targetId)
				.filter((p) => now - p.t <= RAW_MAX_AGE_MS)
				.map((p) => ({
					t: p.t,
					okRatio: p.ok ? 1 : 0,
					p50Ms: p.latencyMs,
					p95Ms: p.latencyMs,
					maxMs: p.latencyMs,
				}));
		const { windowMs, every } = MERGE[range];
		const span = BUCKET_MS * every;
		const groups = new Map<
			number,
			{ ok: number; fail: number; hist: number[]; max: number | null }
		>();
		for (const row of this.rows(targetId, now - windowMs, now)) {
			const key = Math.floor(row.bucketTs / span) * span;
			const g = groups.get(key) ?? {
				ok: 0,
				fail: 0,
				hist: emptyHistogram(),
				max: null,
			};
			g.ok += row.ok;
			g.fail += row.fail;
			addToHistogram(g.hist, this.histOf(row.hist));
			if (row.latMax !== null) g.max = Math.max(g.max ?? 0, row.latMax);
			groups.set(key, g);
		}
		return [...groups.entries()]
			.sort((a, b) => a[0] - b[0])
			.filter(([, g]) => g.ok + g.fail > 0)
			.map(([t, g]) => ({
				t,
				okRatio: g.ok / (g.ok + g.fail),
				p50Ms: percentileOf(g.hist, 0.5),
				p95Ms: percentileOf(g.hist, 0.95),
				maxMs: g.max,
			}));
	}

	/** Removes what is older than 30 days, then the oldest rows beyond the hard cap. Returns the rows removed. */
	prune(now: number): number {
		let removed = 0;
		// a busy database skips the round; the next one (six hours later) catches up
		writeUnlessBusy(this.db, () => {
			removed = this.db
				.delete(connectivityResult)
				.where(lt(connectivityResult.bucketTs, now - RESULT_RETENTION_MS))
				.run().changes;
			const count =
				this.db
					.select({ n: sql<number>`count(*)` })
					.from(connectivityResult)
					.get()?.n ?? 0;
			if (count > this.rowCap) {
				const cutoff = this.db
					.select({ ts: connectivityResult.bucketTs })
					.from(connectivityResult)
					.orderBy(asc(connectivityResult.bucketTs))
					.limit(1)
					.offset(count - this.rowCap)
					.get()?.ts;
				if (cutoff !== undefined)
					removed += this.db
						.delete(connectivityResult)
						.where(lt(connectivityResult.bucketTs, cutoff))
						.run().changes;
			}
		});
		return removed;
	}

	rowCount(): number {
		return (
			this.db
				.select({ n: sql<number>`count(*)` })
				.from(connectivityResult)
				.get()?.n ?? 0
		);
	}
}

type OutageRow = typeof connectivityOutage.$inferSelect;

export interface StoredOutage {
	id: string;
	scope: string;
	startedAt: number;
	targets: { id: string; name: string }[];
}

const toRecord = (row: OutageRow, now: number): OutageRecord => {
	const targets = Array.isArray(row.targets) ? row.targets : [];
	return {
		id: row.id,
		scope: row.scope,
		scopeName:
			row.scope === "internet" ? "Internet" : (targets[0]?.name ?? row.scope),
		startedAt: row.startedAt,
		endedAt: row.endedAt,
		durationMs: Math.max(0, (row.endedAt ?? now) - row.startedAt),
		targets,
		note: row.note,
	};
};

export class OutageStore {
	constructor(
		private readonly db: Db,
		private readonly rowCap = OUTAGE_ROW_CAP,
	) {}

	/** Changes a busy database refused, in order; `retry` runs them again (the minute timer does). */
	private queue: (() => void)[] = [];
	/** Rounds that found the database busy. */
	skipped = 0;

	/** Writes now unless the database is busy; then the change waits in line (order is kept) instead of blocking the process. */
	private write(change: () => void): void {
		this.queue.push(change);
		if (this.queue.length > OUTAGE_QUEUE_MAX)
			this.queue = this.queue.slice(-OUTAGE_QUEUE_MAX);
		this.retry();
	}

	/** Runs the waiting changes in order; stops at the first one a busy database refuses. */
	retry(): void {
		while (this.queue.length > 0) {
			const next = this.queue[0] as () => void;
			let wrote: boolean;
			try {
				wrote = writeUnlessBusy(this.db, next);
			} catch (error) {
				this.queue.shift();
				throw error;
			}
			if (!wrote) {
				this.skipped += 1;
				return;
			}
			this.queue.shift();
		}
	}

	open(outage: StoredOutage): void {
		this.write(() => {
			this.db
				.insert(connectivityOutage)
				.values({
					id: outage.id,
					scope: outage.scope,
					startedAt: outage.startedAt,
					endedAt: null,
					targets: outage.targets,
					note: null,
				})
				.run();
		});
	}

	setTargets(id: string, targets: { id: string; name: string }[]): void {
		this.write(() => {
			this.db
				.update(connectivityOutage)
				.set({ targets })
				.where(eq(connectivityOutage.id, id))
				.run();
		});
	}

	close(id: string, endedAt: number, note: string | null = null): void {
		this.write(() => {
			this.db
				.update(connectivityOutage)
				.set({ endedAt, note })
				.where(eq(connectivityOutage.id, id))
				.run();
		});
	}

	/** Closes an outage and waits for the database (start-up only, before the timer runs): the record is closed when this returns. */
	closeNow(id: string, endedAt: number, note: string | null = null): void {
		this.db
			.update(connectivityOutage)
			.set({ endedAt, note })
			.where(eq(connectivityOutage.id, id))
			.run();
	}

	openRows(): OutageRecord[] {
		return this.db
			.select()
			.from(connectivityOutage)
			.where(sql`${connectivityOutage.endedAt} is null`)
			.all()
			.map((row) => toRecord(row, row.startedAt));
	}

	/** Newest first. */
	list(now: number, limit = 100, scope?: string): OutageRecord[] {
		const rows = this.db
			.select()
			.from(connectivityOutage)
			.where(scope ? eq(connectivityOutage.scope, scope) : undefined)
			.orderBy(desc(connectivityOutage.startedAt))
			.limit(Math.min(Math.max(1, limit), 500))
			.all();
		return rows.map((row) => toRecord(row, now));
	}

	/**
	 * Share of the last `windowMs` this scope was not in an outage, counted from `observedSince` (the first start of the monitor)
	 * when that is later than the window. Null when there is nothing to judge yet.
	 */
	uptime(
		scope: string,
		windowMs: number,
		now: number,
		observedSince: number | null,
	): number | null {
		if (observedSince === null) return null;
		const from = Math.max(now - windowMs, observedSince);
		const span = now - from;
		if (span <= 0) return null;
		const rows = this.db
			.select()
			.from(connectivityOutage)
			.where(
				and(
					eq(connectivityOutage.scope, scope),
					lt(connectivityOutage.startedAt, now),
					sql`coalesce(${connectivityOutage.endedAt}, ${now}) > ${from}`,
				),
			)
			.all();
		let down = 0;
		for (const row of rows) {
			const start = Math.max(row.startedAt, from);
			const end = Math.min(row.endedAt ?? now, now);
			if (end > start) down += end - start;
		}
		return Math.min(1, Math.max(0, 1 - down / span));
	}

	/** Closed outages older than 90 days, then the oldest closed ones beyond the cap. */
	prune(now: number): number {
		let removed = 0;
		writeUnlessBusy(this.db, () => {
			removed = this.db
				.delete(connectivityOutage)
				.where(
					and(
						isNotNull(connectivityOutage.endedAt),
						lt(connectivityOutage.startedAt, now - OUTAGE_RETENTION_MS),
					),
				)
				.run().changes;
			const count =
				this.db
					.select({ n: sql<number>`count(*)` })
					.from(connectivityOutage)
					.get()?.n ?? 0;
			if (count > this.rowCap) {
				const doomed = this.db
					.select({ id: connectivityOutage.id })
					.from(connectivityOutage)
					.where(isNotNull(connectivityOutage.endedAt))
					.orderBy(asc(connectivityOutage.startedAt))
					.limit(count - this.rowCap)
					.all()
					.map((r) => r.id);
				if (doomed.length > 0)
					removed += this.db
						.delete(connectivityOutage)
						.where(inArray(connectivityOutage.id, doomed))
						.run().changes;
			}
		});
		return removed;
	}
}
