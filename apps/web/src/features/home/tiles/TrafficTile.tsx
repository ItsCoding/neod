import type { TileSize } from "@neo/shared";
import { bytes, rate } from "@/features/activity/format";
import { useLanTopology } from "@/features/network/queries";
import { fmtBytes } from "@/features/network/traffic/format";
import { useHomeData } from "./home-data";
import { TrafficOff } from "./NetworkGlobeTile";
import { More, RowLink, rowsBy, TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";
import { realInterfaces, topTalkers } from "./talkers";
import { useTrafficData, useTrafficNeed } from "./traffic";

const ROWS = { "2x1": 3, "2x2": 5, row: 4 } as const;

function TrafficBody({ size }: { size: TileSize }) {
	const { latest, series } = useHomeData();
	const { status, query } = useTrafficData();
	const topology = useLanTopology();
	if (!status.data) return <TileLoading icon="activity" title="Traffic" />;
	if (!status.data.enabled)
		return <TrafficOff icon="activity" title="Traffic" />;
	const sample = latest ?? series.at(-1);
	const ifaces = realInterfaces(sample?.network ?? []);
	const limit = rowsBy(size, ROWS);
	const talkers = topTalkers(
		query.data?.rows ?? [],
		topology.data?.devices ?? [],
	);
	const shownIfaces = ifaces.slice(0, limit);
	const shownTalkers = talkers.slice(0, limit);
	const kpis = query.data?.kpis;
	return (
		<div className="hm-body">
			<TileHead
				icon="activity"
				title="Traffic"
				aside={
					kpis
						? `${fmtBytes(kpis.bytesIn)} in · ${fmtBytes(kpis.bytesOut)} out, 1 h`
						: undefined
				}
			/>
			<div className={size === "2x2" ? "hm-cols is-stacked" : "hm-cols"}>
				<div className="hm-group">
					<h4>Per interface</h4>
					{shownIfaces.length === 0 ? (
						<p className="hm-empty">No interface reports traffic.</p>
					) : (
						<ul className="hm-list">
							{shownIfaces.map((n) => (
								<li key={n.iface}>
									<RowLink href="/network/traffic">
										<span className="hm-rn">{n.iface}</span>
										<span className="hm-rs">↓ {rate(n.rxBps)}</span>
										<span className="hm-rs">↑ {rate(n.txBps)}</span>
									</RowLink>
								</li>
							))}
						</ul>
					)}
					<More count={ifaces.length - shownIfaces.length} />
				</div>
				<div className="hm-group">
					<h4>Per device</h4>
					{query.isPending ? (
						<TileLoading icon="activity" title="Devices" />
					) : shownTalkers.length === 0 ? (
						<p className="hm-empty">No device traffic in the last hour.</p>
					) : (
						<ul className="hm-list">
							{shownTalkers.map((t) => (
								<li key={t.ip}>
									<RowLink
										href={`/network/traffic?q=${encodeURIComponent(t.ip)}`}
									>
										<span className="hm-rn">{t.name}</span>
										<span className="hm-rs">
											{bytes(t.bytesIn + t.bytesOut)}
										</span>
									</RowLink>
								</li>
							))}
						</ul>
					)}
					<More count={talkers.length - shownTalkers.length} />
				</div>
			</div>
		</div>
	);
}

export const trafficTile: TileDef = {
	kind: "traffic",
	title: "Traffic",
	blurb:
		"What each interface carries now, and which devices moved the most in the last hour.",
	icon: "activity",
	sizes: ["2x1", "2x2", "row"],
	defaultSize: "2x1",
	feature: "activity",
	featureOff: "Needs the Network app, which is off on this host.",
	useNeeds: useTrafficNeed,
	component: ({ size }) => <TrafficBody size={size} />,
	open: () => "/network/traffic",
};
