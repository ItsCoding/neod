import type { ActivityRange, BoxId, HardwareSeries } from "@neo/shared";
import { and, eq, gte, lt, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { activityBoxMetric, activityMetric } from "../db/schema.js";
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
	TierRoller,
	type Tx,
	writeWithoutWaiting,
} from "./tiers.js";

// The saved history of the hardware metrics (table `activity_metric`): one number per named series, rolled up in the same three
// tiers as the Activity samples (tiers.ts holds the shared rules: the running mean, the clock rule, the write that never waits
// for a busy database, the proportional cap). A series name is bound as an SQL parameter and nothing else; the names the
// collector makes come from fixed templates, and a name that would not pass `HardwareSeriesName` is not stored. A second box
// has its series in `activity_box_metric`, with the box in every row (see store.ts).

/** The names `HardwareSeriesInput` accepts, so everything stored can be asked for. */
const NAME = /^[a-z0-9._:-]{1,120}$/;
/** The most points one series has in any range (7 days at 5 minutes is 2,016). */
const POINTS_PER_SERIES = 2100;

interface Acc {
	n: number;
	sum: number;
}

export interface MetricStoreOptions {
	db: Db;
	clock?: () => number;
	onError?: (error: unknown) => void;
	/** Rows kept in all (tests use a small one). */
	rowCap?: number;
	/** The second box whose series these are; without it, this server's. */
	box?: BoxId | undefined;
}

export class MetricStore {
	readonly #db: Db;
	readonly #clock: () => number;
	readonly #onError: (error: unknown) => void;
	readonly #tiers = new TierRoller<Acc>();
	readonly #capSchedule = new CapSchedule();
	readonly #rowCap: number;
	readonly #box: BoxId | undefined;
	readonly #table: typeof activityMetric;
	readonly #mine: SQL | undefined;
	#skipped = 0;

	constructor(options: MetricStoreOptions) {
		this.#db = options.db;
		this.#box = options.box;
		this.#table = (
			options.box ? activityBoxMetric : activityMetric
		) as typeof activityMetric;
		this.#mine = options.box
			? eq(activityBoxMetric.box, options.box)
			: undefined;
		this.#rowCap = options.rowCap ?? ROW_CAP;
		this.#clock = options.clock ?? Date.now;
		this.#onError = options.onError ?? ((error) => console.error(error));
		try {
			const table = this.#table;
			// one question a tier: the newest of several at once goes through all their rows
			this.#tiers.restore(
				TIER_NAMES.map((tier) => ({
					tier,
					last:
						this.#db
							.select({ at: sql<number | null>`max(${table.at})` })
							.from(table)
							.where(and(this.#mine, eq(table.tier, tier)))
							.get()?.at ?? null,
				})),
			);
		} catch (error) {
			this.#onError(error);
		}
	}

	/** How many rounds were not written because the database was busy. */
	get skippedWrites(): number {
		return this.#skipped;
	}

	/**
	 * Adds one round of readings and writes every tier whose step has passed. `at` is the round's time. At most `SERIES_CAP`
	 * series are taken, in the order of the map (the collector puts the ones that matter first); a value that is not a finite
	 * number and a name that is not a series name are left out.
	 */
	record(values: ReadonlyMap<string, number>, at: number): void {
		const chosen: [string, number][] = [];
		for (const [name, value] of values) {
			if (chosen.length >= SERIES_CAP) break;
			if (Number.isFinite(value) && NAME.test(name)) chosen.push([name, value]);
		}
		const out: (typeof activityMetric.$inferInsert)[] = [];
		this.#tiers.roll(
			at,
			(acc) => {
				for (const [name, value] of chosen) {
					// a box that sends new names every round cannot make a tier's sums grow without end
					if (this.#box && acc.size >= 2 * SERIES_CAP && !acc.has(name))
						continue;
					const a = acc.get(name) ?? { n: 0, sum: 0 };
					a.n += 1;
					a.sum += value;
					acc.set(name, a);
				}
			},
			(tier, acc) => {
				for (const [name, a] of acc)
					out.push({ series: name, tier, at, value: a.sum / a.n });
			},
		);
		if (out.length > 0) this.#persist(out, at);
	}

	/** Writes what is added up so far: the rounds stop here (a box went away). */
	interrupt(): void {
		const out: (typeof activityMetric.$inferInsert)[] = [];
		let newest = 0;
		this.#tiers.interrupt((tier, acc, at) => {
			newest = Math.max(newest, at);
			for (const [name, a] of acc)
				out.push({ series: name, tier, at, value: a.sum / a.n });
		});
		if (out.length > 0) this.#persist(out, newest);
	}

	/** One transaction: the new rows, the rows older than their tier, and now and then the row cap. */
	#persist(rows: (typeof activityMetric.$inferInsert)[], now: number): void {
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
								.onConflictDoNothing()
								.run();
						for (const name of TIER_NAMES)
							tx.delete(table)
								.where(
									and(
										this.#mine,
										eq(table.tier, name),
										lt(table.at, keepSince(name, now)),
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
					sql`rowid in (select rowid from ${table} where ${table.tier} = ${tier} ${mine} order by ${table.at} asc limit ${drop})`,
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

	/**
	 * The named series over a range, oldest point first, at the resolution of the tier that answers the range. Every name that
	 * was asked for comes back once, in the order asked, with no points when nothing is stored under it.
	 */
	series(names: readonly string[], range: ActivityRange): HardwareSeries {
		const unique = [...new Set(names)];
		if (unique.length === 0) return [];
		const { tier, spanMs } = RANGES[range];
		const since = this.#clock() - spanMs;
		const table = this.#table;
		// One point for each step of the tier: a box's rounds stop whenever its link does, and each time one row more is
		// written than the range has steps. Rows a step or more apart, as this server writes them, are points of their own.
		const step = sql`cast(${table.at} / ${TIERS[tier].stepMs} as integer)`;
		return unique.map((name) => ({
			name,
			// each series on its own, the newest first: none gives up its points for another's
			points: this.#db
				.select({
					at: sql<number>`max(${table.at})`,
					value: sql<number>`avg(${table.value})`,
				})
				.from(table)
				.where(
					and(
						this.#mine,
						eq(table.series, name),
						eq(table.tier, tier),
						gte(table.at, since),
					),
				)
				.groupBy(step)
				.orderBy(sql`${step} desc`)
				.limit(POINTS_PER_SERIES)
				.all()
				.reverse(),
		}));
	}
}
