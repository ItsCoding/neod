import type { HardwarePoint } from "@neo/shared";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { clock } from "../format";
import { clockSeconds } from "./format";
import { alignLines } from "./series";

export type HwRange = "live" | "1h" | "24h" | "7d" | "30d";

export type HwLine = { label: string; points: readonly HardwarePoint[] };

/**
 * One or more series as a chart. The first line is the accent line, the others are muted (the tooltip names each one). `scale`
 * divides the values (bytes to MB); `max` fixes the top (100 for a percent), otherwise it is the highest value plus headroom,
 * never below `floor`. Fewer than two points say the history is still being collected instead of drawing nothing.
 */
export function HwChart({
	title,
	lines,
	unit,
	dec = 1,
	scale = 1,
	max,
	floor = 1,
	ticks,
	range,
	timeZone,
	height = 96,
}: {
	title: string;
	lines: HwLine[];
	unit: string;
	dec?: number;
	scale?: number;
	max?: number;
	floor?: number;
	ticks?: number[];
	range: HwRange;
	timeZone?: string;
	height?: number;
}) {
	const present = lines.filter((l) => l.points.length > 0);
	const aligned = alignLines(
		present.map((l) => ({ name: l.label, points: [...l.points] })),
	);
	if (aligned.times.length < 2) {
		// The live range says it once for the whole tab ("Collecting readings…"); each chart holds its place with a skeleton.
		if (range === "live")
			return (
				<div
					className="skel skel-block"
					style={{ height }}
					aria-hidden="true"
					data-chart={title}
				/>
			);
		return (
			<p className="dim act-collecting">
				History for {title} is still being collected: the first points appear
				after a minute.
			</p>
		);
	}
	const days = range === "7d" || range === "30d";
	const times = aligned.times.map((t) =>
		range === "live" ? clockSeconds(t, timeZone) : clock(t, timeZone, days),
	);
	const xlabels = [
		times[0] ?? "",
		times[Math.floor(times.length / 2)] ?? "",
		times.at(-1) ?? "",
	];
	const series = present.map((l) => ({
		data: (aligned.data.get(l.label) ?? []).map((v) =>
			v === null ? null : v / scale,
		),
		label: l.label,
		unit: unit ? ` ${unit}` : "",
		dec,
	}));
	const values = series.flatMap((s) =>
		s.data.filter((v): v is number => v !== null),
	);
	const top = max ?? Math.max(floor, ...values, ...(ticks ?? [])) * 1.15;
	return (
		<TimeSeriesChart
			series={series}
			max={top}
			ticks={ticks}
			xlabels={xlabels}
			times={times}
			height={height}
			ariaLabel={`${title}: ${series.map((s) => s.label).join(" and ")} over time`}
		/>
	);
}
