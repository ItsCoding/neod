import type { TileSize } from "@neo/shared";
import clsx from "clsx";
import { Spark } from "@/components/charts/Spark";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { Skeleton } from "@/components/ui/empty";
import { bytes, percent } from "@/features/activity/format";
import { useActivityLive } from "@/features/activity/useActivity";
import { owners } from "@/features/activity/WhoUsesWhat";
import { useFeatures } from "@/lib/features";
import { formatTime, formatWeekdayTime } from "@/lib/format";
import { RANGE_NAME } from "../series";
import { useHomeData, useTileActive } from "./home-data";
import { type MetricKey, metricCards } from "./metrics";
import { TileHead } from "./parts";

/** The busiest owners (stacks, machines, services) by CPU or by memory: the large load tiles list them under the chart. */
function Consumers({ metric, limit }: { metric: MetricKey; limit: number }) {
	const features = useFeatures();
	const active = useTileActive();
	const live = useActivityLive(
		active && features?.includes("activity") === true,
	);
	const rows = live.latest?.rows;
	if (!rows) return null;
	const value = (r: (typeof rows)[number]) =>
		metric === "memory" ? r.memBytes : r.cpuPct;
	const top = owners(rows)
		.filter((r) => value(r) > 0)
		.sort((a, b) => value(b) - value(a))
		.slice(0, limit);
	return (
		<ul className="hm-top" aria-label="Using the most">
			{top.length === 0 ? (
				<li className="dim">Nothing is using much right now.</li>
			) : (
				top.map((r) => (
					<li key={`${r.kind}:${r.key}`}>
						<span>{r.name}</span>
						<b>{metric === "memory" ? bytes(r.memBytes) : percent(r.cpuPct)}</b>
					</li>
				))
			)}
		</ul>
	);
}

/**
 * One of the four load tiles (CPU, Memory, Disk I/O, Network). Small: the number and a sparkline. Wide and tall: the chart with
 * its axis and the lines under the number. Large: chart and the busiest owners.
 */
export function MetricTile({
	metric,
	size,
}: {
	metric: MetricKey;
	size: TileSize;
}) {
	const { latest, series, range, timeZone } = useHomeData();
	const current = latest ?? series.at(-1);
	if (!current)
		return (
			<div className="hm-body" aria-busy="true">
				<Skeleton lines={3} />
			</div>
		);
	const c = metricCards(current, series)[metric];
	const small = size === "1x1";
	const big = size === "2x2" || size === "row";
	const times = series.map((s) =>
		range === "7d"
			? formatWeekdayTime(s.timestamp, timeZone)
			: formatTime(s.timestamp, timeZone),
	);
	const last = times.length - 1;
	const xlabels =
		times.length >= 3
			? [times[0] ?? "", times[Math.floor(last / 2)] ?? "", times[last] ?? ""]
			: [];
	const number = (
		<div className="hm-big">
			<b>{c.big}</b>
			{c.small ? <small>{c.small}</small> : null}
		</div>
	);
	const chart = small ? (
		<Spark
			data={c.series[0]?.data ?? []}
			max={c.max}
			height={34}
			ariaLabel={`${c.name} history`}
		/>
	) : (
		<TimeSeriesChart
			series={c.series}
			max={c.max}
			times={times}
			xlabels={xlabels}
			height={big ? 118 : size === "1x2" ? 96 : 72}
			ariaLabel={`${c.name} history, ${RANGE_NAME[range].toLowerCase()}`}
		/>
	);
	return (
		<div className={clsx("hm-body hm-metric", `is-${size}`)}>
			<TileHead icon={c.icon} title={c.name} aside={c.em} />
			{size === "2x1" ? (
				<div className="hm-split">
					<div>
						{number}
						{c.bar}
						<div className="hm-ms">{c.sub}</div>
					</div>
					<div className="hm-chart">{chart}</div>
				</div>
			) : (
				<>
					{number}
					{small ? null : c.bar}
					{small ? chart : null}
					<div className="hm-ms">{c.sub}</div>
					{small ? null : <div className="hm-chart">{chart}</div>}
					{big || size === "1x2" ? (
						<Consumers metric={metric} limit={big ? 5 : 3} />
					) : null}
				</>
			)}
		</div>
	);
}
