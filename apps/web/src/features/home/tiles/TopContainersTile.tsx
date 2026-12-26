import type { TileSize } from "@neo/shared";
import { bytes, hrefOf, percent } from "@/features/activity/format";
import { useActivityLive } from "@/features/activity/useActivity";
import { useFeatures } from "@/lib/features";
import { useTileActive } from "./home-data";
import { More, RowLink, rowsBy, TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";

const ROWS = { "2x1": 3, "1x2": 8, "2x2": 10 } as const;

function TopContainersBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("activity") === true;
	const active = useTileActive();
	const live = useActivityLive(on && active);
	const rows = live.latest?.rows;
	if (!rows) return <TileLoading icon="layers" title="Top containers" />;
	const containers = rows
		.filter((r) => r.kind === "container")
		.sort((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes);
	const limit = rowsBy(size, ROWS);
	const shown = containers.slice(0, limit);
	const wide = size !== "1x2";
	return (
		<div className="hm-body">
			<TileHead
				icon="layers"
				title="Top containers"
				aside={`${containers.length} running`}
			/>
			{shown.length === 0 ? (
				<p className="hm-empty">No container is running.</p>
			) : (
				<ul className="hm-list">
					{shown.map((c) => (
						<li key={c.key}>
							<RowLink href={hrefOf(c) ?? "/activity/containers?box=local"}>
								<span className="hm-rn">
									{c.name}
									{wide && c.stack ? (
										<span className="dim"> {c.stack}</span>
									) : null}
								</span>
								{wide ? (
									<span className="hm-rs">{bytes(c.memBytes)}</span>
								) : null}
								<span className="hm-rs hm-num">{percent(c.cpuPct)}</span>
							</RowLink>
						</li>
					))}
				</ul>
			)}
			<More count={containers.length - shown.length} />
		</div>
	);
}

export const topContainersTile: TileDef = {
	kind: "top-containers",
	title: "Top containers",
	blurb: "The busiest containers, by processor use.",
	icon: "layers",
	sizes: ["1x2", "2x2", "2x1"],
	defaultSize: "1x2",
	feature: "activity",
	featureOff: "Needs the Activity app, which is off on this host.",
	component: ({ size }) => <TopContainersBody size={size} />,
	open: () => "/activity/containers?box=local",
};
