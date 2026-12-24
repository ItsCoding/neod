import type { Machine, MachineState } from "@neo/shared";
import { colourMark } from "@/components/colour";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { StatusDot } from "@/components/ui/status-dot";
import { stateKind, stateLabel } from "@/features/machines/format";
import { machineColours } from "@/features/machines/MachineBox";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useMachines } from "@/features/machines/useMachines";
import { More, RowLink, rowsFor, TileHead } from "./parts";
import type { TileDef } from "./registry";

/** Worst first: what needs a look comes before what runs, and a machine that is off on purpose comes last. */
const RANK: Record<MachineState, number> = {
	crashed: 0,
	paused: 1,
	stopping: 2,
	suspended: 3,
	running: 4,
	stopped: 5,
};

export const worstFirst = (machines: Machine[]): Machine[] =>
	[...machines].sort(
		(a, b) => RANK[a.state] - RANK[b.state] || a.name.localeCompare(b.name),
	);

function MachinesBody({ size }: { size: string }) {
	const { machines, status } = useMachines();
	const boxes = useMachineBoxes(true, false);
	const colourOf = machineColours(boxes, machines);
	if (status === "loading")
		return (
			<div className="hm-body" aria-busy="true">
				<TileHead icon="monitor" title="Machines" />
				<Skeleton lines={3} />
			</div>
		);
	const running = machines.filter((m) => m.state === "running").length;
	const crashed = machines.filter((m) => m.state === "crashed").length;
	const sorted = worstFirst(machines);
	const shown = sorted.slice(0, rowsFor(size, 2, size === "2x2" ? 9 : 6));
	if (machines.length === 0)
		return (
			<div className="hm-body">
				<TileHead icon="monitor" title="Machines" />
				<p className="hm-empty">No machines yet.</p>
				<Button variant="secondary" size="sm" icon="plus" asChild>
					<NavLink href="/machines/new">Create a machine</NavLink>
				</Button>
			</div>
		);
	return (
		<div className="hm-body">
			<TileHead
				icon="monitor"
				title="Machines"
				aside={
					crashed > 0 ? (
						<Badge kind="error">{crashed} crashed</Badge>
					) : undefined
				}
			/>
			<div className="hm-big">
				<b>{running}</b>
				<small>of {machines.length} running</small>
			</div>
			<ul className="hm-list">
				{shown.map((m) => (
					<li key={m.id} {...colourMark(colourOf(m))}>
						<RowLink href={`/machines/${m.name}`}>
							<StatusDot kind={stateKind(m.state)} />
							<span className="hm-rn">{m.name}</span>
							<span className={`hm-rs is-${stateKind(m.state)}`}>
								{stateLabel(m.state)}
							</span>
						</RowLink>
					</li>
				))}
			</ul>
			<More count={sorted.length - shown.length} />
		</div>
	);
}

export const machinesTile: TileDef = {
	kind: "machines",
	title: "Machines",
	blurb: "How many machines run, worst first.",
	icon: "monitor",
	sizes: ["1x1", "1x2", "2x2"],
	defaultSize: "1x1",
	feature: "machines",
	component: ({ size }) => <MachinesBody size={size} />,
	open: () => "/machines",
};
