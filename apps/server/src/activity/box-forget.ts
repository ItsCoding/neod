import { gt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { BOX_TABLES, forgetBoxSlice } from "./store.js";
import { writeWithoutWaiting } from "./tiers.js";

// Removes what is saved about boxes that are not there any more. A history can be large (the box decides how large), and
// this runs on the panel's one thread: it goes in small slices with a pause between them and does not wait for a busy
// database. A slice that failed, or found the database busy, is tried again after a pause that doubles, a few times; what
// is left then, or by a restart, is taken up by the next `run`.

/** The most rows one slice removes. */
export const FORGET_SLICE_MAX = 2000;
const SLICE_MIN = 50;
const SLICE_START = 200;
/** How long a slice is meant to take: how many rows the next one removes goes by how long this one took. */
const SLICE_MS = 8;
const PAUSE_MS = 20;
/** The pause before a slice that did not work is tried again, the first time. */
const RETRY_MS = 2_000;
/** How often in a row it is tried again: the last pause is a little over a minute. */
const RETRIES = 6;
const LOOK_MS = 3_600_000;

export interface BoxForgetterDeps {
	db: Db;
	/** The computers there are; `onChange` is needed by `follow` alone. */
	boxes: {
		list(): readonly { id: string }[];
		onChange?(changed: () => void): () => void;
	};
	onError: (error: unknown) => void;
	/** The last row of a box is gone. */
	onGone?: (box: string) => void;
	timers?: Timers | undefined;
	monotonic?: (() => number) | undefined;
}

const unreffed: Timers = {
	setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class BoxForgetter {
	readonly #deps: BoxForgetterDeps;
	readonly #timers: Timers;
	readonly #now: () => number;
	/** The boxes being removed, of which rows may be left. */
	readonly #left = new Set<string>();
	#size = SLICE_START;
	/** The pause before the next slice; null when none is waited for. */
	#pause: unknown = null;
	/** Slices that did not work, one after another. */
	#failed = 0;
	#hourly: unknown = null;
	#off: (() => void) | undefined;

	constructor(deps: BoxForgetterDeps) {
		this.#deps = deps;
		this.#timers = deps.timers ?? unreffed;
		this.#now = deps.monotonic ?? (() => performance.now());
	}

	/**
	 * Looks for boxes that have rows and are not listed, and removes: the first slice at once, so that a short history is
	 * gone when this returns, the rest one pause after another.
	 */
	run(): void {
		try {
			for (const box of this.#unlisted()) this.#left.add(box);
		} catch (error) {
			this.#deps.onError(error);
		}
		// what waits to be tried again is tried now, and the tries count anew
		if (this.#failed > 0 && this.#pause !== null) {
			this.#timers.clearTimeout(this.#pause);
			this.#pause = null;
		}
		this.#failed = 0;
		if (this.#pause === null) this.#slice();
	}

	/** Its rows are still being removed: nothing new is to be saved under this id until then. */
	holds(box: string): boolean {
		return this.#left.has(box);
	}

	/** Without Activity nothing else calls `run`: at the start, when a computer comes or goes, and every hour. */
	follow(): void {
		const listed = () =>
			this.#deps.boxes
				.list()
				.map((b) => b.id)
				.sort()
				.join();
		let known = listed();
		this.run();
		// a box's link changes often, and says nothing about which boxes there are
		this.#off = this.#deps.boxes.onChange?.(() => {
			const now = listed();
			if (now === known) return;
			known = now;
			this.run();
		});
		const again = () => {
			this.#hourly = this.#timers.setTimeout(() => {
				this.run();
				again();
			}, LOOK_MS);
		};
		again();
	}

	stop(): void {
		this.#off?.();
		this.#off = undefined;
		if (this.#pause !== null) this.#timers.clearTimeout(this.#pause);
		if (this.#hourly !== null) this.#timers.clearTimeout(this.#hourly);
		this.#pause = null;
		this.#hourly = null;
	}

	/**
	 * The boxes with rows that are not listed. One seek for each box and table: reading the boxes of a table through would
	 * take as long as its history is.
	 */
	#unlisted(): string[] {
		const found = new Set<string>();
		for (const table of BOX_TABLES) {
			let after = "";
			for (;;) {
				const next = this.#deps.db
					.select({ box: sql<string | null>`min(${table.box})` })
					.from(table)
					.where(gt(table.box, after))
					.get()?.box;
				if (!next) break;
				found.add(next);
				after = next;
			}
		}
		const listed = new Set(this.#deps.boxes.list().map((b) => b.id));
		return [...found].filter((box) => !listed.has(box));
	}

	/** Removes up to the size of a slice, of one box after another. */
	#slice(): void {
		this.#pause = null;
		const size = this.#size;
		const began = this.#now();
		const gone: string[] = [];
		let room = size;
		let stopped = false;
		for (const box of this.#left) {
			let removed: number | undefined;
			writeWithoutWaiting(
				this.#deps.db,
				() => {
					removed = forgetBoxSlice(this.#deps.db, box, room);
				},
				{ onBusy: () => {}, onError: this.#deps.onError },
			);
			// busy or failed: what is left waits
			if (removed === undefined) {
				stopped = true;
				break;
			}
			if (removed < room) {
				this.#left.delete(box);
				gone.push(box);
			}
			room -= removed;
			if (room === 0) break;
		}
		// only a slice that was full says what one costs
		if (room === 0) {
			const took = Math.max(1, this.#now() - began);
			this.#size = Math.min(
				FORGET_SLICE_MAX,
				Math.max(SLICE_MIN, Math.round((size * SLICE_MS) / took)),
			);
		}
		this.#failed = stopped ? this.#failed + 1 : 0;
		if (this.#left.size > 0 && this.#failed <= RETRIES)
			this.#pause = this.#timers.setTimeout(
				() => this.#slice(),
				stopped ? RETRY_MS * 2 ** (this.#failed - 1) : PAUSE_MS,
			);
		// last: who hears it may call `run`
		for (const box of gone) this.#deps.onGone?.(box);
	}
}
