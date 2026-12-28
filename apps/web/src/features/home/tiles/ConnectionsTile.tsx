import type { FlowRow, TileSize } from "@neo/shared";
import { Icon } from "@/components/icons";
import { fmtBytes } from "@/features/network/traffic/format";
import { TrafficOff } from "./NetworkGlobeTile";
import { More, RowLink, rowsBy, TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";
import { useFlowLive, useTrafficData, useTrafficNeed } from "./traffic";

const ACTIVE = { "2x1": 2, "1x2": 5, "2x2": 5 } as const;
const RECENT = { "2x1": 0, "1x2": 4, "2x2": 4 } as const;

const total = (r: FlowRow) => r.bytesIn + r.bytesOut;
const searchHref = (ip: string) =>
	`/network/traffic?q=${encodeURIComponent(ip)}`;

function ConnectionsBody({ size }: { size: TileSize }) {
	const { status, on } = useTrafficData();
	const live = useFlowLive(on);
	if (!status.data) return <TileLoading icon="link" title="Connections" />;
	if (!status.data.enabled)
		return <TrafficOff icon="link" title="Connections" />;
	if (!live.latest) return <TileLoading icon="link" title="Connections" />;
	// the last minute by destination and service, the busiest first
	const rows = [...live.latest.rows].sort((a, b) => total(b) - total(a));
	const shown = rows.slice(0, rowsBy(size, ACTIVE));
	const ticker = live.ticker.slice(0, rowsBy(size, RECENT));
	return (
		<div className="hm-body">
			<TileHead
				icon="link"
				title="Connections"
				aside={`${rows.length} in the last minute`}
			/>
			{shown.length === 0 ? (
				<p className="hm-empty">No connection in the last minute.</p>
			) : (
				<ul className="hm-list" aria-label="Active connections">
					{shown.map((r) => (
						<li
							key={`${r.owner}|${r.direction}|${r.peerIp}|${r.port}|${r.proto}`}
						>
							<RowLink href={searchHref(r.peerIp)}>
								<Icon
									name={r.direction === "out" ? "arrow-up-right" : "arrow-down"}
									size="sm"
								/>
								<span className="hm-rn">
									{r.peerName || r.peerIp}
									<span className="dim"> {r.ownerLabel}</span>
								</span>
								<span className="hm-rs hm-proto">
									{r.proto}/{r.port}
								</span>
								{size === "2x1" ? null : (
									<span className="hm-rs">{fmtBytes(total(r))}</span>
								)}
							</RowLink>
						</li>
					))}
				</ul>
			)}
			<More count={rows.length - shown.length} />
			{ticker.length > 0 ? (
				<ul className="hm-top" aria-label="Recent connections">
					{ticker.map((t) => (
						<li key={`${t.ts}-${t.event}-${t.owner}-${t.peerIp}-${t.port}`}>
							<span>
								{t.event === "NEW" ? "Opened" : "Closed"}{" "}
								{t.peerName || t.peerIp}
							</span>
							<b>{t.ownerLabel}</b>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

export const connectionsTile: TileDef = {
	kind: "connections",
	title: "Connections",
	blurb:
		"The connections of the last minute, and the ones that just opened or closed.",
	icon: "link",
	sizes: ["2x1", "1x2", "2x2"],
	defaultSize: "2x1",
	feature: "activity",
	featureOff: "Needs the Network app, which is off on this host.",
	useNeeds: useTrafficNeed,
	component: ({ size }) => <ConnectionsBody size={size} />,
	open: () => "/network/traffic",
};
