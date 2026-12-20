import type { Timers } from "../service.js";

/**
 * A clock and timers that only move when a test says so (`advance` runs what is due, in order, and lets promises settle).
 * Shared by the tests of the approval modules.
 */
export class FakeTime {
	now: number;
	#next = 1;
	readonly #pending = new Map<number, { at: number; fn: () => void }>();
	readonly clock = () => this.now;
	readonly timers: Timers = {
		setTimeout: (fn, ms) => {
			const id = this.#next++;
			this.#pending.set(id, { at: this.now + ms, fn });
			return id;
		},
		clearTimeout: (handle) => {
			this.#pending.delete(handle as number);
		},
	};

	constructor(start = 1_000_000) {
		this.now = start;
	}

	get pending(): number {
		return this.#pending.size;
	}

	/** Moves the time and fires every timer that is due, oldest first (timers set meanwhile too). */
	advance(ms: number): void {
		const target = this.now + ms;
		for (;;) {
			const due = [...this.#pending.entries()]
				.filter(([, t]) => t.at <= target)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			this.#pending.delete(due[0]);
			this.now = Math.max(this.now, due[1].at);
			due[1].fn();
		}
		this.now = target;
	}

	/** Like `advance`, then lets promises and real socket I/O settle. */
	async run(ms: number): Promise<void> {
		const target = this.now + ms;
		for (;;) {
			const due = [...this.#pending.entries()]
				.filter(([, t]) => t.at <= target)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			this.#pending.delete(due[0]);
			this.now = Math.max(this.now, due[1].at);
			due[1].fn();
			await settle();
		}
		this.now = target;
		await settle();
	}
}

export async function settle(rounds = 20): Promise<void> {
	for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}
