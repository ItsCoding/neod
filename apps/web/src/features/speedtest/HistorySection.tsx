import type { SpeedtestRange } from "@neo/shared";
import { useMemo, useState } from "react";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Refreshing } from "@/components/ui/refreshing";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { formatRange } from "@/lib/format";
import { formatMbps, formatMs } from "./format";
import { useHistory } from "./queries";
import { RunsTable } from "./RunsTable";
import { axisOf, historySeries, maxOf, RANGES, timeLabels } from "./series";

/**
 * The history of the line: download and upload over time, then latency and jitter, then the table of runs. A failed or skipped
 * run, a value a partial run did not get, and a long pause between runs leave a gap in the lines; the row in the table says why. `onSelect` shows a run in the section above.
 */
export function HistorySection({
	selectedId,
	onSelect,
}: {
	selectedId: string | null;
	onSelect: (id: string) => void;
}) {
	const [range, setRange] = useState<SpeedtestRange>("7d");
	const history = useHistory(range);
	const series = useMemo(
		() => (history.data ? historySeries(history.data) : null),
		[history.data],
	);
	const labels = useMemo(
		() => (series ? timeLabels(series.times, range, series.pause) : null),
		[series, range],
	);
	const runs = history.data?.runs ?? [];
	const speeds = series ? axisOf(maxOf(series.down, series.up)) : null;
	const delays = series
		? axisOf(maxOf(series.latency, series.loaded, series.jitter))
		: null;
	const p = history.data?.p;
	return (
		<>
			<Card
				title="History"
				subtitle="Gaps are tests that failed or were skipped, a value a test did not get, or a pause between tests"
				actions={
					<Segmented
						label="Range"
						value={range}
						onValueChange={(next) => setRange(next as SpeedtestRange)}
						options={RANGES}
					/>
				}
			>
				{history.isError ? (
					<Banner
						kind="error"
						title="The history could not be read"
						action={
							<RetryButton
								loading={history.isFetching}
								onClick={() => void history.refetch()}
							/>
						}
					/>
				) : !series || !labels || !speeds || !delays ? (
					<div className="sp-chart-skeleton" aria-hidden="true" />
				) : runs.length === 0 ? (
					<Empty
						icon="activity"
						title="No tests in this range"
						text="Pick a longer range, or run a test."
					/>
				) : (
					<Refreshing active={history.isPlaceholderData}>
						<div className="stack-16">
							{series.times.length > 1 ? (
								<p className="sp-span muted t12">
									{formatRange(
										series.times[0] as number,
										series.times[series.times.length - 1] as number,
									)}
								</p>
							) : null}
							<div>
								<div className="sp-chart-h">Download and upload</div>
								<TimeSeriesChart
									series={[
										{
											data: series.down,
											label: "Download",
											unit: " Mbps",
											dec: 1,
										},
										{ data: series.up, label: "Upload", unit: " Mbps", dec: 1 },
									]}
									max={speeds.max}
									ticks={speeds.ticks}
									xlabels={labels.axis}
									times={labels.tips}
									height={150}
									ariaLabel={`Download and upload speed in Mbps, ${range}`}
								/>
							</div>
							<div>
								<div className="sp-chart-h">Latency and jitter</div>
								<TimeSeriesChart
									series={[
										{
											data: series.latency,
											label: "Idle latency",
											unit: " ms",
											dec: 1,
										},
										{
											data: series.loaded,
											label: "Loaded latency",
											unit: " ms",
											dec: 1,
										},
										{
											data: series.jitter,
											label: "Jitter",
											unit: " ms",
											dec: 1,
										},
									]}
									max={delays.max}
									ticks={delays.ticks}
									xlabels={labels.axis}
									times={labels.tips}
									height={150}
									ariaLabel={`Idle latency, loaded latency and jitter in milliseconds, ${range}`}
								/>
							</div>
							<p className="sp-typical muted t13">
								Typical: {formatMbps(p?.down?.p50)} down,{" "}
								{formatMbps(p?.up?.p50)} up, {formatMs(p?.latency?.p50)}
							</p>
						</div>
					</Refreshing>
				)}
			</Card>
			{runs.length > 0 ? (
				<RunsTable runs={runs} selectedId={selectedId} onSelect={onSelect} />
			) : null}
		</>
	);
}
