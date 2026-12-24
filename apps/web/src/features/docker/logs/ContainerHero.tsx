import type { Container } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tile } from "@/components/ui/table";
import { boxOf, keyOf } from "@/features/docker/boxes";
import {
	CONTAINER_PENDING_TEXT,
	useContainerActions,
} from "@/features/docker/container-actions";
import {
	containerBadge,
	formatCpu,
	formatSize,
	formatUp,
	stackHref,
} from "@/features/docker/format";
import { canOpenShell, useOpenShell } from "@/features/docker/open-shell";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { HeroCard, type HeroFact } from "@/features/native/HeroCard";

const BADGE_KIND = {
	running: "running",
	stopped: "stopped",
	error: "error",
	warn: "warn",
	info: "info",
	neutral: "neutral",
} as const;

const isUp = (c: Container) =>
	c.state === "running" || c.state === "restarting";

/**
 * The top of the container screen (native UI spec 9.3): its name, state and image, the facts Stack / Ports / CPU · Memory /
 * Uptime · Restarts, and Open shell, Restart and Stop or Start. With a second box it names the box; `away` is why nothing can
 * be done now.
 */
export function ContainerHero({
	container,
	boxes,
	away,
}: {
	container: Container;
	boxes: MachineBoxes;
	away?: string | undefined;
}) {
	const openShell = useOpenShell();
	const actions = useContainerActions();
	const op = actions.pending.get(keyOf(container));
	const busy = op !== undefined;
	const badge = away
		? { kind: "neutral", label: "Offline" }
		: containerBadge(container);
	const up = isUp(container);

	const run = (action: "restart" | "stop" | "start") =>
		actions.run([container], action);

	const uptime = up && !away ? formatUp(container.startedAt) : null;
	const facts: HeroFact[] = [
		{
			label: "Stack",
			value: container.stack ? (
				<NavLink href={stackHref(container.stack)}>{container.stack}</NavLink>
			) : (
				"none"
			),
		},
		{
			label: "Ports",
			value: container.ports.length ? (
				<span className="mono">{container.ports.join(", ")}</span>
			) : (
				"-"
			),
		},
		{
			label: "CPU · Memory",
			value:
				away || container.cpuPercent === null || container.memoryBytes === null
					? "-"
					: `${formatCpu(container.cpuPercent)} · ${formatSize(container.memoryBytes)}`,
		},
		{
			label: "Uptime · Restarts",
			value: `${uptime ?? "-"} · ${container.restartCount}`,
		},
	];

	return (
		<HeroCard
			back={{ label: "Containers", href: "/docker/containers" }}
			tile={<Tile icon="container" lg />}
			title={<span className="mono">{container.name}</span>}
			badges={
				<>
					{op ? (
						<Badge kind="info" dot>
							{CONTAINER_PENDING_TEXT[op]}
						</Badge>
					) : (
						<Badge kind={BADGE_KIND[badge.kind as keyof typeof BADGE_KIND]} dot>
							{badge.label}
						</Badge>
					)}
					<MachineBoxChip machine={{ box: boxOf(container) }} boxes={boxes} />
				</>
			}
			sub={<span className="mono">{container.image}</span>}
			facts={facts}
			actions={
				<>
					<Button
						icon="terminal"
						disabled={!canOpenShell(container)}
						disabledReason={away}
						onClick={() => void openShell(container)}
					>
						Open shell
					</Button>
					<Button
						icon="restart"
						loading={op === "restart"}
						disabled={busy}
						disabledReason={away}
						onClick={() => void run("restart")}
					>
						Restart
					</Button>
					{up ? (
						<Button
							icon="stop"
							loading={op === "stop"}
							disabled={busy}
							disabledReason={away}
							onClick={() => void run("stop")}
						>
							Stop
						</Button>
					) : (
						<Button
							icon="play"
							loading={op === "start"}
							disabled={busy}
							disabledReason={away}
							onClick={() => void run("start")}
						>
							Start
						</Button>
					)}
				</>
			}
		/>
	);
}
