import type { TileSize } from "@neo/shared";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { bytes } from "@/features/activity/format";
import { useConfirm } from "@/features/auth/ConfirmDialog";
import { SCOPE_KIND } from "@/features/processes/rows";
import { useFeatures } from "@/lib/features";
import { useTileActive } from "./home-data";
import { RowLink, rowsBy, TileHead, TileLoading, TileNote } from "./parts";
import type { TileDef } from "./registry";
import { useTopProcesses } from "./useTopProcesses";

const ROWS = { "2x1": 3, "1x2": 8, "2x2": 10 } as const;

function TopProcessesBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("activity") === true;
	const active = useTileActive();
	const [epoch, setEpoch] = useState(0);
	const { requestConfirm } = useConfirm();
	const state = useTopProcesses(on && active, epoch);
	if (state.needsConfirm)
		return (
			<div className="hm-body">
				<TileHead icon="cpu" title="Top processes" />
				<p className="hm-empty">
					The command lines of every user need a confirmed sign-in.
				</p>
				<Button
					variant="secondary"
					size="sm"
					onClick={() =>
						void requestConfirm().then(
							() => setEpoch((n) => n + 1),
							() => undefined,
						)
					}
				>
					Confirm sign-in
				</Button>
			</div>
		);
	if (state.unavailable)
		return (
			<TileNote
				icon="cpu"
				title="Top processes"
				text={state.unavailable}
				href="/activity/processes?box=local"
				linkLabel="Open Processes"
			/>
		);
	if (!state.top) return <TileLoading icon="cpu" title="Top processes" />;
	const limit = rowsBy(size, ROWS);
	const shown = state.top.processes.slice(0, limit);
	const wide = size !== "1x2";
	return (
		<div className="hm-body">
			<TileHead
				icon="cpu"
				title="Top processes"
				aside={`${state.top.totalProcesses} running`}
			/>
			{shown.length === 0 ? (
				<p className="hm-empty">No process is using the processor.</p>
			) : (
				<ul className="hm-list hm-procs">
					{shown.map((p) => (
						<li key={p.pid}>
							<RowLink href="/activity/processes?box=local">
								<span className="hm-rn" title={p.command}>
									{p.name}
									{wide && p.scope.kind !== "host" ? (
										<span className="dim">
											{" "}
											{SCOPE_KIND[p.scope.kind]} {p.scope.name}
										</span>
									) : null}
								</span>
								{wide ? (
									<span className="hm-rs">{bytes(p.rssBytes)}</span>
								) : null}
								<span className="hm-rs hm-num">{Math.round(p.cpuPct)} %</span>
							</RowLink>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

export const topProcessesTile: TileDef = {
	kind: "top-processes",
	title: "Top processes",
	blurb: "The busiest processes on the host, by processor use.",
	icon: "cpu",
	sizes: ["1x2", "2x2", "2x1"],
	defaultSize: "1x2",
	feature: "activity",
	featureOff: "Needs the Activity app, which is off on this host.",
	component: ({ size }) => <TopProcessesBody size={size} />,
	open: () => "/activity/processes?box=local",
};
