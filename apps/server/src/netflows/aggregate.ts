import { type AggRow, MAX_ROWS_PER_MESSAGE } from "./ipc.js";

// The 5-second windows of the parser child. Rows are keyed by the conntrack tuple as neo needs it to attribute a flow (the
// original source and destination, the port, the reply addresses, the connmark), not by the ephemeral source port, so a
// busy client gives a few rows. A hostile or broken source could still make a row per key: the number of keys in a window is
// capped, and the rest is folded into an "other" row per source (and mark) that shows only that something went on.

export const WINDOW_MS = 5_000;
export const MAX_KEYS_PER_WINDOW = 20_000;

export interface Observed {
	proto: string;
	src: string;
	dst: string;
	dport: number;
	rsrc: string;
	rdst: string;
	mark: number;
	bytesOrig: number;
	bytesReply: number;
	flows: number;
	ts: number;
}

export interface Window {
	/** The start of the window, ms since the epoch. */
	window: number;
	lossy: boolean;
	rows: AggRow[];
}

export class Aggregator {
	private rows = new Map<string, AggRow>();
	private start: number;
	private lossy = false;
	/** Keys that did not fit and went into an "other" row (counted over the life of the aggregator). */
	overflowed = 0;

	constructor(
		now: number,
		private readonly maxKeys = MAX_KEYS_PER_WINDOW,
	) {
		this.start = now;
	}

	add(o: Observed): void {
		const key = `${o.proto}|${o.src}|${o.dst}|${o.dport}|${o.rsrc}|${o.rdst}|${o.mark}`;
		let row = this.rows.get(key);
		if (!row) {
			if (this.rows.size >= this.maxKeys) {
				this.overflowed++;
				this.addOther(o);
				return;
			}
			row = this.fresh(o);
			this.rows.set(key, row);
		}
		this.merge(row, o);
	}

	markLossy(): void {
		this.lossy = true;
	}

	/** Whether the window that is open is already marked lossy. */
	get isLossy(): boolean {
		return this.lossy;
	}

	get windowStart(): number {
		return this.start;
	}

	/** Ends the window: its rows, or null when nothing happened. The next window starts at `now`. */
	flush(now: number): Window | null {
		const out: Window = {
			window: this.start,
			lossy: this.lossy,
			rows: [...this.rows.values()],
		};
		this.rows = new Map();
		this.lossy = false;
		this.start = now;
		return out.rows.length === 0 && !out.lossy ? null : out;
	}

	/** The rows of a window in messages that neo accepts. */
	static chunks(w: Window): Window[] {
		const out: Window[] = [];
		for (let i = 0; i < w.rows.length; i += MAX_ROWS_PER_MESSAGE)
			out.push({
				window: w.window,
				lossy: w.lossy,
				rows: w.rows.slice(i, i + MAX_ROWS_PER_MESSAGE),
			});
		return out.length > 0 ? out : [w];
	}

	private fresh(o: Observed): AggRow {
		return {
			proto: o.proto,
			src: o.src,
			dst: o.dst,
			dport: o.dport,
			rsrc: o.rsrc,
			rdst: o.rdst,
			mark: o.mark,
			bytesOrig: 0,
			bytesReply: 0,
			flows: 0,
			firstTs: o.ts,
			lastTs: o.ts,
		};
	}

	private merge(row: AggRow, o: Observed): void {
		row.bytesOrig += o.bytesOrig;
		row.bytesReply += o.bytesReply;
		row.flows += o.flows;
		if (o.ts < row.firstTs) row.firstTs = o.ts;
		if (o.ts > row.lastTs) row.lastTs = o.ts;
	}

	private addOther(o: Observed): void {
		// one "other" row per source and mark; when even those pile up, one per mark
		let key = `other|${o.src}||0|||${o.mark}`;
		if (
			!this.rows.has(key) &&
			this.rows.size >= this.maxKeys + this.maxKeys / 10
		)
			key = `other|||0|||${o.mark}`;
		let row = this.rows.get(key);
		if (!row) {
			row = this.fresh({
				...o,
				proto: "other",
				dst: "",
				dport: 0,
				rsrc: "",
				rdst: "",
				src: key.startsWith("other|||") ? "" : o.src,
			});
			this.rows.set(key, row);
		}
		this.merge(row, o);
	}
}
