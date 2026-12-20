import { useState } from "react";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { Refreshing } from "@/components/ui/refreshing";
import { Segmented } from "@/components/ui/segmented";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { EventsTimeline } from "./EventsTimeline";
import { bytes, METRIC_LABEL, type Metric, percent, rate } from "./format";
import { HistoryChart, HistoryCollecting, isCollecting } from "./HistoryChart";
import { HardwareTiles } from "./hardware";
import { SourceNotes } from "./SourceNotes";
import { useActivityHistory, useActivityLive } from "./useActivity";
import { WhoUsesWhat } from "./WhoUsesWhat";
import { useWidgets, type WidgetId } from "./widgets";

const RANGES = [
	{ value: "1h", label: "1 h" },
	{ value: "24h", label: "24 h" },
	{ value: "7d", label: "7 d" },
	{ value: "30d", label: "30 d" },
] as const;
type Range = (typeof RANGES)[number]["value"];

const WIDGET_TEXT: Record<WidgetId, [string, string]> = {
	cpu: ["CPU", "Host CPU use"],
	memory: ["Memory", "Memory in use"],
	network: ["Network", "Receive and send rate"],
};

function Tile({ k, v, sub }: { k: string; v: string; sub?: string }) {
	return (
		<div className="act-tile card">
			<span>{k}</span>
			<b>{v}</b>
			{sub ? <em>{sub}</em> : null}
		</div>
	);
}

/** Overview: the host at a glance, who uses what, the host's saved history, and the events timeline. */
export function OverviewTab() {
	const live = useActivityLive();
	const features = useFeatures();
	const timeZone = useHostInfo().data?.timeZone;
	const [range, setRange] = useState<Range>("1h");
	const history = useActivityHistory("host", "host", range);
	const [widgets, setWidget] = useWidgets();
	const snapshot = live.latest;
	const host = snapshot?.rows.find((r) => r.kind === "host");
	const sources = snapshot?.sources;
	const days = range === "7d" || range === "30d";
	const needs: ("cgroups" | "docker" | "libvirt")[] = [
		"cgroups",
		...(features?.includes("docker") ? (["docker"] as const) : []),
		...(features?.includes("machines") ? (["libvirt"] as const) : []),
	];
	return (
		<div className="act-overview">
			<SourceNotes sources={sources} only={needs} />
			<section className="act-tiles" aria-label="The host now">
				{host ? (
					<>
						<Tile
							k="CPU"
							v={percent(host.cpuPct)}
							sub={
								snapshot?.hostCpuCount
									? `${snapshot.hostCpuCount} cores`
									: undefined
							}
						/>
						<Tile
							k="Memory"
							v={bytes(host.memBytes)}
							sub={host.totalBytes ? `of ${bytes(host.totalBytes)}` : undefined}
						/>
						<Tile
							k="Disk I/O"
							v={rate(host.ioReadBps + host.ioWriteBps)}
							sub={`read ${rate(host.ioReadBps)}`}
						/>
						<Tile
							k="Network"
							v={rate(host.netRxBps + host.netTxBps)}
							sub={`in ${rate(host.netRxBps)}`}
						/>
						<HardwareTiles />
					</>
				) : (
					<div className="card act-tile" aria-busy="true">
						<Skeleton lines={2} />
					</div>
				)}
			</section>
			<Card title="Who uses what" subtitle="Share of the host, right now">
				{snapshot ? (
					<WhoUsesWhat rows={snapshot.rows} />
				) : (
					<Skeleton lines={4} />
				)}
			</Card>
			<Card
				title="The host over time"
				subtitle="Saved history, kept across restarts"
				actions={
					<Segmented
						label="Time range"
						options={RANGES.map((r) => ({ value: r.value, label: r.label }))}
						value={range}
						onValueChange={(v) => setRange(v as Range)}
					/>
				}
			>
				<Refreshing active={history.isPlaceholderData}>
					{!history.isPending && isCollecting(history.data ?? []) ? (
						<HistoryCollecting name="the host" />
					) : (
						<div className="act-charts">
							{(["cpu", "memory", "disk", "network"] as Metric[]).map((m) => (
								<div key={m} className="act-chart">
									<h2>{METRIC_LABEL[m]}</h2>
									{history.isPending ? (
										<div className="skel skel-block" aria-hidden="true" />
									) : (
										<HistoryChart
											points={history.data ?? []}
											metric={m}
											timeZone={timeZone}
											name={`the host ${METRIC_LABEL[m]}`}
											withDay={days}
										/>
									)}
								</div>
							))}
						</div>
					)}
				</Refreshing>
			</Card>
			<Card
				title="Events"
				subtitle="Deploys, restarts, machine changes, backups, updates"
			>
				<EventsTimeline />
			</Card>
			{features?.includes("desktop") ? (
				<Card
					title="On the desktop"
					subtitle="Small live cards on the Desktop view, kept on this device"
				>
					{(Object.keys(WIDGET_TEXT) as WidgetId[]).map((id) => (
						<Switch
							key={id}
							label={WIDGET_TEXT[id][0]}
							desc={WIDGET_TEXT[id][1]}
							checked={widgets[id]}
							onChange={(e) => setWidget(id, e.target.checked)}
						/>
					))}
				</Card>
			) : null}
		</div>
	);
}
