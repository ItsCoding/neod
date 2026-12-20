import type { NewDestination } from "@neo/shared";
import type { Db } from "../db/open.js";

// "New destination" (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.7): the first time an owner is seen to talk
// to a destination. The key of a destination is a DNS name that the owner itself asked for (a name an address merely appeared
// with could be forged), else the address. Everything first seen during the learning period after "Turn on" is learned, never
// "new". A new key stays new for a week unless it is dismissed.

export const NEW_WINDOW_MS = 7 * 86_400_000;
export const DAY_MS = 86_400_000;
export const SEEN_RETENTION_MS = 90 * DAY_MS;
export const LEARNING_MS = 24 * 3_600_000;
const TOUCH_EVERY_MS = 3_600_000;
const MAX_KNOWN = 200_000;
export const MAX_NEW_LISTED = 500;
/**
 * New keys one owner can add in a day (UTC). A VM that contacts 100,000 addresses (a torrent client, a scan from a compromised
 * container) gets this many rows and one marker row, not a row for each: the badge and the Home item stay readable and the
 * table stays small.
 */
export const MAX_NEW_PER_OWNER_DAY = 200;
/**
 * Keys one owner can have learned in a day (UTC). What is first seen during the learning period is never "new", so it does
 * not count against `MAX_NEW_PER_OWNER_DAY` (a busy owner would otherwise learn 200 destinations and see the rest as new when
 * learning ends); it has this larger bound instead, so a scan during learning cannot flood the table. Nothing is shown for it,
 * so there is no marker row.
 */
export const MAX_LEARNED_PER_OWNER_DAY = 5_000;
/** The rows of the whole table; `prune` removes the keys last seen longest ago beyond it. */
export const MAX_SEEN_ROWS = 250_000;

export interface SeenKey {
	key: string;
	basis: "name" | "ip";
}

/** The key of a destination: its name when the owner asked for it, else the address. */
export function seenKey(
	peer: { name: string; verifiedForOwner: boolean } | null,
	ip: string,
): SeenKey {
	if (peer?.verifiedForOwner && peer.name !== "" && peer.name !== ip)
		return { key: peer.name.toLowerCase(), basis: "name" };
	return { key: ip, basis: "ip" };
}

export interface SeenOptions {
	/** The end of the learning period, or null when none runs. */
	learningUntil: () => number | null;
	/** New keys per owner per day (default `MAX_NEW_PER_OWNER_DAY`). */
	perOwnerDay?: number;
	/** Learned keys per owner per day (default `MAX_LEARNED_PER_OWNER_DAY`). */
	learningPerOwnerDay?: number;
	/** Rows of the whole table (default `MAX_SEEN_ROWS`). */
	maxRows?: number;
}

export class Seen {
	private readonly known = new Map<string, number>();
	/** How many keys an owner has added on a day (`owner\0day\0learned`), read from the table the first time. */
	private readonly perDay = new Map<string, number>();
	private readonly perOwnerDay: number;
	private readonly learningPerOwnerDay: number;
	private readonly maxRows: number;
	private readonly countDay;
	private readonly insert;
	private readonly touch;
	private readonly dismissStmt;

	constructor(
		private readonly db: Db,
		private readonly options: SeenOptions,
	) {
		const sql = db.$client;
		this.perOwnerDay = options.perOwnerDay ?? MAX_NEW_PER_OWNER_DAY;
		this.learningPerOwnerDay =
			options.learningPerOwnerDay ?? MAX_LEARNED_PER_OWNER_DAY;
		this.maxRows = options.maxRows ?? MAX_SEEN_ROWS;
		this.countDay = sql
			.prepare(
				"SELECT count(*) FROM flow_seen WHERE owner = ? AND learned = ? AND first_seen >= ? AND first_seen < ?",
			)
			.pluck();
		this.insert = sql.prepare(
			"INSERT OR IGNORE INTO flow_seen (owner, key, basis, first_seen, last_seen, learned, dismissed) VALUES (?, ?, ?, ?, ?, ?, 0)",
		);
		this.touch = sql.prepare(
			"UPDATE flow_seen SET last_seen = max(last_seen, ?) WHERE owner = ? AND key = ?",
		);
		this.dismissStmt = sql.prepare(
			"UPDATE flow_seen SET dismissed = 1 WHERE owner = ? AND key = ?",
		);
	}

	/** Records that `owner` talked to `key` at `ts`; `isNew` is true only the first time, and not while learning. */
	observe(
		owner: string,
		key: string,
		basis: "name" | "ip",
		ts: number,
	): { isNew: boolean } {
		const id = `${owner}\u0000${key}`;
		const last = this.known.get(id);
		if (last !== undefined) {
			if (ts - last >= TOUCH_EVERY_MS) {
				this.touch.run(ts, owner, key);
				this.known.set(id, ts);
			}
			return { isNew: false };
		}
		if (this.known.size >= MAX_KNOWN) this.known.clear();
		const until = this.options.learningUntil();
		const learned = until !== null && ts < until ? 1 : 0;
		const day = Math.floor(ts / DAY_MS) * DAY_MS;
		const dayId = `${owner}\u0000${day}\u0000${learned}`;
		let added = this.perDay.get(dayId);
		if (added === undefined) {
			if (this.perDay.size >= 10_000) this.perDay.clear();
			added = this.countDay.get(owner, learned, day, day + DAY_MS) as number;
			this.perDay.set(dayId, added);
		}
		const cap = learned === 1 ? this.learningPerOwnerDay : this.perOwnerDay;
		if (added >= cap) {
			// at the cap only a real insert is refused: a key the table already has is known, and its last-seen still moves
			if (this.touch.run(ts, owner, key).changes === 1) {
				this.known.set(id, ts);
				return { isNew: false };
			}
		}
		if (added > cap) return { isNew: false };
		if (added === cap) {
			this.perDay.set(dayId, added + 1);
			// nothing is shown for learned keys, so only new keys get a marker
			if (learned === 1) return { isNew: false };
			// the cap is reached: one marker for the day says so, and the rest of the day's new keys are not stored
			this.insert.run(
				owner,
				`More than ${this.perOwnerDay} new destinations on ${new Date(day).toISOString().slice(0, 10)}`,
				"ip",
				ts,
				ts,
				learned,
			);
			return { isNew: false };
		}
		const inserted = this.insert.run(owner, key, basis, ts, ts, learned);
		this.known.set(id, ts);
		if (inserted.changes === 0) {
			this.touch.run(ts, owner, key);
			return { isNew: false };
		}
		this.perDay.set(dayId, added + 1);
		return { isNew: learned === 0 };
	}

	/** The keys that are new now: not learned, not dismissed, first seen within `windowMs` (a day: the badge). `owner\0key`. */
	newKeys(now: number, windowMs: number = DAY_MS): Set<string> {
		const rows = this.db.$client
			.prepare(
				"SELECT owner, key FROM flow_seen WHERE learned = 0 AND dismissed = 0 AND first_seen >= ?",
			)
			.all(now - windowMs) as { owner: string; key: string }[];
		return new Set(rows.map((r) => `${r.owner}\u0000${r.key}`));
	}

	/** How many keys were first seen in the last 24 hours (not during learning). */
	countToday(now: number): number {
		return this.db.$client
			.prepare(
				"SELECT count(*) FROM flow_seen WHERE learned = 0 AND first_seen >= ?",
			)
			.pluck()
			.get(now - DAY_MS) as number;
	}

	list(
		now: number,
		labelOf: (owner: string) => string = (o) => o,
	): NewDestination[] {
		const rows = this.db.$client
			.prepare(
				"SELECT owner, key, basis, first_seen, dismissed FROM flow_seen WHERE learned = 0 AND first_seen >= ? ORDER BY first_seen DESC LIMIT ?",
			)
			.all(now - NEW_WINDOW_MS, MAX_NEW_LISTED) as {
			owner: string;
			key: string;
			basis: "name" | "ip";
			first_seen: number;
			dismissed: number;
		}[];
		return rows.map((r) => ({
			owner: r.owner,
			ownerLabel: labelOf(r.owner),
			key: r.key,
			basis: r.basis,
			firstSeen: r.first_seen,
			dismissed: r.dismissed === 1,
		}));
	}

	dismiss(owner: string, key: string): void {
		this.dismissStmt.run(owner, key);
	}

	/** Drops what is remembered in memory (after a transaction that included `observe` was rolled back). */
	forgetMemory(): void {
		this.known.clear();
		this.perDay.clear();
	}

	/** Forgets what was seen (used by "Delete history"); the next destinations are learned again only if a learning period runs. */
	clear(): void {
		this.db.$client.prepare("DELETE FROM flow_seen").run();
		this.forgetMemory();
	}

	prune(now: number): number {
		const sql = this.db.$client;
		let n = sql
			.prepare("DELETE FROM flow_seen WHERE last_seen < ?")
			.run(now - SEEN_RETENTION_MS).changes;
		const count = sql
			.prepare("SELECT count(*) FROM flow_seen")
			.pluck()
			.get() as number;
		if (count > this.maxRows)
			// the keys last seen longest ago go first
			n += sql
				.prepare(
					"DELETE FROM flow_seen WHERE rowid IN (SELECT rowid FROM flow_seen ORDER BY last_seen ASC LIMIT ?)",
				)
				.run(count - this.maxRows).changes;
		if (n > 0) this.forgetMemory();
		return n;
	}

	// ---- the owners that asked to be told ----

	setAlert(owner: string, on: boolean, now: number): void {
		if (on)
			this.db.$client
				.prepare(
					"INSERT INTO flow_alert (owner, updated_at) VALUES (?, ?) ON CONFLICT (owner) DO UPDATE SET updated_at = excluded.updated_at",
				)
				.run(owner, now);
		else
			this.db.$client
				.prepare("DELETE FROM flow_alert WHERE owner = ?")
				.run(owner);
	}

	alertOwners(): string[] {
		return this.db.$client
			.prepare("SELECT owner FROM flow_alert ORDER BY owner")
			.pluck()
			.all() as string[];
	}

	/** For each owner with "Tell me" on: how many new, undismissed destinations wait. Owners with none are left out. */
	pendingByOwner(now: number): Map<string, number> {
		const rows = this.db.$client
			.prepare(
				`SELECT s.owner AS owner, count(*) AS n FROM flow_seen s JOIN flow_alert a ON a.owner = s.owner
				 WHERE s.learned = 0 AND s.dismissed = 0 AND s.first_seen >= ? GROUP BY s.owner`,
			)
			.all(now - NEW_WINDOW_MS) as { owner: string; n: number }[];
		return new Map(rows.map((r) => [r.owner, r.n]));
	}
}
