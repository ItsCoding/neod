import type { MachineDetail, VmStatsPoint, VmStatsRange } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { Card } from "@/components/ui/card";
import { SectionHead } from "@/components/ui/page-header";
import { Segmented } from "@/components/ui/segmented";
import {
	formatBytes,
	formatClock,
	formatMemoryMiB,
} from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { useWindowVisible } from "@/lib/window";
import { useLiveStats } from "./useLiveStats";

const RANGES: { value: VmStatsRange; label: string }[] = [
	{ value: "1h", label: "1 h" },
	{ value: "6h", label: "6 h" },
	{ value: "24h", label: "24 h" },
	{ value: "7d", label: "7 d" },
];

const RANGE_NAME: Record<VmStatsRange, string> = {
	"1h": "Last hour",
	"6h": "Last 6 hours",
	"24h": "Last 24 hours",
	"7d": "Last 7 days",
};

const peak = (values: (number | null)[]) =>
	Math.max(1, ...values.filter((v): v is number => v !== null)) * 1.15;

/** The current reading of a card; a dash while the first sample has not arrived (a machine that just started). */
function Now({ big, small }: { big: string | null; small: string }) {
	return (
		<div className="mch-vbig" data-testid="vital-now">
			<b>{big ?? "—"}</b>
			<small>{big === null ? "waiting for the first reading" : small}</small>
		</div>
	);
}

/**
 * CPU, memory, disk and network over a range (`machines.stats`). A stopped machine has no live readings (its counters
 * mean nothing), so it shows no charts; CPU and memory are only drawn for a running machine.
 */
export function VitalsCharts({
	m,
	timeZone,
}: {
	m: MachineDetail;
	timeZone?: string;
}) {
	const [range, setRange] = useState<VmStatsRange>("1h");
	const live = m.state === "running" || m.state === "paused";
	// The last hour comes from the live stream (and stays current); the longer ranges are read again every minute, and
	// the query also covers the hour while the stream is down.
	const stream = useLiveStats(m.name, live);
	const visible = useWindowVisible();
	const stats = useQuery({
		queryKey: ["machines", "stats", m.name, range],
		queryFn: () => trpcClient.machines.stats.query({ name: m.name, range }),
		enabled: live,
		// While the stream feeds the last hour its numbers are not shown, so the query is not read again either.
		// A minimized window does not poll.
		refetchInterval: !visible
			? false
			: range === "1h"
				? stream
					? false
					: 15_000
				: 60_000,
	});
	const points = (range === "1h" && stream ? stream : stats.data) ?? [];
	// Once the stream exists it is the only source of the headline: an empty first snapshot must not show the
	// query's old last point.
	const latest = (stream ? stream.at(-1) : stats.data?.at(-1)) as
		| VmStatsPoint
		| undefined;
	const times = points.map((p) => formatClock(p.at, timeZone));
	const xlabels =
		times.length > 1
			? [
					times[0] ?? "",
					times[Math.floor(times.length / 2)] ?? "",
					times[times.length - 1] ?? "",
				]
			: [];
	const cpu = points.map((p) => p.cpuPercent);
	const memory = points.map((p) => p.memoryUsedMiB);
	const disk = points.map((p) => p.diskReadBps);
	const diskWrite = points.map((p) => p.diskWriteBps);
	const net = points.map((p) => p.netRxBps);
	const netTx = points.map((p) => p.netTxBps);

	return (
		<div className="stack-16">
			<SectionHead
				title="Live usage"
				small={RANGE_NAME[range]}
				actions={
					<Segmented
						label="Range"
						value={range}
						onValueChange={(value) => setRange(value as VmStatsRange)}
						options={RANGES}
					/>
				}
			/>
			{!live ? (
				<p className="dim">
					The machine is off. Readings come back when it runs.
				</p>
			) : (
				<div className="mch-vgrid">
					<Card title="CPU">
						<Now
							big={
								latest?.cpuPercent == null
									? null
									: `${Math.round(latest.cpuPercent)} %`
							}
							small={`of ${m.vcpus} vCPU`}
						/>
						<TimeSeriesChart
							series={[{ data: cpu, unit: "%", dec: 0 }]}
							max={100}
							times={times}
							xlabels={xlabels}
							height={64}
							ariaLabel="CPU over time"
						/>
					</Card>
					<Card title="Memory">
						<Now
							big={
								latest?.memoryUsedMiB == null
									? null
									: formatMemoryMiB(latest.memoryUsedMiB)
							}
							small={`of ${formatMemoryMiB(m.memoryMiB)}`}
						/>
						<TimeSeriesChart
							series={[{ data: memory, unit: " MB", dec: 0 }]}
							max={m.memoryMiB}
							times={times}
							xlabels={xlabels}
							height={64}
							ariaLabel="Memory over time"
						/>
					</Card>
					<Card title="Disk I/O">
						<Now
							big={latest ? `${formatBytes(latest.diskReadBps)}/s` : null}
							small={
								latest
									? `read · ${formatBytes(latest.diskWriteBps)}/s write`
									: ""
							}
						/>
						<TimeSeriesChart
							series={[
								{ data: disk, label: "Read", unit: " B/s", dec: 0 },
								{ data: diskWrite, label: "Write", unit: " B/s", dec: 0 },
							]}
							max={peak([...disk, ...diskWrite])}
							times={times}
							xlabels={xlabels}
							height={64}
							ariaLabel="Disk I/O over time"
						/>
						<p className="dim t12">
							Peak {formatBytes(Math.max(0, ...disk, ...diskWrite))}/s
						</p>
					</Card>
					<Card title="Network">
						<Now
							big={latest ? `${formatBytes(latest.netRxBps)}/s` : null}
							small={
								latest
									? `received · ${formatBytes(latest.netTxBps)}/s sent`
									: ""
							}
						/>
						<TimeSeriesChart
							series={[
								{ data: net, label: "Received", unit: " B/s", dec: 0 },
								{ data: netTx, label: "Sent", unit: " B/s", dec: 0 },
							]}
							max={peak([...net, ...netTx])}
							times={times}
							xlabels={xlabels}
							height={64}
							ariaLabel="Network over time"
						/>
					</Card>
				</div>
			)}
		</div>
	);
}
