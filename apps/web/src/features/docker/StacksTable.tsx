import type { DeployTrigger, Stack } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NotBackedUp } from "@/components/NotBackedUp";
import { NavLink, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { Status } from "@/components/ui/status-dot";
import { type Column, MiniBar, Table } from "@/components/ui/table";
import { ExposureChips } from "@/features/docker/ExposureChips";
import {
	formatCpu,
	formatSize,
	formatWhen,
	isAway,
	stackHref,
} from "@/features/docker/format";
import { StackIcon } from "@/features/docker/StackIcon";
import { openUrlOf } from "@/features/docker/StackMenu";
import {
	StackBoxChip,
	stackBox,
	stackStatus,
	useCutOff,
} from "@/features/docker/stack-box";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";

export const SOURCE_SHORT: Record<Stack["source"], string> = {
	inline: "Inline",
	directory: "Directory",
	git: "Git",
};

export const TRIGGER_TEXT: Record<DeployTrigger, string> = {
	create: "Initial deploy",
	manual: "Deploy",
	webhook: "Webhook",
	poll: "Auto-deploy",
	rollback: "Rollback",
	env: "Environment",
	"image-update": "Image update",
	approval: "Approved",
};

export function TagList({ tags }: { tags: string[] }) {
	return tags.length ? (
		<>
			{tags.map((t) => (
				<span key={t} className="dkr-tag">
					{t}
				</span>
			))}
		</>
	) : (
		<em className="dim">no tags</em>
	);
}

/**
 * Containers up/total with the amber or red tint of a partly or fully down stack; a dash while its box cannot say.
 */
export function ContainerCount({ stack }: { stack: Stack }) {
	const { up, total } = stack.containers;
	if (isAway(stack)) return <span className="dkr-cc mono dim">—</span>;
	const tone = up === total ? "" : up === 0 ? " is-bad" : " is-warn";
	return (
		<span className={`dkr-cc${tone} mono`}>
			<b>{up}</b>/{total}
		</span>
	);
}

function StatusCell({ stack, boxes }: { stack: Stack; boxes: MachineBoxes }) {
	const cut = useCutOff(stack, boxes);
	const status = stackStatus(stack, boxes, cut?.at);
	return (
		<div className="dkr-st">
			<Status kind={status.kind} icon={status.asleep ? "moon" : undefined}>
				{status.label}
			</Status>
			{status.sub ? <span className="dkr-st-sub">{status.sub}</span> : null}
		</div>
	);
}

function CpuMem({ stack }: { stack: Stack }) {
	if (stack.cpuPercent === null || stack.memoryBytes === null)
		return <span className="dim mono">-</span>;
	return (
		<div className="dkr-cm">
			<MiniBar pct={stack.cpuPercent} label={formatCpu(stack.cpuPercent)} />
			<span className="mono dim">{formatSize(stack.memoryBytes)}</span>
		</div>
	);
}

function LastDeploy({
	stack,
	now,
	timeZone,
}: {
	stack: Stack;
	now: number;
	timeZone?: string;
}) {
	const d = stack.lastDeploy;
	if (!d) return <span className="dim">-</span>;
	return (
		<div className="dkr-ld">
			<b>{formatWhen(d.at, now, timeZone)}</b>
			<span>{TRIGGER_TEXT[d.trigger]}</span>
		</div>
	);
}

/** Desktop table of the stacks list. */
export function StacksTable({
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
	const go = useGo();
	const columns: Column<Stack>[] = [
		{
			key: "name",
			label: "Stack",
			render: (s) => (
				<div className="cell-name">
					<StackIcon stack={s} />
					<div className="dkr-nm">
						<b className="bx-nl">
							{s.name}
							<StackBoxChip stack={s} boxes={boxes} />
						</b>
						<span>
							{/* "no tags" beside the backup mark would only push it to a line of its own */}
							{s.tags.length || !s.notBackedUp ? (
								<TagList tags={s.tags} />
							) : null}
							{s.notBackedUp ? (
								<NotBackedUp
									box={stackBox(s, boxes)?.name ?? "another computer"}
									thisName={stackBox(s, boxes)?.thisName ?? "this server"}
								/>
							) : null}
						</span>
					</div>
				</div>
			),
		},
		{
			key: "state",
			label: "Status",
			width: "124px",
			render: (s) => <StatusCell stack={s} boxes={boxes} />,
		},
		{
			key: "ctr",
			label: "Containers",
			width: "96px",
			render: (s) => <ContainerCount stack={s} />,
		},
		{
			key: "url",
			label: "Address",
			render: (s) => (
				<ExposureChips stack={s} address={stackBox(s, boxes)?.box?.address} />
			),
		},
		{
			key: "res",
			label: "CPU · Memory",
			width: "150px",
			render: (s) => <CpuMem stack={s} />,
		},
		{
			key: "dep",
			label: "Last deploy",
			width: "124px",
			render: (s) => <LastDeploy stack={s} now={now} timeZone={timeZone} />,
		},
		{
			key: "_a",
			srLabel: "Actions",
			align: "r",
			width: "150px",
			render: (s) => {
				const url = openUrlOf(s);
				const away = stackBox(s, boxes)?.away;
				return (
					<div className="cell-actions">
						<span className="dkr-qa">
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon="restart"
								aria-label={`Restart ${s.name}`}
								title="Restart"
								disabled={!away && (s.state === "stopped" || s.busy !== null)}
								disabledReason={away}
								loading={!away && s.busy?.op === "restart"}
								onClick={() => onRestart(s)}
							/>
							<Button variant="ghost" size="sm" iconOnly asChild>
								<NavLink
									href={stackHref(s.name, "logs")}
									aria-label={`Logs of ${s.name}`}
									title="Logs"
								>
									<Icon name="file-text" />
								</NavLink>
							</Button>
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon="external-link"
								aria-label={`Open ${s.name}`}
								title="Open address"
								disabled={!away && !url}
								disabledReason={away}
								onClick={() => url && window.open(url, "_blank", "noopener")}
							/>
						</span>
						<Kebab items={menu(s)} label={`Actions for ${s.name}`} />
					</div>
				);
			},
		},
	];
	return (
		<Table
			columns={columns}
			rows={rows}
			rowKey={(s) => s.name}
			rowHref={(s) => stackHref(s.name)}
			onNavigate={go}
			rowAttrs={(s) => ({
				"data-bad": s.state === "crashloop",
				"data-off": isAway(s) || undefined,
				"data-stack": s.name,
			})}
			empty={
				<Empty
					icon="search"
					title="No stacks match"
					text="Try a different search or clear the filters."
					actions={<Button onClick={onClear}>Clear filters</Button>}
				/>
			}
		/>
	);
}
