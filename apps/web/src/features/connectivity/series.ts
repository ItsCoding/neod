import type { HistoryPoint, HistoryRange } from "@neo/shared";
import { formatShortDateTime, formatTime } from "@/lib/format";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** How long a chart covers and how wide one point is (the server's five minute buckets merged: 5 min, 30 min, 2 h). */
export const RANGE: Record<
	HistoryRange,
	{ windowMs: number; stepMs: number | null; label: string }
> = {
	"1h": { windowMs: HOUR, stepMs: null, label: "Last hour" },
	"24h": { windowMs: DAY, stepMs: 5 * MIN, label: "24 hours" },
	"7d": { windowMs: 7 * DAY, stepMs: 30 * MIN, label: "7 days" },
	"30d": { windowMs: 30 * DAY, stepMs: 120 * MIN, label: "30 days" },
};

export interface ChartData {
	p50: (number | null)[];
	p95: (number | null)[];
	/** Tooltip time per point. */
	times: string[];
	/** Start, middle and end of the axis. */
	xlabels: string[];
	max: number;
	ticks: number[];
	/** Points with at least one probe that was lost. */
	lossPoints: number;
}

const clock = (t: number) => formatTime(t);
const dayAndClock = (t: number) => formatShortDateTime(t);

/**
 * The points of a history as chart series on a regular time axis. A stretch without an answer (the probes failed, or the
 * monitor was off) is a gap in the line, not a straight line across it. The last hour has no fixed step: its points are
 * the probes themselves, in order.
 */
export function buildChart(
	points: readonly HistoryPoint[],
	range: HistoryRange,
	now: number,
): ChartData {
	const { windowMs, stepMs } = RANGE[range];
	const label = range === "1h" || range === "24h" ? clock : dayAndClock;
	let p50: (number | null)[];
	let p95: (number | null)[];
	let times: string[];
	let start = now - windowMs;
	if (stepMs === null) {
		const live = points.filter((p) => p.t >= start);
		p50 = live.map((p) => p.p50Ms);
		p95 = live.map((p) => p.p95Ms);
		times = live.map((p) => clock(p.t));
		start = live[0]?.t ?? start;
	} else {
		const count = Math.floor(windowMs / stepMs);
		const first = Math.floor((now - windowMs) / stepMs) * stepMs + stepMs;
		start = first;
		p50 = new Array(count).fill(null);
		p95 = new Array(count).fill(null);
		times = Array.from({ length: count }, (_, i) => label(first + i * stepMs));
		for (const p of points) {
			const i = Math.floor((p.t - first) / stepMs);
			if (i >= 0 && i < count) {
				p50[i] = p.p50Ms;
				p95[i] = p.p95Ms;
			}
		}
	}
	const seen = [...p50, ...p95].filter((v): v is number => v !== null);
	const top = seen.length ? Math.max(...seen) : 0;
	const max = Math.max(10, Math.ceil((top * 1.15) / 10) * 10);
	return {
		p50,
		p95: range === "1h" ? p50 : p95,
		times,
		xlabels: [label(start), label((start + now) / 2), label(now)],
		max,
		ticks: [Math.round(max / 2), max],
		lossPoints: points.filter((p) => p.okRatio < 1).length,
	};
}
