import {
	type BoxId,
	PROCESS_HISTORY_KEEP_MS,
	PROCESS_HISTORY_ROWS_MAX,
} from "@neo/shared";
import { and, eq, gt, lt, or, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	processBoxMinute,
	processBoxRecorded,
	processMinute,
	processRecorded,
	shareMinute,
} from "../../db/schema.js";
import { chunked, isBusy, writeWithoutWaiting } from "../tiers.js";

/**
 * The tables of the process history. A write never waits for a busy database and never throws: the minute is skipped and
 * counted. A minute that is there already is left as it is, so a clock that steps back writes nothing twice.
 *
 * File names and command lines are in the rows: an error handed out says the SQLite code and nothing else (drizzle's own
 * errors quote the values).
 *
 * A second box has tables of its own, with the box in every row and no share counters: a store is made for this server or
 * for one box.
 */

export type ShareRow = Omit<typeof shareMinute.$inferInsert, "minute">;
export type UserRow = Omit<typeof processMinute.$inferInsert, "minute">;

export interface MinuteRecord {
	/** The start of the minute by the wall clock, in ms. */
	minute: number;
	seconds: number;
	shareSeconds: number;
	processSeconds: number;
	processesPartial: boolean;
	diskBytes: number;
	shares: ShareRow[];
	users: UserRow[];
}

export interface HistoryStoreOptions {
	db: Db;
	onError?: (error: unknown) => void;
	/** Rows of users kept in all (a test uses a small one). */
	rowMax?: number;
	/** The second box whose history this is; without it, this server's. */
	box?: BoxId | undefined;
}

type Coded = { code?: unknown; cause?: { code?: unknown } } | null;

/** A wall clock that moved this much more or less than the monotonic one was set, not read. */
const CLOCK_JUMP_MS = 3_600_000;
const AHEAD_MS = 24 * 3_600_000;

/**
 * Whether a prune may go by the wall clock. The one after a jump is left out: a clock that is far ahead for a moment
 * would take the whole week with it. A clock that held since the prune before is trusted to say what lies in the
 * future, too. The first prune of a process has nothing to compare with.
 *
 * Never two are left out in a row: the monotonic clock stands still while a server is suspended, so one that sleeps
 * often seems to have a clock that jumps every time. The second goes by the earlier of the wall clock and what the
 * reading before says it is now, so it removes nothing that either of the two would keep.
 */
export class PruneClock {
	#last: { wall: number; monotonic: number } | null = null;
	#leftOut = false;

	/** Null: leave this prune out. Else `now` is the time to prune by. */
	check(
		wall: number,
		monotonic: number,
	): { now: number; ahead: boolean } | null {
		const last = this.#last;
		this.#last = { wall, monotonic };
		if (!last) return { now: wall, ahead: false };
		const expected = last.wall + (monotonic - last.monotonic);
		if (Math.abs(wall - expected) <= CLOCK_JUMP_MS) {
			this.#leftOut = false;
			return { now: wall, ahead: true };
		}
		this.#leftOut = !this.#leftOut;
		return this.#leftOut
			? null
			: { now: Math.min(wall, expected), ahead: false };
	}
}

/** Prunes the history of every box that has one: a box that is away records nothing, so nothing else would. */
export function pruneBoxHistories(
	options: Omit<HistoryStoreOptions, "box">,
	now: number,
	trust: { ahead: boolean },
): void {
	const boxes = options.db
		.selectDistinct({ box: processBoxRecorded.box })
		.from(processBoxRecorded)
		.all();
	for (const { box } of boxes)
		new HistoryStore({ ...options, box: box as BoxId }).prune(now, trust);
}

export class HistoryStore {
	readonly #db: Db;
	readonly #onError: (error: unknown) => void;
	readonly #rowMax: number;
	readonly #box: BoxId | undefined;
	/** `process_recorded` and `process_minute`, or the box's tables: the same columns and the box beside them. */
	readonly #recorded: typeof processRecorded;
	readonly #users: typeof processMinute;
	#skipped = 0;

	constructor(options: HistoryStoreOptions) {
		this.#db = options.db;
		this.#onError = options.onError ?? ((error) => console.error(error));
		this.#rowMax = options.rowMax ?? PROCESS_HISTORY_ROWS_MAX;
		this.#box = options.box;
		this.#recorded = (
			options.box ? processBoxRecorded : processRecorded
		) as typeof processRecorded;
		this.#users = (
			options.box ? processBoxMinute : processMinute
		) as typeof processMinute;
	}

	/** Minutes that are not in the history: the database was busy or full, or the minute was there already. */
	get skippedMinutes(): number {
		return this.#skipped;
	}

	write(record: MinuteRecord): void {
		const { shares, users, ...recorded } = record;
		const { minute } = recorded;
		const box = this.#box;
		// a box has no share counters, and its table no column for them
		const { shareSeconds, ...measured } = recorded;
		const own = box ? { ...measured, box } : recorded;
		this.#change(
			() => {
				const added = this.#db.transaction(
					(tx) => {
						const { changes } = tx
							.insert(this.#recorded)
							.values(own as typeof processRecorded.$inferInsert)
							.onConflictDoNothing()
							.run();
						if (changes === 0) return false;
						for (const slice of chunked(box ? [] : shares, 50))
							tx.insert(shareMinute)
								.values(slice.map((row) => ({ ...row, minute })))
								.run();
						for (const slice of chunked(users, 50))
							tx.insert(this.#users)
								.values(
									slice.map((row) => ({
										...row,
										minute,
										...(box ? { box } : {}),
									})),
								)
								.run();
						return true;
					},
					{ behavior: "immediate" },
				);
				if (!added) this.#skipped += 1;
			},
			() => {
				this.#skipped += 1;
			},
		);
	}

	/**
	 * Removes what is older than 7 days, and the oldest users over the row cap. With `ahead` also what lies more than a
	 * day in the future: a clock that was ahead for a while left it, and it would never grow old.
	 */
	prune(now: number, { ahead = false } = {}): void {
		const until = ahead ? now + AHEAD_MS : Number.MAX_SAFE_INTEGER;
		const since = now - PROCESS_HISTORY_KEEP_MS;
		const recorded = this.#recorded;
		const users = this.#users;
		const box = this.#box;
		const myRecorded = box ? eq(processBoxRecorded.box, box) : undefined;
		const myUsers = box ? eq(processBoxMinute.box, box) : undefined;
		this.#change(
			() => {
				this.#db.transaction(
					(tx) => {
						tx.delete(recorded)
							.where(
								and(
									myRecorded,
									or(lt(recorded.minute, since), gt(recorded.minute, until)),
								),
							)
							.run();
						if (!box)
							tx.delete(shareMinute)
								.where(
									or(
										lt(shareMinute.minute, since),
										gt(shareMinute.minute, until),
									),
								)
								.run();
						tx.delete(users)
							.where(
								and(
									myUsers,
									or(lt(users.minute, since), gt(users.minute, until)),
								),
							)
							.run();
						const rows =
							tx
								.select({ n: sql<number>`count(*)` })
								.from(users)
								.where(myUsers)
								.get()?.n ?? 0;
						if (rows > this.#rowMax) {
							const only = myUsers ? sql`where ${myUsers}` : sql``;
							tx.delete(users)
								.where(
									sql`rowid in (select rowid from ${users} ${only} order by ${users.minute}, rowid limit ${rows - this.#rowMax})`,
								)
								.run();
						}
					},
					{ behavior: "immediate" },
				);
			},
			// the next prune does it
			() => {},
		);
	}

	#change(change: () => void, failed: () => void): void {
		const report = (error: unknown) => {
			failed();
			// a statement's busy error comes wrapped
			if (isBusy((error as Coded)?.cause)) return;
			const { code, cause } = (error as Coded) ?? {};
			this.#onError(
				new Error(
					`the process history could not be written (${String(cause?.code ?? code ?? "unknown error")})`,
				),
			);
		};
		try {
			writeWithoutWaiting(this.#db, change, {
				onBusy: failed,
				onError: report,
			});
		} catch (error) {
			// the database is closed
			report(error);
		}
	}
}
