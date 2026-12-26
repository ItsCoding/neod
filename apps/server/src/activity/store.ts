import type {
	ActivityKind,
	ActivityPoint,
	ActivityRange,
	ActivityRow,
	ActivitySeries,
	BoxId,
} from "@neo/shared";
import { and, asc, eq, gte, lt, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	activityBoxMetric,
	activityBoxSample,
	activitySample,
	processBoxMinute,
	processBoxRecorded,
} from "../db/schema.js";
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
//
// A second box has the same history in a table of its own (`activity_box_sample`), with the box in every row: a store is made
// for this server or for one box, and every read and delete of a box's store names that box.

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
	/** The second box whose history this is; without it, this server's. */
	box?: BoxId | undefined;
}

export class ActivityStore {
	readonly #db: Db;
	readonly #clock: () => number;
	readonly #onError: (error: unknown) => void;
	readonly #tiers = new TierRoller<Acc>();
	readonly #capSchedule = new CapSchedule();
	readonly #rowCap: number;
	readonly #box: BoxId | undefined;
	/** `activity_sample`, or the box table: the same columns and the box beside them. */
	readonly #table: typeof activitySample;
	/** What every statement on the box table is narrowed by. */
	readonly #mine: SQL | undefined;
	#skipped = 0;

	constructor(options: ActivityStoreOptions) {
		this.#db = options.db;
		this.#box = options.box;
		this.#table = (
			options.box ? activityBoxSample : activitySample
		) as typeof activitySample;
		this.#mine = options.box
			? eq(activityBoxSample.box, options.box)
			: undefined;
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
			this.#tiers.restore(
				TIER_NAMES.map((tier) => ({ tier, last: this.#newestOf(tier) })),
			);
		} catch (error) {
			this.#onError(error);
		}
	}

	/**
	 * The newest row of a tier: one step in an index. One question a tier, as the newest of several at once goes through all
	 * their rows.
	 */
	#newestOf(tier: Tier): number | null {
		const table = this.#table;
		return (
			this.#db
				.select({ at: sql<number | null>`max(${table.ts})` })
				.from(table)
				.where(and(this.#mine, eq(table.tier, tier)))
				.get()?.at ?? null
		);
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
			(tier, acc) => this.#mean(out, tier, acc, at),
		);
		if (out.length > 0) this.#persist(out, at);
	}

	/** Writes what is added up so far: the rounds stop here (a box went away). */
	interrupt(): void {
		const out: (typeof activitySample.$inferInsert)[] = [];
		let newest = 0;
		this.#tiers.interrupt((tier, acc, at) => {
			newest = Math.max(newest, at);
			this.#mean(out, tier, acc, at);
		});
		if (out.length > 0) this.#persist(out, newest);
	}

	/** One row per series of a tier: the mean of what was added. */
	#mean(
		out: (typeof activitySample.$inferInsert)[],
		tier: Tier,
		acc: ReadonlyMap<string, Acc>,
		at: number,
	): void {
		for (const a of acc.values())
			out.push({
				ts: at,
				tier,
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
	}

	#add(acc: Map<string, Acc>, row: ActivityRow): void {
		const id = seriesId(row.kind, row.key);
		// a box that sends new names every round cannot make a tier's sums grow without end
		if (this.#box && acc.size >= 2 * SERIES_CAP && !acc.has(id)) return;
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
		const table = this.#table;
		const box = this.#box;
		const own = box ? rows.map((row) => ({ ...row, box })) : rows;
		writeWithoutWaiting(
			this.#db,
			() => {
				this.#db.transaction(
					(tx) => {
						for (const slice of chunked(own))
							tx.insert(table)
								.values([...slice])
								.run();
						for (const name of TIER_NAMES)
							tx.delete(table)
								.where(
									and(
										this.#mine,
										eq(table.tier, name),
										lt(table.ts, keepSince(name, now)),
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
		const table = this.#table;
		const counts = tx
			.select({ tier: table.tier, n: sql<number>`count(*)` })
			.from(table)
			.where(this.#mine)
			.groupBy(table.tier)
			.all();
		const mine = this.#mine ? sql`and ${this.#mine}` : sql``;
		for (const { tier, drop } of capDrops(counts, this.#rowCap))
			tx.delete(table)
				.where(
					sql`rowid in (select rowid from ${table} where ${table.tier} = ${tier} ${mine} order by ${table.ts} asc limit ${drop})`,
				)
				.run();
	}

	/** The rows in the table (for tests and the cap). */
	count(): number {
		return (
			this.#db
				.select({ n: sql<number>`count(*)` })
				.from(this.#table)
				.where(this.#mine)
				.get()?.n ?? 0
		);
	}

	/** When the newest row was written; null with none. */
	newestAt(): number | null {
		let newest: number | null = null;
		for (const tier of TIER_NAMES) {
			const at = this.#newestOf(tier);
			if (at !== null && (newest === null || at > newest)) newest = at;
		}
		return newest;
	}

	/** The file systems of the newest saved round: what a box that is away said last. */
	newestMounts(): { mount: string; usedBytes: number; totalBytes: number }[] {
		const table = this.#table;
		const disks = and(this.#mine, eq(table.kind, "disk"));
		const newest = this.#db
			.select({ at: sql<number | null>`max(${table.ts})` })
			.from(table)
			.where(disks)
			.get()?.at;
		if (newest === null || newest === undefined) return [];
		const rows = this.#db
			.select()
			.from(table)
			.where(and(disks, eq(table.ts, newest)))
			.all();
		return [
			...new Map(
				rows.map((r) => [
					r.key,
					{
						mount: r.key,
						usedBytes: r.usedBytes ?? 0,
						totalBytes: r.totalBytes ?? 0,
					},
				]),
			).values(),
		];
	}

	/** Oldest first, at the resolution of the tier that answers the range. */
	history(
		kind: ActivityKind,
		key: string,
		range: ActivityRange,
	): ActivityPoint[] {
		const { tier, spanMs } = RANGES[range];
		const since = this.#clock() - spanMs;
		const table = this.#table;
		return this.#db
			.select()
			.from(table)
			.where(
				and(
					this.#mine,
					eq(table.kind, kind),
					eq(table.key, key),
					eq(table.tier, tier),
					gte(table.ts, since),
				),
			)
			.orderBy(asc(table.ts))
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
		const table = this.#table;
		const rows = this.#db
			.select()
			.from(table)
			.where(
				and(
					this.#mine,
					eq(table.kind, kind),
					eq(table.tier, tier),
					gte(table.ts, since),
				),
			)
			.orderBy(asc(table.key), asc(table.ts))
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
		const table = this.#table;
		return this.#db
			.select({ ts: table.ts, used: table.usedBytes })
			.from(table)
			.where(
				and(
					this.#mine,
					eq(table.kind, "disk"),
					eq(table.key, mount),
					eq(table.tier, "m5"),
					gte(table.ts, since),
				),
			)
			.orderBy(asc(table.ts))
			.all()
			.filter((r): r is { ts: number; used: number } => r.used !== null)
			.map((r) => ({ at: r.ts, used: r.used }));
	}
}

export const SERIES_LIMIT = 200;

/**
 * Old Activity history of every box. The stores drop it when they save, and a box that stays away saves nothing. A busy
 * database is not waited for: the next hour does it.
 */
export function pruneBoxActivity(
	db: Db,
	now: number,
	onError: (error: unknown) => void,
): void {
	writeWithoutWaiting(
		db,
		() => {
			db.transaction(
				(tx) => {
					for (const tier of TIER_NAMES) {
						const since = keepSince(tier, now);
						tx.delete(activityBoxSample)
							.where(
								and(
									eq(activityBoxSample.tier, tier),
									lt(activityBoxSample.ts, since),
								),
							)
							.run();
						tx.delete(activityBoxMetric)
							.where(
								and(
									eq(activityBoxMetric.tier, tier),
									lt(activityBoxMetric.at, since),
								),
							)
							.run();
					}
				},
				{ behavior: "immediate" },
			);
		},
		{ onBusy: () => {}, onError },
	);
}

/** The tables that keep what a box did, each with an index that begins with the box. */
export const BOX_TABLES = [
	activityBoxSample,
	activityBoxMetric,
	processBoxRecorded,
	processBoxMinute,
] as const;

/**
 * Removes at most `rows` of what is saved about a box, in one transaction; gives how many went. Fewer than asked for:
 * nothing of the box is left. By age: rows saved together lie together in the file, so a slice writes few pages.
 */
export function forgetBoxSlice(db: Db, box: string, rows: number): number {
	const byAge = [
		sql`${activityBoxSample.tier}, ${activityBoxSample.ts}`,
		sql`${activityBoxMetric.tier}, ${activityBoxMetric.at}`,
		sql`${processBoxRecorded.minute}`,
		sql`${processBoxMinute.minute}`,
	];
	return db.transaction(
		(tx) => {
			let left = rows;
			for (const [i, table] of BOX_TABLES.entries()) {
				if (left === 0) break;
				left -= tx
					.delete(table)
					.where(
						sql`rowid in (select rowid from ${table} where ${table.box} = ${box} order by ${byAge[i]} limit ${left})`,
					)
					.run().changes;
			}
			return rows - left;
		},
		{ behavior: "immediate" },
	);
}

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
