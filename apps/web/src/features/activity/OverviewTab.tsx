import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { useFeatures } from "@/lib/features";
import { useShownBox } from "./box-context";
import { EventsTimeline } from "./EventsTimeline";
import { bytes, percent, rate } from "./format";
import { HostHistory } from "./HostHistory";
import { HardwareTiles } from "./hardware";
import { SourceNotes } from "./SourceNotes";
import { useActivityLive } from "./useActivity";
import { WhoUsesWhat } from "./WhoUsesWhat";
import { useWidgets, type WidgetId } from "./widgets";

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

/**
 * Overview: the computer at a glance, who uses what, its saved history, and the events timeline. Events and the desktop's
 * cards are about this server only.
 */
export function OverviewTab() {
	const box = useShownBox();
	const live = useActivityLive();
	const features = useFeatures();
	const [widgets, setWidget] = useWidgets();
	const snapshot = live.latest;
	const host = snapshot?.rows.find((r) => r.kind === "host");
	const sources = snapshot?.sources;
	const needs: ("cgroups" | "docker" | "libvirt")[] = [
		"cgroups",
		...(features?.includes("docker") ? (["docker"] as const) : []),
		...(features?.includes("machines") ? (["libvirt"] as const) : []),
	];
	return (
		<div className="act-overview">
			<SourceNotes sources={sources} only={needs} />
			<section
				className="act-tiles"
				aria-label={box ? `${box.name} now` : "The host now"}
			>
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
			<Card
				title="Who uses what"
				subtitle={`Share of ${box?.name ?? "the host"}, right now`}
			>
				{snapshot ? (
					<WhoUsesWhat rows={snapshot.rows} />
				) : (
					<Skeleton lines={4} />
				)}
			</Card>
			<HostHistory />
			{box ? null : (
				<Card
					title="Events"
					subtitle="Deploys, restarts, machine changes, backups, updates"
				>
					<EventsTimeline />
				</Card>
			)}
			{!box && features?.includes("desktop") ? (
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
