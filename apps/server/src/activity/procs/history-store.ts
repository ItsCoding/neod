import { PROCESS_HISTORY_KEEP_MS, PROCESS_HISTORY_ROWS_MAX } from "@neo/shared";
import { lt, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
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
}

type Coded = { code?: unknown; cause?: { code?: unknown } } | null;

export class HistoryStore {
	readonly #db: Db;
	readonly #onError: (error: unknown) => void;
	readonly #rowMax: number;
	#skipped = 0;

	constructor(options: HistoryStoreOptions) {
		this.#db = options.db;
		this.#onError = options.onError ?? ((error) => console.error(error));
		this.#rowMax = options.rowMax ?? PROCESS_HISTORY_ROWS_MAX;
	}

	/** Minutes that are not in the history: the database was busy or full, or the minute was there already. */
	get skippedMinutes(): number {
		return this.#skipped;
	}

	write(record: MinuteRecord): void {
		const { shares, users, ...recorded } = record;
		const { minute } = recorded;
		this.#change(
			() => {
				const added = this.#db.transaction(
					(tx) => {
						const { changes } = tx
							.insert(processRecorded)
							.values(recorded)
							.onConflictDoNothing()
							.run();
						if (changes === 0) return false;
						for (const slice of chunked(shares, 50))
							tx.insert(shareMinute)
								.values(slice.map((row) => ({ ...row, minute })))
								.run();
						for (const slice of chunked(users, 50))
							tx.insert(processMinute)
								.values(slice.map((row) => ({ ...row, minute })))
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

	/** Removes what is older than 7 days, and the oldest users over the row cap. */
	prune(now: number): void {
		const since = now - PROCESS_HISTORY_KEEP_MS;
		this.#change(
			() => {
				this.#db.transaction(
					(tx) => {
						tx.delete(processRecorded)
							.where(lt(processRecorded.minute, since))
							.run();
						tx.delete(shareMinute).where(lt(shareMinute.minute, since)).run();
						tx.delete(processMinute)
							.where(lt(processMinute.minute, since))
							.run();
						const rows =
							tx.select({ n: sql<number>`count(*)` }).from(processMinute).get()
								?.n ?? 0;
						if (rows > this.#rowMax)
							tx.delete(processMinute)
								.where(
									sql`rowid in (select rowid from ${processMinute} order by ${processMinute.minute}, rowid limit ${rows - this.#rowMax})`,
								)
								.run();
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
