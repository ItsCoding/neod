import type {
	ActivityKind,
	ActivityPoint,
	ActivityRange,
	ActivityRow,
	ActivitySeries,
} from "@neo/shared";
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { activitySample } from "../db/schema.js";
import {
	CapSchedule,
	capDrops,
	chunked,
	keepSince,
	RANGES,
	ROW_CAP,
	SERIES_CAP,
	TIER_NAMES,
	TIERS,
	type Tier,
	TierRoller,
	type Tx,
	writeWithoutWaiting,
} from "./tiers.js";

// The saved history of the Activity app (table `activity_sample`). Every live sample is added to a running mean per series and
// tier; when a tier's step has passed, one row per series is written (the mean) and the tier's old rows leave. A restart loses at
// most the minute in progress. Writes never wait for a busy database (better-sqlite3 would block the whole process for
// busy_timeout): such a round is skipped and counted. The tiers, ranges, roll-up and cap rules are in tiers.ts, shared with the
// hardware metric table (metric-store.ts); what is here is what a row of this table holds.

export { RANGES, ROW_CAP, SERIES_CAP, TIERS, type Tier };

/** The kinds in the order they win the series cap. */
const KIND_ORDER: ActivityKind[] = [
	"host",
	"disk",
	"stack",
	"vm",
	"container",
	"unit",
];

interface Acc {
	kind: ActivityKind;
	key: string;
	n: number;
	cpu: number;
	mem: number;
	rd: number;
	wr: number;
	rx: number;
	tx: number;
	used: number;
	total: number;
	usedN: number;
}

const seriesId = (kind: string, key: string) => `${kind}\u0000${key}`;

export interface ActivityStoreOptions {
	db: Db;
	clock?: () => number;
	onError?: (error: unknown) => void;
	/** Rows kept in all (tests use a small one). */
	rowCap?: number;
}

export class ActivityStore {
	readonly #db: Db;
	readonly #clock: () => number;
	readonly #onError: (error: unknown) => void;
	readonly #tiers = new TierRoller<Acc>();
	readonly #capSchedule = new CapSchedule();
	readonly #rowCap: number;
	#skipped = 0;

	constructor(options: ActivityStoreOptions) {
		this.#db = options.db;
		this.#rowCap = options.rowCap ?? ROW_CAP;
		this.#clock = options.clock ?? Date.now;
		this.#onError = options.onError ?? ((error) => console.error(error));
		this.#restore();
	}

	/** How many rounds were not written because the database was busy. */
	get skippedWrites(): number {
		return this.#skipped;
	}

	/** The newest row of each tier tells when it last wrote, so a restart does not write a point at once. */
	#restore(): void {
		try {
			const rows = this.#db
				.select({
					tier: activitySample.tier,
					last: sql<number>`max(${activitySample.ts})`,
				})
				.from(activitySample)
				.groupBy(activitySample.tier)
				.all();
			this.#tiers.restore(rows);
		} catch (error) {
			this.#onError(error);
		}
	}

	/** Adds one round of live rows and writes every tier whose step has passed. `at` is the round's time. */
	record(rows: readonly ActivityRow[], at: number): void {
		const chosen = [...rows]
			.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))
			.slice(0, SERIES_CAP);
		const out: (typeof activitySample.$inferInsert)[] = [];
		// A clock behind the newest row of a tier writes and deletes nothing there (see TierRoller).
		this.#tiers.roll(
			at,
			(acc) => {
				for (const row of chosen) this.#add(acc, row);
			},
			(name, acc) => {
				for (const a of acc.values())
					out.push({
						ts: at,
						tier: name,
						kind: a.kind,
						key: a.key,
						cpuPct: a.cpu / a.n,
						memBytes: Math.round(a.mem / a.n),
						ioReadBps: a.rd / a.n,
						ioWriteBps: a.wr / a.n,
						netRxBps: a.rx / a.n,
						netTxBps: a.tx / a.n,
						usedBytes: a.usedN > 0 ? Math.round(a.used / a.usedN) : null,
						totalBytes: a.usedN > 0 ? Math.round(a.total / a.usedN) : null,
					});
			},
		);
		if (out.length > 0) this.#persist(out, at);
	}

	#add(acc: Map<string, Acc>, row: ActivityRow): void {
		const id = seriesId(row.kind, row.key);
		const a = acc.get(id) ?? {
			kind: row.kind,
			key: row.key,
			n: 0,
			cpu: 0,
			mem: 0,
			rd: 0,
			wr: 0,
			rx: 0,
			tx: 0,
			used: 0,
			total: 0,
			usedN: 0,
		};
		a.n += 1;
		a.cpu += row.cpuPct;
		a.mem += row.memBytes;
		a.rd += row.ioReadBps;
		a.wr += row.ioWriteBps;
		a.rx += row.netRxBps;
		a.tx += row.netTxBps;
		if (row.usedBytes !== null) {
			a.used += row.usedBytes;
			a.total += row.totalBytes ?? 0;
			a.usedN += 1;
		}
		acc.set(id, a);
	}

	/** One transaction: the new rows, the rows older than their tier, and now and then the row cap. */
	#persist(rows: (typeof activitySample.$inferInsert)[], now: number): void {
		writeWithoutWaiting(
			this.#db,
			() => {
				this.#db.transaction(
					(tx) => {
						for (const slice of chunked(rows))
							tx.insert(activitySample)
								.values([...slice])
								.run();
						for (const name of TIER_NAMES)
							tx.delete(activitySample)
								.where(
									and(
										eq(activitySample.tier, name),
										lt(activitySample.ts, keepSince(name, now)),
									),
								)
								.run();
						if (this.#capSchedule.due(now)) this.#enforceCap(tx);
					},
					{ behavior: "immediate" },
				);
			},
			{ onBusy: () => this.#skipped++, onError: this.#onError },
		);
	}

	/** Over the cap, each tier gives up its oldest rows in proportion to its share of the table. */
	#enforceCap(tx: Tx): void {
		const counts = tx
			.select({ tier: activitySample.tier, n: sql<number>`count(*)` })
			.from(activitySample)
			.groupBy(activitySample.tier)
			.all();
		for (const { tier, drop } of capDrops(counts, this.#rowCap))
			tx.delete(activitySample)
				.where(
					sql`rowid in (select rowid from ${activitySample} where ${activitySample.tier} = ${tier} order by ${activitySample.ts} asc limit ${drop})`,
				)
				.run();
	}

	/** The rows in the table (for tests and the cap). */
	count(): number {
		return (
			this.#db.select({ n: sql<number>`count(*)` }).from(activitySample).get()
				?.n ?? 0
		);
	}

	/** Oldest first, at the resolution of the tier that answers the range. */
	history(
		kind: ActivityKind,
		key: string,
		range: ActivityRange,
	): ActivityPoint[] {
		const { tier, spanMs } = RANGES[range];
		const since = this.#clock() - spanMs;
		return this.#db
			.select()
			.from(activitySample)
			.where(
				and(
					eq(activitySample.kind, kind),
					eq(activitySample.key, key),
					eq(activitySample.tier, tier),
					gte(activitySample.ts, since),
				),
			)
			.orderBy(asc(activitySample.ts))
			.all()
			.map(toPoint);
	}

	/** Every series of one kind over a short range, for the sparklines; at most `SERIES_LIMIT` series. */
	series(
		kind: ActivityKind,
		range: Extract<ActivityRange, "15m" | "1h" | "6h">,
	): ActivitySeries[] {
		const { tier, spanMs } = RANGES[range];
		const since = this.#clock() - spanMs;
		const rows = this.#db
			.select()
			.from(activitySample)
			.where(
				and(
					eq(activitySample.kind, kind),
					eq(activitySample.tier, tier),
					gte(activitySample.ts, since),
				),
			)
			.orderBy(asc(activitySample.key), asc(activitySample.ts))
			.limit(SERIES_LIMIT * 361)
			.all();
		const out = new Map<string, ActivitySeries>();
		for (const row of rows) {
			let s = out.get(row.key);
			if (!s) {
				if (out.size >= SERIES_LIMIT) continue;
				s = { kind, key: row.key, points: [] };
				out.set(row.key, s);
			}
			s.points.push(toPoint(row));
		}
		return [...out.values()];
	}

	/** The used-bytes points of a mount over the last 7 days, for the fill forecast. */
	usedPoints(mount: string): { at: number; used: number }[] {
		const since = this.#clock() - TIERS.m5.keepMs;
		return this.#db
			.select({ ts: activitySample.ts, used: activitySample.usedBytes })
			.from(activitySample)
			.where(
				and(
					eq(activitySample.kind, "disk"),
					eq(activitySample.key, mount),
					eq(activitySample.tier, "m5"),
					gte(activitySample.ts, since),
				),
			)
			.orderBy(asc(activitySample.ts))
			.all()
			.filter((r): r is { ts: number; used: number } => r.used !== null)
			.map((r) => ({ at: r.ts, used: r.used }));
	}
}

export const SERIES_LIMIT = 200;

function toPoint(row: typeof activitySample.$inferSelect): ActivityPoint {
	return {
		at: row.ts,
		cpuPct: Math.min(100, Math.max(0, row.cpuPct)),
		memBytes: row.memBytes,
		ioReadBps: row.ioReadBps,
		ioWriteBps: row.ioWriteBps,
		netRxBps: row.netRxBps,
		netTxBps: row.netTxBps,
		usedBytes: row.usedBytes,
		totalBytes: row.totalBytes,
	};
}
