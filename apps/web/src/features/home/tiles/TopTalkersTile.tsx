import type { LanTopology, TileSize } from "@neo/shared";
import { bytes } from "@/features/activity/format";
import { useConnectivity } from "@/features/connectivity/queries";
import { deviceHref } from "@/features/network/devices-model";
import { NetworkGraph } from "@/features/network/overview/NetworkGraph";
import { useLanGraph, useLanTopology } from "@/features/network/queries";
import { TrafficOff } from "./NetworkGlobeTile";
import { More, RowLink, rowsBy, TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";
import { topTalkers } from "./talkers";
import { useTrafficData, useTrafficNeed } from "./traffic";

const ROWS = { "1x2": 8, "2x2": 3, row: 5 } as const;

function TopTalkersBody({ size }: { size: TileSize }) {
	const { status, query } = useTrafficData();
	const topology = useLanTopology();
	if (!status.data) return <TileLoading icon="share-2" title="Top talkers" />;
	if (!status.data.enabled)
		return <TrafficOff icon="share-2" title="Top talkers" />;
	const talkers = topTalkers(
		query.data?.rows ?? [],
		topology.data?.devices ?? [],
	);
	const shown = talkers.slice(0, rowsBy(size, ROWS));
	const max = Math.max(1, ...talkers.map((t) => t.bytesIn + t.bytesOut));
	const large = size === "2x2" || size === "row";
	const list = query.isPending ? (
		<TileLoading icon="share-2" title="Devices" />
	) : shown.length === 0 ? (
		<p className="hm-empty">No device traffic in the last hour.</p>
	) : (
		<ul className="hm-list hm-talkers">
			{shown.map((t) => (
				<li key={t.ip}>
					<RowLink
						href={
							t.mac
								? deviceHref(t.mac)
								: `/network/traffic?q=${encodeURIComponent(t.ip)}`
						}
					>
						<span className="hm-rn">{t.name}</span>
						<span className="hm-rs">{bytes(t.bytesIn + t.bytesOut)}</span>
					</RowLink>
					<span className="hm-bar" aria-hidden="true">
						<i
							style={{ width: `${((t.bytesIn + t.bytesOut) / max) * 100}%` }}
						/>
					</span>
				</li>
			))}
		</ul>
	);
	return (
		<div className="hm-body">
			<TileHead
				icon="share-2"
				title="Top talkers"
				aside={`${talkers.length} devices, 1 h`}
			/>
			{/* the full row lays the list and the map side by side; the large square stacks them */}
			<div className={`hm-talk is-${size}`}>
				<div className="hm-talk-list">
					{list}
					<More count={talkers.length - shown.length} />
				</div>
				{large && topology.data ? (
					<div className="hm-graph">
						<TalkersGraph
							topology={topology.data}
							height={size === "row" ? 96 : 150}
						/>
					</div>
				) : null}
			</div>
		</div>
	);
}

export const topTalkersTile: TileDef = {
	kind: "top-talkers",
	title: "Top talkers",
	blurb:
		"The devices that talked most with this host in the last hour; large, with the network map.",
	icon: "share-2",
	sizes: ["1x2", "2x2", "row"],
	defaultSize: "1x2",
	feature: "activity",
	featureOff: "Needs the Network app, which is off on this host.",
	useNeeds: useTrafficNeed,
	component: ({ size }) => <TopTalkersBody size={size} />,
	open: () => "/network",
};

/** The network map of the large tile; the connectivity watch and the saved positions are asked only when it is drawn. */
function TalkersGraph({
	topology,
	height,
}: {
	topology: LanTopology;
	height: number;
}) {
	const positions = useLanGraph();
	const { status } = useConnectivity();
	return (
		<NetworkGraph
			topology={topology}
			positions={positions.data ?? {}}
			internet={status?.internet.state ?? "unknown"}
			embedded={{ height }}
		/>
	);
}
