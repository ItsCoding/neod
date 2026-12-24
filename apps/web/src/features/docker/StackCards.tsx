import type { Stack } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NotBackedUp } from "@/components/NotBackedUp";
import { NavLink, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { Status } from "@/components/ui/status-dot";
import { ExposureChips } from "@/features/docker/ExposureChips";
import {
	formatCpu,
	formatSize,
	formatWhen,
	isAway,
	stackHref,
} from "@/features/docker/format";
import { SOURCE_ICON, StackIcon } from "@/features/docker/StackIcon";
import { SOURCE_SHORT } from "@/features/docker/StacksTable";
import {
	StackBoxChip,
	stackBox,
	stackStatus,
	useCutOff,
} from "@/features/docker/stack-box";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";

/** Phone layout of the stacks list: one card per stack, a red footer with Logs and Restart for a crash loop. */
export function StackCards({
	rows,
	boxes,
	now,
	timeZone,
	menu,
	onRestart,
	onClear,
}: {
	rows: Stack[];
	boxes: MachineBoxes;
	now: number;
	timeZone?: string;
	menu: (stack: Stack) => MenuItem[];
	onRestart: (stack: Stack) => void;
	onClear: () => void;
}) {
	if (rows.length === 0) {
		return (
			<div className="card tbl-card">
				<Empty
					icon="search"
					title="No stacks match"
					text="Try a different search or clear the filters."
					actions={<Button onClick={onClear}>Clear filters</Button>}
				/>
			</div>
		);
	}
	return (
		<div className="dkr-cards">
			{rows.map((s) => (
				<StackCard
					key={s.name}
					stack={s}
					boxes={boxes}
					now={now}
					timeZone={timeZone}
					menu={menu}
					onRestart={onRestart}
				/>
			))}
		</div>
	);
}

function StackCard({
	stack: s,
	boxes,
	now,
	timeZone,
	menu,
	onRestart,
}: {
	stack: Stack;
	boxes: MachineBoxes;
	now: number;
	timeZone?: string | undefined;
	menu: (stack: Stack) => MenuItem[];
	onRestart: (stack: Stack) => void;
}) {
	const go = useGo();
	const cut = useCutOff(s, boxes);
	const status = stackStatus(s, boxes, cut?.at);
	const far = stackBox(s, boxes);
	const away = isAway(s);
	const bad = s.state === "crashloop" && !away;
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: whole-card tap target; its own controls stay keyboard reachable
		<article
			className={`card dkr-card${bad ? " card-bad" : ""}${away ? " is-off" : ""}`}
			data-href={stackHref(s.name)}
			onClick={(event) => {
				if (!event.currentTarget.contains(event.target as Node)) return;
				if ((event.target as HTMLElement).closest("a,button")) return;
				go(stackHref(s.name));
			}}
		>
			<div className="dkr-card-h">
				<StackIcon stack={s} />
				<div className="name-2">
					<b>{s.name}</b>
					<span>
						<Icon name={SOURCE_ICON[s.source]} size="sm" />
						{s.source === "git" && s.gitBranch
							? `git · ${s.gitBranch}`
							: SOURCE_SHORT[s.source]}{" "}
						· {away ? "—" : s.containers.up}/{s.containers.total} up
					</span>
				</div>
				<Status kind={status.kind} icon={status.asleep ? "moon" : undefined}>
					{status.label}
				</Status>
				<Kebab items={menu(s)} label={`Actions for ${s.name}`} />
			</div>
			<div className="dkr-card-b">
				{boxes.multi || far ? (
					<div className="bx-nl">
						<StackBoxChip stack={s} boxes={boxes} />
						{s.notBackedUp && far ? (
							<NotBackedUp box={far.name} thisName={far.thisName} />
						) : null}
						{status.sub && (away || cut) ? (
							<span className="dim t12">{status.sub}</span>
						) : null}
					</div>
				) : null}
				<ExposureChips stack={s} limit={2} address={far?.box?.address} />
				{s.tags.length ? (
					<div className="dkr-tags">
						{s.tags.map((t) => (
							<span key={t} className="dkr-tag">
								{t}
							</span>
						))}
					</div>
				) : null}
			</div>
			{bad ? (
				<div className="dkr-card-bad">
					<Icon name="alert-triangle" size="sm" />
					<span>Crash loop · restarted {s.restarts10m}× in 10 min</span>
					<Button size="sm" asChild>
						<NavLink href={stackHref(s.name, "logs")}>Logs</NavLink>
					</Button>
					<Button
						size="sm"
						variant="primary"
						disabled={s.busy !== null}
						loading={s.busy?.op === "restart"}
						onClick={() => onRestart(s)}
					>
						{s.busy?.op === "restart" ? "Restarting…" : "Restart"}
					</Button>
				</div>
			) : (
				<div className="dkr-card-f">
					<span className="mono">
						{s.cpuPercent === null || s.memoryBytes === null
							? "-"
							: `${formatCpu(s.cpuPercent)} · ${formatSize(s.memoryBytes)}`}
					</span>
					<span>
						{s.lastDeploy ? formatWhen(s.lastDeploy.at, now, timeZone) : "-"}
					</span>
				</div>
			)}
		</article>
	);
}
