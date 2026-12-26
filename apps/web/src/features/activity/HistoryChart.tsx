import { type ActivityPoint, withGaps } from "@neo/shared";
import {
	type Series,
	TimeSeriesChart,
} from "@/components/charts/TimeSeriesChart";
import type { Gaps } from "./box-context";
import type { Metric } from "./format";
import { clock } from "./format";

const MIB = 1e6;
const GIB = 1e9;

/** A ceiling with headroom over the highest value, never below `floor`. */
const ceil = (values: number[], floor: number) =>
	Math.max(floor, ...values) * 1.15;

/** Fewer than two points cannot draw a line. */
export const isCollecting = (points: ActivityPoint[]) => points.length < 2;

/** The notice for a history that has no line yet. A card with several charts shows it once, not once per chart (P-69). */
export function HistoryCollecting({ name }: { name: string }) {
	return (
		<p className="dim act-collecting">
			History for {name} is still being collected: the first points appear after
			a minute.
		</p>
	);
}

/** The points with their times, and null for every step of a hole: the chart breaks its line there. */
function laidOut(
	points: ActivityPoint[],
	gaps: Gaps | undefined,
): { at: number; point: ActivityPoint | null }[] {
	if (!gaps) return points.map((point) => ({ at: point.at, point }));
	let at = points[0]?.at ?? 0;
	return withGaps(points, gaps.stepMs, gaps.now).map((point) => {
		at = point ? point.at : at + gaps.stepMs;
		return { at, point };
	});
}

const present = (data: (number | null)[]): number[] =>
	data.filter((v): v is number => v !== null);

/**
 * One saved series as a chart: CPU as a share of the host, memory in MB or GB, disk and network as read and write (or
 * received and sent) in MB/s. Fewer than two points say the history is still being collected instead of drawing nothing.
 */
export function HistoryChart({
	points,
	metric,
	timeZone,
	height = 96,
	name,
	withDay = false,
	gaps,
}: {
	points: ActivityPoint[];
	metric: Metric;
	timeZone?: string;
	height?: number;
	/** Whose numbers these are, for the chart's accessible name. */
	name: string;
	/** The range spans days: the time labels carry the date. */
	withDay?: boolean;
	/** Draw the holes of the history as holes (a second box's). */
	gaps?: Gaps | undefined;
}) {
	if (isCollecting(points)) return <HistoryCollecting name={name} />;
	const slots = laidOut(points, gaps);
	const times = slots.map((s) => clock(s.at, timeZone, withDay));
	const xlabels = [
		times[0] ?? "",
		times[Math.floor(times.length / 2)] ?? "",
		times.at(-1) ?? "",
	];
	const values = (of: (p: ActivityPoint) => number) =>
		slots.map((s) => (s.point ? of(s.point) : null));
	let series: Series[];
	let max: number;
	if (metric === "cpu") {
		const data = values((p) => p.cpuPct);
		series = [{ data, label: "CPU", unit: " %", dec: 1 }];
		max = Math.min(100, ceil(present(data), 5));
	} else if (metric === "memory") {
		const top = Math.max(...points.map((p) => p.memBytes));
		const [div, unit] = top >= GIB ? [GIB, " GB"] : [MIB, " MB"];
		const data = values((p) => p.memBytes / div);
		series = [{ data, label: "Memory", unit, dec: div === GIB ? 1 : 0 }];
		max = ceil(present(data), 1);
	} else {
		const [a, b, la, lb] =
			metric === "disk"
				? (["ioReadBps", "ioWriteBps", "Read", "Write"] as const)
				: (["netRxBps", "netTxBps", "Received", "Sent"] as const);
		const first = values((p) => p[a] / 1e6);
		const second = values((p) => p[b] / 1e6);
		series = [
			{ data: first, label: la, unit: " MB/s", dec: 2 },
			{ data: second, label: lb, unit: " MB/s", dec: 2 },
		];
		max = ceil([...present(first), ...present(second)], 0.1);
	}
	return (
		<TimeSeriesChart
			series={series}
			max={max}
			xlabels={xlabels}
			times={times}
			height={height}
			ariaLabel={`${name}: ${series.map((s) => s.label).join(" and ")} over time`}
		/>
	);
}
