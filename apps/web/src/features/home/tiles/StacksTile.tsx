import type { Stack, StackState } from "@neo/shared";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { StatusDot } from "@/components/ui/status-dot";
import { isAway, stackHref } from "@/features/docker/format";
import { stackBox, stackStatus } from "@/features/docker/stack-box";
import { useStacks } from "@/features/docker/useStacks";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { More, RowLink, rowsFor, TileHead } from "./parts";
import type { TileDef } from "./registry";

/** Worst first: a crash loop, then what waits or runs partly, then what runs, then what is stopped on purpose. */
const RANK: Record<StackState, number> = {
	crashloop: 0,
	"waiting-nas": 1,
	"waiting-disk": 1,
	partial: 2,
	starting: 3,
	stopping: 3,
	updating: 3,
	running: 4,
	stopped: 5,
};

export const worstStacksFirst = (stacks: Stack[]): Stack[] =>
	[...stacks].sort(
		(a, b) => RANK[a.state] - RANK[b.state] || a.name.localeCompare(b.name),
	);

function StacksBody({ size }: { size: string }) {
	const { stacks, status } = useStacks();
	const boxes = useMachineBoxes(stacks.some((s) => s.box !== undefined));
	if (status === "loading")
		return (
			<div className="hm-body" aria-busy="true">
				<TileHead icon="layers" title="Stacks" />
				<Skeleton lines={3} />
			</div>
		);
	if (stacks.length === 0)
		return (
			<div className="hm-body">
				<TileHead icon="layers" title="Stacks" />
				<p className="hm-empty">No stacks yet.</p>
				<Button variant="secondary" size="sm" icon="plus" asChild>
					<NavLink href="/docker/new">Deploy a stack</NavLink>
				</Button>
			</div>
		);
	// nothing is known of a stack whose box is away: it is neither up nor looping
	const up = stacks.filter((s) => s.state === "running" && !isAway(s)).length;
	const looping = stacks.filter(
		(s) => s.state === "crashloop" && !isAway(s),
	).length;
	const sorted = worstStacksFirst(stacks);
	const shown = sorted.slice(0, rowsFor(size, 2, size === "2x2" ? 9 : 6));
	return (
		<div className="hm-body">
			<TileHead
				icon="layers"
				title="Stacks"
				aside={
					looping > 0 ? (
						<Badge kind="error">{looping} crash looping</Badge>
					) : undefined
				}
			/>
			<div className="hm-big">
				<b>{up}</b>
				<small>of {stacks.length} up</small>
			</div>
			<ul className="hm-list">
				{shown.map((s) => {
					const badge = stackStatus(s, boxes);
					const far = stackBox(s, boxes);
					return (
						<li
							key={s.id}
							{...colourMark(
								boxes.multi
									? boxes.byId.get(s.box ?? "local")?.color
									: undefined,
							)}
						>
							<RowLink
								href={
									s.state === "crashloop" && !far?.away
										? stackHref(s.name, "logs")
										: stackHref(s.name)
								}
							>
								{badge.asleep ? (
									<Icon name="moon" size="sm" />
								) : (
									<StatusDot kind={badge.kind} />
								)}
								<span className="hm-rn">{s.name}</span>
								{far ? <span className="hm-rbox">{far.name}</span> : null}
								<span className={`hm-rs is-${badge.kind}`}>{badge.label}</span>
							</RowLink>
						</li>
					);
				})}
			</ul>
			<More count={sorted.length - shown.length} />
		</div>
	);
}

export const stacksTile: TileDef = {
	kind: "stacks",
	title: "Stacks",
	blurb: "How many stacks are up, crash loops first.",
	icon: "layers",
	sizes: ["1x1", "1x2", "2x2"],
	defaultSize: "1x1",
	feature: "docker",
	component: ({ size }) => <StacksBody size={size} />,
	open: () => "/docker",
};
