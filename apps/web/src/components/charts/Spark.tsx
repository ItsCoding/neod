import { TimeSeriesChart } from "./TimeSeriesChart";

/** Compact sparkline with area and end dot; no axes, not interactive. */
export function Spark({
	data,
	height = 32,
	max,
	ariaLabel = "Sparkline",
}: {
	data: (number | null)[];
	height?: number;
	max?: number;
	ariaLabel?: string;
}) {
	const top = Math.max(...data.filter((v): v is number => v !== null), 1);
	return (
		<TimeSeriesChart
			spark
			series={[{ data }]}
			max={max ?? top * 1.15}
			height={height}
			ariaLabel={ariaLabel}
		/>
	);
}
