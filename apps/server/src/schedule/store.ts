import type { Db } from "../db/open.js";

// The rows of the scheduler: what is to be done when. One row per kind and key. A row is claimed in the database before its
// thing is done, so that it is never done twice: not by a second tick, not after a restart, not with a clock set back.

export interface ScheduleRow {
	key: string;
	at: number;
	/** Ids only. */
	payload: Record<string, string>;
	claimedAt: number | null;
	result: string | null;
}

export type ScheduleStore = ReturnType<typeof createScheduleStore>;

const COLUMNS =
	"select key, at, payload, claimed_at as claimedAt, result from schedule_item where kind = ?";

export function createScheduleStore(db: Db) {
	const client = db.$client;
	const read = (rows: unknown[]): ScheduleRow[] =>
		(rows as (Omit<ScheduleRow, "payload"> & { payload: string })[]).map(
			(row) => {
				let payload: Record<string, string> = {};
				try {
					payload = JSON.parse(row.payload) as Record<string, string>;
				} catch {
					// A damaged row says nothing about what it was for, and is taken away by whoever owns the kind.
				}
				return { ...row, payload };
			},
		);
	const get = client.prepare(`${COLUMNS} and key = ?`);
	const under = client.prepare(
		`${COLUMNS} and key >= ? and key < ? order by key`,
	);
	// `+kind`: by the index of the open rows' times, not through all rows of the kind.
	const due = client.prepare(
		`select key, at, payload, claimed_at as claimedAt, result from schedule_item
			where +kind = ? and claimed_at is null and at <= ? order by at, key limit ?`,
	);
	const withResult = client.prepare(`${COLUMNS} and result like ? order by at`);
	const put = client.prepare(
		`insert into schedule_item (kind, key, at, payload, claimed_at, result) values (?, ?, ?, ?, ?, ?)
			on conflict (kind, key) do update set at = excluded.at where claimed_at is null`,
	);
	const remove = client.prepare(
		"delete from schedule_item where kind = ? and key = ? and claimed_at is null",
	);
	const drop = client.prepare(
		"delete from schedule_item where kind = ? and key = ?",
	);
	const claim = client.prepare(
		"update schedule_item set claimed_at = ?, result = null where kind = ? and key = ? and claimed_at is null and at <= ?",
	);
	const finish = client.prepare(
		"update schedule_item set result = ? where kind = ? and key = ?",
	);
	const again = client.prepare(
		"update schedule_item set claimed_at = null, at = ?, result = ?, payload = coalesce(?, payload) where kind = ? and key = ?",
	);
	const next = client.prepare(
		`select min(at) from schedule_item where claimed_at is null
			and (at > ? or kind not in (select value from json_each(?)))`,
	);
	const settle = client.prepare(
		"update schedule_item set claimed_at = coalesce(claimed_at, ?), result = ? where kind = ? and at <= ? and (claimed_at is null or result is null)",
	);
	const unsettled = client.prepare(
		"update schedule_item set result = ? where kind = ? and result is null and (claimed_at < ? or claimed_at > ?)",
	);
	const unfinished = client.prepare(
		"select 1 from schedule_item where kind = ? and claimed_at is not null and result is null",
	);

	return {
		get: (kind: string, key: string): ScheduleRow | undefined =>
			read(get.all(kind, key))[0],
		/** Every row whose key is from `from` up to, not with, `to`. */
		between: (kind: string, from: string, to: string): ScheduleRow[] =>
			read(under.all(kind, from, to)),
		/** Every row whose key starts so. */
		under: (kind: string, prefix: string): ScheduleRow[] =>
			read(under.all(kind, prefix, `${prefix}\u{10ffff}`)),
		/** Not claimed and its time has come; the earliest first. */
		due: (kind: string, now: number, limit = 100_000): ScheduleRow[] =>
			read(due.all(kind, now, limit)),
		withResult: (kind: string, like: string): ScheduleRow[] =>
			read(withResult.all(kind, like)),
		/** A new row, or another time for one that is not claimed. `done`: it is there only so that it is not done. */
		put(
			kind: string,
			key: string,
			at: number,
			payload: Record<string, string>,
			done?: { claimedAt: number; result: string },
		): void {
			put.run(
				kind,
				key,
				at,
				JSON.stringify(payload),
				done?.claimedAt ?? null,
				done?.result ?? null,
			);
		},
		/** Only a row that is not claimed. */
		remove: (kind: string, key: string): void => {
			remove.run(kind, key);
		},
		drop: (kind: string, key: string): void => {
			drop.run(kind, key);
		},
		/** True for exactly one caller. */
		claim: (kind: string, key: string, now: number): boolean =>
			claim.run(now, kind, key, now).changes === 1,
		finish: (kind: string, key: string, result: string): void => {
			finish.run(result, kind, key);
		},
		/** Nothing was done: claimed anew at `at`. */
		again: (
			kind: string,
			key: string,
			at: number,
			result: string | null,
			payload?: Record<string, string>,
		): void => {
			again.run(
				at,
				result,
				payload ? JSON.stringify(payload) : null,
				kind,
				key,
			);
		},
		/** All that was for up to `until` and is not finished counts as `result`. */
		settle: (
			kind: string,
			until: number,
			now: number,
			result: string,
		): void => {
			settle.run(now, result, kind, until);
		},
		/**
		 * What was claimed and never finished, such as at a stop in between: claimed longer than `longest` before now, so
		 * that what another server is still sending is not taken for lost. Or claimed by a clock that was ahead.
		 */
		unsettled: (
			kind: string,
			result: string,
			now: number,
			longest: number,
		): void => {
			unsettled.run(result, kind, now - longest, now + longest);
		},
		/** Whether something is claimed and not finished. */
		unfinished: (kind: string): boolean =>
			unfinished.get(kind) !== undefined,
		/** The earliest row that is still to be done, or null. Not counted: what `idle` kinds have due at `since`. */
		nextAt: (since = 0, idle: readonly string[] = []): number | null =>
			next.pluck().get(since, JSON.stringify(idle)) as number | null,
	};
}
