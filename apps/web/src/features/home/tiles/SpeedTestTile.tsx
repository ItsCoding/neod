import type { TileSize } from "@neo/shared";
import { Spark } from "@/components/charts/Spark";
import { Button } from "@/components/ui/button";
import { timeAgo } from "@/features/settings/format";
import { formatMbps, formatMs } from "@/features/speedtest/format";
import {
	useHistory,
	useLatestRun,
	useRunNow,
	useSpeedtestState,
} from "@/features/speedtest/queries";
import { useFeatures } from "@/lib/features";
import { useTileActive } from "./home-data";
import { TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";

function SpeedTestBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("activity") === true;
	const active = useTileActive() && on;
	const state = useSpeedtestState();
	const latest = useLatestRun(active);
	const history = useHistory("24h");
	const run = useRunNow();
	if (latest.isPending || state.isPending)
		return <TileLoading icon="gauge" title="Speed test" />;
	const running = state.data?.running ?? null;
	const last = latest.data;
	const down = (history.data?.runs ?? [])
		.filter((r) => r.downBps !== null)
		.map((r) => (r.downBps as number) / 1e6)
		.reverse();
	const runButton = (
		<Button
			size="sm"
			variant="secondary"
			icon="play"
			loading={run.isPending || running !== null}
			onClick={() => run.mutate()}
		>
			{running ? "Running…" : "Run now"}
		</Button>
	);
	return (
		<div className="hm-body">
			<TileHead
				icon="gauge"
				title="Speed test"
				aside={last ? timeAgo(last.finishedAt ?? last.startedAt) : undefined}
			/>
			{last ? (
				size === "1x1" ? (
					<>
						<div className="hm-big">
							<b>{formatMbps(last.downBps)}</b>
							<small>down</small>
						</div>
						<div className="hm-ms">
							{formatMbps(last.upBps)} up · {formatMs(last.latencyMs)}
						</div>
					</>
				) : (
					<div className="hm-split">
						<div>
							<div className="hm-big">
								<b>{formatMbps(last.downBps)}</b>
								<small>down</small>
							</div>
							<div className="hm-ms">
								{formatMbps(last.upBps)} up · {formatMs(last.latencyMs)} ping
							</div>
						</div>
						<div className="hm-chart">
							{down.length > 1 ? (
								<Spark
									data={down}
									height={48}
									ariaLabel="Download speed over the last 24 hours"
								/>
							) : (
								<p className="hm-empty">Not enough runs for a line yet.</p>
							)}
						</div>
					</div>
				)
			) : (
				<p className="hm-empty">No speed test has run yet.</p>
			)}
			<div className="hm-act">{runButton}</div>
		</div>
	);
}

export const speedTestTile: TileDef = {
	kind: "speed-test",
	title: "Speed test",
	blurb: "The latest result against Cloudflare, its history, and Run now.",
	icon: "gauge",
	sizes: ["1x1", "2x1"],
	defaultSize: "1x1",
	feature: "activity",
	featureOff: "Needs the Network app, which is off on this host.",
	component: ({ size }) => <SpeedTestBody size={size} />,
	open: () => "/network/speed",
};
