import type {
	SpeedtestHistory,
	SpeedtestPoints,
	SpeedtestRange,
} from "@neo/shared";
import { formatShortDate, formatTime } from "@/lib/format";
import { percentile } from "./format";

/** What the history charts show and how far back each range reaches. */
export const RANGES: { value: SpeedtestRange; label: string }[] = [
	{ value: "24h", label: "24h" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
	{ value: "1y", label: "1y" },
];

export interface HistorySeries {
	/** Start of each run, ms; a pause's point sits in the middle of the pause. */
	times: number[];
	/** True for the points that stand for a pause between runs, not for a run. */
	pause: boolean[];
	/** Mbps. */
	down: (number | null)[];
	up: (number | null)[];
	/** ms. */
	latency: (number | null)[];
	/** The worse of the loaded latency of the download and of the upload, ms. */
	loaded: (number | null)[];
	jitter: (number | null)[];
}

const mbps = (bps: number | null) => (bps === null ? null : bps / 1e6);

const worse = (a: number | null, b: number | null): number | null =>
	a === null ? b : b === null ? a : Math.max(a, b);

/** A pause is a stretch between two runs longer than this many times the usual spacing of the runs. */
const PAUSE_FACTOR = 2;

/** The median spacing of consecutive times, or 0 when there are fewer than two. */
function medianSpacing(times: number[]): number {
	const spacing: number[] = [];
	for (let i = 1; i < times.length; i += 1)
		spacing.push((times[i] as number) - (times[i - 1] as number));
	return percentile(spacing, 50) ?? 0;
}

/**
 * One point per run, in the order of the history. A failed or skipped run, and a partial run for a value it did not get,
 * is a gap (null) so that the line breaks there instead of pretending. So is a pause between two runs that is longer than
 * twice the usual spacing (neo was off, the schedule was off): the charts place points by index, so the pause gets a point of
 * its own, empty and in the middle of the pause.
 */
export function historySeries(h: SpeedtestHistory): HistorySeries {
	const out: HistorySeries = {
		times: [],
		pause: [],
		down: [],
		up: [],
		latency: [],
		loaded: [],
		jitter: [],
	};
	const usual = medianSpacing(h.runs.map((r) => r.startedAt));
	let before: number | null = null;
	for (const r of h.runs) {
		if (
			usual > 0 &&
			before !== null &&
			r.startedAt - before > usual * PAUSE_FACTOR
		) {
			out.times.push((before + r.startedAt) / 2);
			out.pause.push(true);
			for (const list of [
				out.down,
				out.up,
				out.latency,
				out.loaded,
				out.jitter,
			])
				list.push(null);
		}
		before = r.startedAt;
		const measured = r.status === "ok" || r.status === "partial";
		out.times.push(r.startedAt);
		out.pause.push(false);
		out.down.push(measured ? mbps(r.downBps) : null);
		out.up.push(measured ? mbps(r.upBps) : null);
		out.latency.push(measured ? r.latencyMs : null);
		out.loaded.push(measured ? worse(r.latencyDownMs, r.latencyUpMs) : null);
		out.jitter.push(measured ? r.jitterMs : null);
	}
	return out;
}

export interface BoxStats {
	min: number;
	q1: number;
	median: number;
	q3: number;
	max: number;
}

/** The five numbers of a box plot; null for no values. */
export function boxStats(values: number[]): BoxStats | null {
	const q = (p: number) => percentile(values, p);
	const min = q(0);
	const q1 = q(25);
	const median = q(50);
	const q3 = q(75);
	const max = q(100);
	if (
		min === null ||
		q1 === null ||
		median === null ||
		q3 === null ||
		max === null
	)
		return null;
	return { min, q1, median, q3, max };
}

/** How many requests of each size a full run plans, per direction (Cloudflare's default list; the 100 kB download is 1 + 9). */
const PLANNED: Record<"down" | "up", Record<number, number>> = {
	down: { 1e5: 10, 1e6: 8, 1e7: 6, 2.5e7: 4, 1e8: 3, 2.5e8: 2 },
	up: { 1e5: 8, 1e6: 6, 1e7: 4, 2.5e7: 4, 5e7: 3 },
};

export interface SizeSet {
	bytes: number;
	/** Requests a full run makes of this size. */
	planned: number;
	/** Mbps of each request that was made. */
	values: number[];
}

/** The requests of one direction grouped by size, smallest first; sizes the run never reached (the finish rule) are not listed. */
export function setsOf(points: SpeedtestPoints, dir: "down" | "up"): SizeSet[] {
	const bySize = new Map<number, number[]>();
	for (const p of points.bandwidth) {
		if (p.dir !== dir) continue;
		const list = bySize.get(p.bytes) ?? [];
		list.push(p.bps / 1e6);
		bySize.set(p.bytes, list);
	}
	return [...bySize.entries()]
		.sort(([a], [b]) => a - b)
		.map(([bytes, values]) => ({
			bytes,
			planned: PLANNED[dir][bytes] ?? values.length,
			values,
		}));
}

/** A top and horizontal grid lines at round numbers above the largest value (three lines). */
export function axisOf(top: number): { max: number; ticks: number[] } {
	const raw = Math.max(top, 1) * 1.1;
	const mag = 10 ** Math.floor(Math.log10(raw / 3));
	const step =
		([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
			.map((m) => m * mag)
			.find((s) => s * 3 >= raw) as number) ?? 10 * mag;
	const round = (n: number) => Math.round(n * 100) / 100;
	return {
		max: round(step * 3),
		ticks: [round(step), round(step * 2), round(step * 3)],
	};
}

const clock = (t: number) => formatTime(t);
const day = (t: number) => formatShortDate(t);

/**
 * The time of a point for the tooltip, and the three labels under the axis. The points are placed by index, so the labels are
 * the times of the points at the start, in the middle (by index) and at the end. Labels that read the same (every run on one
 * day) get the clock time too, and the ones that still read the same are listed once.
 */
export function timeLabels(
	times: number[],
	range: SpeedtestRange,
	pause: boolean[] = [],
): { tips: string[]; axis: string[] } {
	const tips = times.map((t, i) =>
		pause[i] ? `No tests, ${day(t)}` : `${day(t)} ${clock(t)}`,
	);
	if (times.length === 0) return { tips, axis: [] };
	const at = [
		times[0] as number,
		times[Math.floor((times.length - 1) / 2)] as number,
		times[times.length - 1] as number,
	];
	const short = range === "24h";
	let axis = at.map((t) => (short ? clock(t) : day(t)));
	if (new Set(axis).size < axis.length)
		axis = at.map((t) => `${day(t)} ${clock(t)}`);
	return { tips, axis: [...new Set(axis)] };
}

export const maxOf = (...lists: (number | null)[][]): number =>
	Math.max(0, ...lists.flat().map((v) => v ?? 0));
