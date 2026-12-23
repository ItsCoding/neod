import type { Machine, PowerAction } from "@neo/shared";
import { Spark } from "@/components/charts/Spark";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Kebab } from "@/components/ui/menu";
import { Status } from "@/components/ui/status-dot";
import { Tile } from "@/components/ui/table";
import {
	formatBytes,
	formatMemoryMiB,
	formatRan,
	osIcon,
	stateKind,
	stateLabel,
} from "@/features/machines/format";
import {
	detailHref,
	isLive,
	useCpuSamples,
	wasLive,
} from "@/features/machines/MachineTable";
import { powerMenuItems, QuickPower } from "@/features/machines/PowerButtons";
import { PendingOp } from "@/features/machines/ShutdownWait";
import { MachineBoxChip, offlineReason } from "./MachineBox";
import type { MachineBoxes } from "./useMachineBoxes";

type Props = {
	rows: Machine[];
	now: number;
	request: (machine: Machine, action: PowerAction) => void;
	boxes?: MachineBoxes;
};

const SINGLE: MachineBoxes = { multi: false, boxes: [], byId: new Map() };

/** The live CPU of a card: the sparkline once there are samples to draw, the figure alone before (an empty line says nothing). */
function CardCpu({ machine }: { machine: Machine }) {
	const samples = useCpuSamples(machine.name, isLive(machine));
	const figure = `${Math.round(machine.cpuPercent ?? 0)}% CPU`;
	if (samples.length < 2) return <b className="mono">{figure}</b>;
	return (
		<>
			<Spark
				data={samples}
				height={24}
				max={100}
				ariaLabel={`CPU of ${machine.name}`}
			/>
			<b className="mono">{figure}</b>
		</>
	);
}

/** Phone list: one card per machine with the stats and the main power action. */
export function MachineCards({ rows, now, request, boxes = SINGLE }: Props) {
	return (
		<div className="mch-cards">
			{rows.map((m) => {
				const live = isLive(m);
				const pct =
					m.diskCapacityBytes > 0
						? Math.round((m.diskAllocationBytes / m.diskCapacityBytes) * 100)
						: 0;
				return (
					<article
						key={m.name}
						className={`card mch-mcard${m.offline ? " is-off" : ""}`}
					>
						<div className="mch-mc-top">
							<Tile icon={osIcon(m)} lg />
							<div className="name-2 grow">
								<b>
									{m.offline ? (
										m.name
									) : (
										<NavLink href={detailHref(m.name)}>{m.name}</NavLink>
									)}
								</b>
								<span>
									{m.os.label}
									{m.ip && m.state !== "stopped" && !m.offline ? (
										<>
											{" · "}
											<span className="mono">{m.ip}</span>
										</>
									) : null}
								</span>
								{boxes.multi ? (
									<span className="mch-mc-box">
										<MachineBoxChip machine={m} boxes={boxes} />
										{m.offline
											? ` was ${wasLive(m) ? "running" : "stopped"}`
											: null}
									</span>
								) : null}
							</div>
							{m.offline ? (
								<Status kind="stopped">Offline</Status>
							) : m.busy ? null : (
								<Status kind={stateKind(m.state)}>{stateLabel(m.state)}</Status>
							)}
							{m.offline ? (
								<Button
									variant="ghost"
									size="sm"
									iconOnly
									icon="more-horizontal"
									aria-label={`Actions for ${m.name}`}
									disabledReason={offlineReason(m, boxes)}
								/>
							) : m.busy ? null : (
								<Kebab
									items={powerMenuItems(m, request)}
									label={`Actions for ${m.name}`}
								/>
							)}
						</div>
						<div className="mch-mc-stats">
							<div>
								<small>vCPU</small>
								<b className="mono">{m.vcpus}</b>
							</div>
							<div>
								<small>Memory</small>
								<b className="mono">
									{live && m.memoryUsedMiB !== null
										? formatMemoryMiB(m.memoryUsedMiB)
										: null}
									{live && m.memoryUsedMiB !== null ? (
										<i>/{formatMemoryMiB(m.memoryMiB)}</i>
									) : (
										formatMemoryMiB(m.memoryMiB)
									)}
								</b>
							</div>
							<div>
								<small>Disk</small>
								<b className="mono">
									{formatBytes(m.diskAllocationBytes)}
									<i>/{formatBytes(m.diskCapacityBytes)}</i>
								</b>
								<span className="mch-pb">
									<i style={{ width: `${Math.min(100, pct)}%` }} />
								</span>
							</div>
						</div>
						<div className="mch-mc-foot">
							<div className="mch-mc-sp">
								{live ? (
									<CardCpu machine={m} />
								) : m.offline ? (
									// nothing is known of it now: the "was running" under its name is all there is
									<span className="dim mono">—</span>
								) : (
									<span className="dim t12">
										{(m.state === "stopped" && formatRan(m.stoppedAt, now)) ||
											"Stopped"}
									</span>
								)}
							</div>
							<div className="mch-mc-btn">
								{m.offline ? null : m.busy ? (
									<PendingOp machine={m} request={request} size="sm" />
								) : (
									<span className="row g8">
										{m.state === "running" ? (
											<Button size="sm" icon="monitor" asChild>
												<NavLink href={`${detailHref(m.name)}/console`}>
													Console
												</NavLink>
											</Button>
										) : null}
										{/* the table's one quick action: Shut down, Resume or Start (P-99) */}
										<QuickPower machine={m} request={request} />
									</span>
								)}
							</div>
						</div>
					</article>
				);
			})}
		</div>
	);
}
