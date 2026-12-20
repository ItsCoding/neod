import type { HistoryRange, TargetStatus } from "@neo/shared";
import { useMemo, useState } from "react";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { latencyText, uptimeText } from "./format";
import { useHistory } from "./queries";
import { buildChart, RANGE } from "./series";

const RANGES: HistoryRange[] = ["1h", "24h", "7d", "30d"];

/** Latency of the selected target over a range: the median and the 95th percentile, with gaps where probes were lost. */
export function LatencyCard({
	target,
	now = Date.now(),
}: {
	target: TargetStatus | undefined;
	now?: number;
}) {
	const [range, setRange] = useState<HistoryRange>("24h");
	const history = useHistory(target?.id, range);
	const chart = useMemo(
		() => (history.data ? buildChart(history.data.points, range, now) : null),
		[history.data, range, now],
	);
	const answered = chart?.p50.some((v) => v !== null) ?? false;
	return (
		<Card
			title={target ? `Latency: ${target.name}` : "Latency"}
			subtitle="Time to answer, in milliseconds. Gaps are stretches without an answer."
			actions={
				<Segmented
					label="Range"
					value={range}
					onValueChange={(next) => setRange(next as HistoryRange)}
					options={RANGES.map((r) => ({ value: r, label: RANGE[r].label }))}
				/>
			}
		>
			{!target ? (
				<Empty
					icon="network"
					title="Pick a check"
					text="Select a check in the list to see how fast it answered."
				/>
			) : target.state === "off" ? (
				<Empty
					icon="network"
					title="Nothing to chart"
					text={`${target.detail ?? "This check does not apply on this host."}`}
				/>
			) : history.isError ? (
				<Banner kind="error" title="The history could not be read">
					Try again in a moment.
				</Banner>
			) : !chart ? (
				<div className="cn-chart-skeleton" aria-hidden="true" />
			) : !answered ? (
				<Empty
					icon="network"
					title="No answers in this range"
					text="Either the target did not answer, or the monitor has not seen it for this long yet."
				/>
			) : (
				<>
					<TimeSeriesChart
						series={[
							{ data: chart.p50, label: "Median", unit: " ms", dec: 1 },
							{
								data: chart.p95,
								label: "95th percentile",
								unit: " ms",
								dec: 1,
							},
						]}
						max={chart.max}
						ticks={chart.ticks}
						xlabels={chart.xlabels}
						times={chart.times}
						height={150}
						ariaLabel={`Latency of ${target.name}, ${RANGE[range].label}`}
					/>
					<p className="cn-cap muted t12">
						{range === "1h"
							? "One point per check."
							: "Percentiles are to the width of a bin (the next step up from the value)."}{" "}
						Last 24 hours: median {latencyText(target.p50Ms)}, 95th percentile{" "}
						{latencyText(target.p95Ms)}, {uptimeText(target.uptime.h24)}{" "}
						answered.
						{chart.lossPoints > 0
							? ` ${chart.lossPoints} point${chart.lossPoints === 1 ? "" : "s"} lost at least one check.`
							: ""}
					</p>
				</>
			)}
		</Card>
	);
}
