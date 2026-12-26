import type { ActivityRange } from "@neo/shared";
import type { Db } from "../db/open.js";

// The roll-up machinery of the Activity history, shared by the tables that keep it (`activity_sample` in store.ts and
// `activity_metric` in metric-store.ts): the three tiers and the ranges they answer, the running mean that is written when a
// tier's step has passed, the clock rule, the write that never waits for a busy database, and the proportional row cap. What a
// row holds is each store's own business; this file knows nothing about columns.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type Tier = "m1" | "m5" | "m30";
export const TIERS: Record<Tier, { stepMs: number; keepMs: number }> = {
	/** The fine tier: one point a minute, kept a day. */
	m1: { stepMs: MINUTE_MS, keepMs: DAY_MS },
	/** The detail tier: a point every 5 minutes, kept 7 days. */
	m5: { stepMs: 5 * MINUTE_MS, keepMs: 7 * DAY_MS },
	/** The aggregated tier: a point every 30 minutes, kept 30 days. */
	m30: { stepMs: 30 * MINUTE_MS, keepMs: 30 * DAY_MS },
};
export const TIER_NAMES = Object.keys(TIERS) as Tier[];

/**
 * Rows kept in all. A series in steady state holds 1,440 (m1) + 2,016 (m5) + 1,440 (m30) = 4,896 rows, so the cap holds the
 * `SERIES_CAP` series of a round (300 x 4,896 = 1.47 M, about 150 MB) without touching the retention. It is a safety net: when
 * the table is over, every tier gives up its oldest rows in proportion to its share, so no range goes empty.
 */
export const ROW_CAP = 1_500_000;
/** Series written per round. More than this and the rest are not stored (the live view still shows them). */
export const SERIES_CAP = 300;
export const INSERT_CHUNK = 200;
const CAP_CHECK_MS = 10 * MINUTE_MS;

/** Which tier answers each range, and how far back it reaches. */
export const RANGES: Record<ActivityRange, { tier: Tier; spanMs: number }> = {
	"15m": { tier: "m1", spanMs: 15 * MINUTE_MS },
	"1h": { tier: "m1", spanMs: HOUR_MS },
	"6h": { tier: "m1", spanMs: 6 * HOUR_MS },
	"24h": { tier: "m1", spanMs: DAY_MS },
	"7d": { tier: "m5", spanMs: 7 * DAY_MS },
	"30d": { tier: "m30", spanMs: 30 * DAY_MS },
};

/** Rows older than the tier keeps are deleted: this is the oldest time that stays. */
export const keepSince = (tier: Tier, now: number): number =>
	now - TIERS[tier].keepMs;

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const isBusy = (error: unknown): boolean =>
	String((error as { code?: unknown } | null)?.code ?? "").startsWith(
		"SQLITE_BUSY",
	);

/** `items` in slices of `size` (SQLite binds a limited number of values in one statement). */
export function* chunked<T>(
	items: readonly T[],
	size = INSERT_CHUNK,
): Generator<readonly T[]> {
	for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

interface TierState<A> {
	lastAt: number | undefined;
	/** The time of the last round that went into `acc`. */
	sampledAt: number;
	acc: Map<string, A>;
}

/**
 * One running accumulator per tier. `roll` is called once a round: it lets the store add the round to each tier's accumulator
 * and, for a tier whose step has passed, hands the accumulator over to be written, then starts it again.
 *
 * The clock rule: when `at` is behind the newest row a tier wrote (the clock stepped back, or neo started before the time
 * sync), that tier does nothing, adds nothing and so deletes nothing, until the clock passes that row; saved history never goes
 * with a wrong clock. A tier that has not written yet starts its step at the first round, so a restart does not write a point
 * at once (`restore` gives it the time of its newest row).
 */
export class TierRoller<A> {
	readonly #tiers: Record<Tier, TierState<A>> = {
		m1: { lastAt: undefined, sampledAt: 0, acc: new Map() },
		m5: { lastAt: undefined, sampledAt: 0, acc: new Map() },
		m30: { lastAt: undefined, sampledAt: 0, acc: new Map() },
	};

	/** The time of the newest row of each tier, from the table; rows of an unknown tier name are ignored. */
	restore(rows: readonly { tier: string; last: number | null }[]): void {
		for (const row of rows)
			if (row.tier in TIERS && row.last !== null)
				this.#tiers[row.tier as Tier].lastAt = row.last;
	}

	/**
	 * The rounds stop here (a box went away): what each tier has added up is written at the time of its last round, so
	 * that none of it is mixed with what comes after the hole.
	 */
	interrupt(
		flush: (tier: Tier, acc: ReadonlyMap<string, A>, at: number) => void,
	): void {
		for (const name of TIER_NAMES) {
			const tier = this.#tiers[name];
			if (tier.acc.size === 0) continue;
			flush(name, tier.acc, tier.sampledAt);
			tier.acc.clear();
			tier.lastAt = tier.sampledAt;
		}
	}

	roll(
		at: number,
		add: (acc: Map<string, A>) => void,
		flush: (tier: Tier, acc: ReadonlyMap<string, A>) => void,
	): void {
		for (const name of TIER_NAMES) {
			const tier = this.#tiers[name];
			if (tier.lastAt !== undefined && at < tier.lastAt) continue;
			tier.lastAt ??= at;
			add(tier.acc);
			tier.sampledAt = at;
			if (at - tier.lastAt < TIERS[name].stepMs) continue;
			flush(name, tier.acc);
			tier.acc.clear();
			tier.lastAt = at;
		}
	}
}

/**
 * Runs one database change without waiting for a busy database: better-sqlite3 blocks the whole process for `busy_timeout`,
 * which the sampler must never do. The timeout is put back before anything else runs. A busy database is counted through
 * `onBusy` and skipped; any other error goes to `onError`.
 */
export function writeWithoutWaiting(
	db: Db,
	change: () => void,
	hooks: { onBusy: () => void; onError: (error: unknown) => void },
): void {
	const client = db.$client;
	const timeout = client.pragma("busy_timeout", { simple: true });
	client.pragma("busy_timeout = 0");
	try {
		change();
	} catch (error) {
		if (isBusy(error)) hooks.onBusy();
		else hooks.onError(error);
	} finally {
		client.pragma(`busy_timeout = ${Number(timeout)}`);
	}
}

/**
 * Over the cap, each tier gives up its oldest rows in proportion to its share of the table (never its last row). Gives the
 * number of rows to drop per tier; empty at or under the cap.
 */
export function capDrops(
	counts: readonly { tier: string; n: number }[],
	cap: number,
): { tier: string; drop: number }[] {
	const total = counts.reduce((sum, c) => sum + c.n, 0);
	if (total <= cap) return [];
	const over = total - cap;
	const out: { tier: string; drop: number }[] = [];
	for (const { tier, n } of counts) {
		const drop = Math.min(n - 1, Math.ceil((over * n) / total));
		if (drop > 0) out.push({ tier, drop });
	}
	return out;
}

/** Says when the row cap is to be looked at again (every ten minutes of the rounds' own time). */
export class CapSchedule {
	#last = 0;
	due(now: number): boolean {
		if (now - this.#last < CAP_CHECK_MS) return false;
		this.#last = now;
		return true;
	}
}
