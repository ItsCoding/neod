import type { DeployTrigger, Stack } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { Status } from "@/components/ui/status-dot";
import { type Column, MiniBar, Table } from "@/components/ui/table";
import { ExposureChips } from "@/features/docker/ExposureChips";
import {
	BUSY_TEXT,
	formatCpu,
	formatSize,
	formatWhen,
	stackHref,
	stateBadge,
} from "@/features/docker/format";
import { StackIcon } from "@/features/docker/StackIcon";
import { openUrlOf } from "@/features/docker/StackMenu";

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

/** Containers up/total with the amber or red tint of a partly or fully down stack. */
export function ContainerCount({ stack }: { stack: Stack }) {
	const { up, total } = stack.containers;
	const tone = up === total ? "" : up === 0 ? " is-bad" : " is-warn";
	return (
		<span className={`dkr-cc${tone} mono`}>
			<b>{up}</b>/{total}
		</span>
	);
}

function StatusCell({ stack }: { stack: Stack }) {
	const badge = stateBadge(stack.state, stack.sleep);
	const pending = stack.busy ? BUSY_TEXT[stack.busy.op] : undefined;
	return (
		<div className="dkr-st">
			<Status
				kind={pending ? "info" : badge.kind}
				icon={!pending && badge.asleep ? "moon" : undefined}
			>
				{pending ?? badge.label}
			</Status>
			{stack.state === "crashloop" ? (
				<span className="dkr-st-sub">{stack.restarts10m} restarts</span>
			) : stack.pendingApproval ? (
				<span className="dkr-st-sub">needs review</span>
			) : null}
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
	now,
	timeZone,
	menu,
	onRestart,
	onClear,
}: {
	rows: Stack[];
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
						<b>{s.name}</b>
						<span>
							<TagList tags={s.tags} />
						</span>
					</div>
				</div>
			),
		},
		{
			key: "state",
			label: "Status",
			width: "124px",
			render: (s) => <StatusCell stack={s} />,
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
			render: (s) => <ExposureChips stack={s} />,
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
								disabled={s.state === "stopped" || s.busy !== null}
								loading={s.busy?.op === "restart"}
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
								disabled={!url}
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
