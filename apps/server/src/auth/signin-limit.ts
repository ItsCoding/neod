import type { Network } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting, signinFailure } from "../db/schema.js";

// Sign-in attempts counted for the account, beside the per-address limiter of `ratelimit.ts`. A known device has a count
// of its own, everybody else shares one per network, and the codes asked with a passkey of unknown browsers share one more.
// It makes the next attempt wait and never locks: the wait ends by itself, the count is forgotten after a day, and
// `neo signin unlock` clears it. Kept in the database, so a restart keeps it and the command line can clear it. The counts
// per address are in the server's memory: `clearAll` leaves a mark in the database, and the server drops them when it sees it.

export const FREE_ATTEMPTS = 10;
export const FIRST_WAIT_MS = 1_000;
export const MAX_WAIT_MS = 5 * 60_000;
export const FORGET_MS = 24 * 60 * 60_000;

/** Codes asked with a passkey by browsers neod does not know: the account counts the code, not the passkey. */
export const PASSKEY_CODE_KEY = "passkey-code";

/** The setting that changes with every `clearAll`. */
const UNLOCK_MARK_KEY = "signin.unlock_mark";

export type SigninKey =
	`network:${Network}` | `device:${string}` | typeof PASSKEY_CODE_KEY;

/** A known device counts for itself; everybody else together, per network. */
export function signinKeyOf(
	network: Network,
	deviceId: string | null | undefined,
): SigninKey {
	return deviceId ? `device:${deviceId}` : `network:${network}`;
}

export interface SigninLimit {
	/** Counts an attempt and returns the count; 0: it has to wait, nothing is counted. One synchronous step. */
	take(key: SigninKey, now: number): number;
	clear(key: SigninKey): void;
	/** Takes back one attempt that `take` counted (its proof was right). Nothing else of the key changes. */
	refund(key: SigninKey): void;
	/** How many keys were cleared. Changes `unlockMark`. */
	clearAll(): number;
	/** A number that goes up with every `clearAll`, from whichever process. */
	unlockMark(): number;
}

/** How long after the last counted attempt the next one may come. */
const waitAfter = (failures: number): number =>
	failures < FREE_ATTEMPTS
		? 0
		: Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (failures - FREE_ATTEMPTS));

export function createSigninLimit(db: Db): SigninLimit {
	const unlockMark = (): number => {
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, UNLOCK_MARK_KEY))
			.get();
		return typeof row?.value === "number" ? row.value : 0;
	};
	return {
		unlockMark,
		take(key, now) {
			// `immediate`: the write lock is taken before the row is read, so a write of the command line cannot come between.
			const counted = db.$client.transaction(() => {
				const row = db
					.select()
					.from(signinFailure)
					.where(eq(signinFailure.key, key))
					.get();
				const lastAt = row ? Math.min(row.lastAt, now) : now;
				// A time from the future (the clock went back) is set to now, so that the wait runs from here.
				if (row && row.lastAt > now)
					db.update(signinFailure)
						.set({ lastAt })
						.where(eq(signinFailure.key, key))
						.run();
				const before = row && now - lastAt < FORGET_MS ? row.failures : 0;
				if (now - lastAt < waitAfter(before)) return 0;
				const failures = before + 1;
				db.insert(signinFailure)
					.values({ key, failures, lastAt: now })
					.onConflictDoUpdate({
						target: signinFailure.key,
						set: { failures, lastAt: now },
					})
					.run();
				return failures;
			});
			return counted.immediate();
		},
		clear(key) {
			db.delete(signinFailure).where(eq(signinFailure.key, key)).run();
		},
		refund(key) {
			const back = db.$client.transaction(() => {
				const row = db
					.select()
					.from(signinFailure)
					.where(eq(signinFailure.key, key))
					.get();
				if (!row) return;
				if (row.failures <= 1)
					db.delete(signinFailure).where(eq(signinFailure.key, key)).run();
				else
					db.update(signinFailure)
						.set({ failures: row.failures - 1 })
						.where(eq(signinFailure.key, key))
						.run();
			});
			back.immediate();
		},
		clearAll() {
			const cleared = db.$client.transaction(() => {
				const value = unlockMark() + 1;
				const updatedAt = Date.now();
				db.insert(setting)
					.values({ key: UNLOCK_MARK_KEY, value, updatedAt })
					.onConflictDoUpdate({
						target: setting.key,
						set: { value, updatedAt },
					})
					.run();
				return db.delete(signinFailure).run().changes;
			});
			return cleared.immediate();
		},
	};
}
