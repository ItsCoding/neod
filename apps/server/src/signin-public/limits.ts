// How often a sender may do something. In memory, and bounded: a flood of new addresses costs no more than `keys` rows.

import { stillRuns } from "@neo/shared";

/** Wrong secrets of one app in this window after which only its right secret is taken to neod. */
export const WRONG_SECRETS_PER_APP = 200;
export const WRONG_SECRETS_WINDOW_MS = 10 * 60_000;
/** How often a secret that does not match is looked up again then: it may have been made anew. */
export const SECRET_LOOK_EVERY_MS = 10_000;

export class Counter {
	private readonly rows = new Map<string, { count: number; until: number }>();

	/** `max` in a window of `ms` that starts with the first one counted. */
	constructor(
		private readonly max: number,
		private readonly ms: number,
		private readonly keys = 10_000,
	) {}

	private row(key: string) {
		const row = this.rows.get(key);
		if (row && stillRuns(row.until, Date.now(), this.ms)) return row;
		this.rows.delete(key);
		return undefined;
	}

	/** True when `key` has had its share. */
	spent(key: string): boolean {
		return (this.row(key)?.count ?? 0) >= this.max;
	}

	count(key: string): void {
		const row = this.row(key);
		if (row) {
			row.count += 1;
			return;
		}
		if (this.rows.size >= this.keys) {
			// the oldest window goes
			const oldest = this.rows.keys().next().value;
			if (oldest !== undefined) this.rows.delete(oldest);
		}
		this.rows.set(key, { count: 1, until: Date.now() + this.ms });
	}

	/** Takes back one that was counted and turned out not to count. */
	giveBack(key: string): void {
		const row = this.row(key);
		if (row && row.count > 0) row.count -= 1;
	}
}
