import type { Container, StackDetail } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { Status } from "@/components/ui/status-dot";
import { MiniBar, Table, Tile } from "@/components/ui/table";
import { awayReason, keyOf } from "@/features/docker/boxes";
import {
	CONTAINER_PENDING_TEXT,
	useContainerActions,
} from "@/features/docker/container-actions";
import { moveDataHref, useDataPlaces } from "@/features/docker/data/queries";
import {
	containerBadge,
	containerLogsHref,
	formatSize,
	formatUp,
} from "@/features/docker/format";
import { canOpenShell, useOpenShell } from "@/features/docker/open-shell";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useWideLayout } from "@/features/native/app-host";

export function HealthCell({ c }: { c: Container }) {
	return c.health === "healthy" ? (
		<span className="dkr-hl is-ok">
			<Icon name="check-circle" size="sm" />
			healthy
		</span>
	) : c.health === "unhealthy" ? (
		<span className="dkr-hl is-bad">
			<Icon name="alert-circle" size="sm" />
			unhealthy
		</span>
	) : c.health === "starting" ? (
		<span className="dkr-hl is-info">
			<Icon name="clock" size="sm" />
			starting
		</span>
	) : (
		<span className="dim">—</span>
	);
}

const isUp = (c: Container) =>
	c.state === "running" || c.state === "restarting";

/** Containers of a stack with per-container logs, shell, restart and stop/start. */
export function ContainersTable({ stack }: { stack: StackDetail }) {
	const wide = useWideLayout();
	const openShell = useOpenShell();
	const { run, pending } = useContainerActions();
	const boxes = useMachineBoxes(stack.box !== undefined);
	/** Why a container of another box takes nothing now. */
	const awayOf = (c: Container) => awayReason(c, boxes);
	const canMove = useDataPlaces(!stack.box || stack.box === "local").length > 0;
	const busy = (c: Container) => pending.has(keyOf(c)) || Boolean(awayOf(c));
	const act = (c: Container, action: "start" | "stop" | "restart") =>
		run([c], action, { stack: stack.name });
	/** The state cell: the pending word while a call runs for the row, else the container's state. */
	const stateOf = (c: Container) => {
		const op = pending.get(keyOf(c));
		if (op) return <Status kind="info">{CONTAINER_PENDING_TEXT[op]}</Status>;
		if (awayOf(c)) return <Status kind="stopped">Offline</Status>;
		const b = containerBadge(c);
		return <Status kind={b.kind}>{b.label}</Status>;
	};
	const menu = (c: Container): MenuItem[] => [
		...(awayOf(c) ? [{ heading: awayOf(c) as string }] : []),
		{
			label: "View logs",
			icon: "file-text",
			href: containerLogsHref(c.id),
		},
		{
			label: "Open shell",
			icon: "terminal",
			disabled: !canOpenShell(c) || Boolean(awayOf(c)),
			onSelect: () => void openShell(c),
		},
		{
			label: "Restart",
			icon: "restart",
			disabled: busy(c),
			onSelect: () => void act(c, "restart"),
		},
		isUp(c)
			? {
					label: "Stop",
					icon: "stop",
					disabled: busy(c),
					onSelect: () => void act(c, "stop"),
				}
			: {
					label: "Start",
					icon: "play",
					disabled: busy(c),
					onSelect: () => void act(c, "start"),
				},
		// the data belongs to the app, not to one container: the dialog says that all of it moves
		...(canMove
			? [
					{
						label: "Move the app's data…",
						icon: "hard-drive" as const,
						href: moveDataHref(stack.name),
					},
				]
			: []),
	];
	const rows = stack.containerList;

	if (!wide) {
		return (
			<div className="card tbl-card">
				<div className="list">
					{rows.map((c) => {
						return (
							<div
								key={c.id}
								className={`lrow dkr-crow${c.state === "restarting" ? " is-bad" : ""}`}
							>
								<Tile icon="container" />
								<div className="name-2">
									<b>{c.name}</b>
									<span className="mono">{c.image}</span>
									<span>
										{[
											c.health,
											formatUp(c.startedAt)
												? `up ${formatUp(c.startedAt)}`
												: "",
											c.restartCount ? `${c.restartCount} restarts` : "",
											c.cpuPercent !== null && c.memoryBytes !== null
												? `${c.cpuPercent}% · ${formatSize(c.memoryBytes)}`
												: "",
										]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</div>
								<div className="lrow-trail">{stateOf(c)}</div>
								<Kebab items={menu(c)} label={`Actions for ${c.name}`} />
							</div>
						);
					})}
				</div>
			</div>
		);
	}

	return (
		<Table
			rows={rows}
			rowKey={(c) => c.id}
			rowAttrs={(c) => ({ "data-bad": c.state === "restarting" })}
			columns={[
				{
					key: "name",
					label: "Container",
					render: (c) => (
						<div className="name-2">
							<b className="mono">{c.name}</b>
							<span className="mono">{c.image}</span>
						</div>
					),
				},
				{
					key: "state",
					label: "State",
					width: "112px",
					render: stateOf,
				},
				{
					key: "health",
					label: "Health",
					width: "100px",
					render: (c) => <HealthCell c={c} />,
				},
				{
					key: "ports",
					label: "Ports",
					width: "116px",
					render: (c) =>
						c.ports.length ? (
							<span className="mono t12">{c.ports.join(", ")}</span>
						) : (
							<span className="dim">—</span>
						),
				},
				{
					key: "cpu",
					label: "CPU",
					width: "86px",
					render: (c) =>
						c.cpuPercent === null ? (
							<span className="dim mono">—</span>
						) : (
							<MiniBar
								pct={Math.min(100, c.cpuPercent * 4)}
								label={`${c.cpuPercent < 0.1 ? "<0.1" : c.cpuPercent}%`}
							/>
						),
				},
				{
					key: "mem",
					label: "Memory",
					width: "74px",
					render: (c) =>
						c.memoryBytes === null ? (
							<span className="dim mono">—</span>
						) : (
							<span className="mono">{formatSize(c.memoryBytes)}</span>
						),
				},
				{
					key: "up",
					label: "Uptime",
					width: "66px",
					render: (c) => {
						const up = formatUp(c.startedAt);
						return up && isUp(c) ? (
							<span className="mono">{up}</span>
						) : (
							<span className="dim">—</span>
						);
					},
				},
				{
					key: "restarts",
					label: "Restarts",
					width: "70px",
					render: (c) => (
						<span className={`mono${c.restartCount ? " bad-t" : " dim"}`}>
							{c.restartCount}
						</span>
					),
				},
				{
					key: "actions",
					srLabel: "Actions",
					width: "136px",
					align: "r",
					render: (c) => (
						<div className="cell-actions dkr-ca">
							<NavLink
								href={containerLogsHref(c.id)}
								className="btn btn-ghost btn-sm btn-icon"
								aria-label={`Logs of ${c.name}`}
							>
								<Icon name="file-text" size="sm" />
							</NavLink>
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon="terminal"
								aria-label={`Shell in ${c.name}`}
								disabled={!canOpenShell(c)}
								disabledReason={awayOf(c)}
								onClick={() => void openShell(c)}
							/>
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon="restart"
								aria-label={`Restart ${c.name}`}
								loading={pending.get(keyOf(c)) === "restart"}
								disabled={busy(c)}
								disabledReason={awayOf(c)}
								onClick={() => void act(c, "restart")}
							/>
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon={isUp(c) ? "stop" : "play"}
								aria-label={`${isUp(c) ? "Stop" : "Start"} ${c.name}`}
								loading={
									pending.get(keyOf(c)) === "stop" ||
									pending.get(keyOf(c)) === "start"
								}
								disabled={busy(c)}
								disabledReason={awayOf(c)}
								onClick={() => void act(c, isUp(c) ? "stop" : "start")}
							/>
						</div>
					),
				},
			]}
		/>
	);
}
