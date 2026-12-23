import type { Machine, PowerAction, VmStatsLiveEvent } from "@neo/shared";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Spark } from "@/components/charts/Spark";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Kebab } from "@/components/ui/menu";
import { Status } from "@/components/ui/status-dot";
import { type Column, MiniBar, NameCell, Table } from "@/components/ui/table";
import {
	formatBytes,
	formatMemoryMiB,
	formatRan,
	formatUptime,
	osIcon,
	stateKind,
	stateLabel,
} from "@/features/machines/format";
import { powerMenuItems, QuickPower } from "@/features/machines/PowerButtons";
import { useWebAddresses } from "@/features/machines/queries";
import { PendingOp } from "@/features/machines/ShutdownWait";
import { trpcClient } from "@/lib/trpc";
import { useWindowVisible } from "@/lib/window";
import { MachineBoxChip, offlineReason } from "./MachineBox";
import type { MachineBoxes } from "./useMachineBoxes";

/** The status of a machine whose box is away: the machine is not known to be anything now, only what it was. */
export function OfflineStatus({ machine }: { machine: Machine }) {
	return (
		<>
			<Status kind="stopped">Offline</Status>
			<span className="dim t12 mch-ran">
				was {wasLive(machine) ? "running" : "stopped"}
			</span>
		</>
	);
}

export const detailHref = (name: string) =>
	`/machines/${encodeURIComponent(name)}`;

/** The state the machine had when its box was last seen, which is all that is known of a machine of a box that is away. */
export const wasLive = (m: Machine) =>
	m.state === "running" || m.state === "paused";

/**
 * Whether the machine is up now, so that its live readings (processor, used memory, IP, uptime, a stats stream) may be shown.
 * A machine of a box that is away is never live: its last numbers are old, whatever state it had.
 */
export const isLive = (m: Machine) => !m.offline && wasLive(m);

const SPARK_POINTS = 36;

/**
 * CPU samples of one machine from `machines.statsLive`. Subscribed only while the row is shown with a live machine,
 * so the table opens one stream per visible running row and no more.
 */
export function useCpuSamples(name: string, enabled: boolean) {
	// Rows of a minimized window do not stream.
	const visible = useWindowVisible();
	const on = enabled && visible;
	const [samples, setSamples] = useState<(number | null)[]>([]);
	useEffect(() => {
		if (!on) return;
		setSamples([]);
		const subscription = trpcClient.machines.statsLive.subscribe(
			{ name },
			{
				onData: (event: VmStatsLiveEvent) => {
					if (event.kind === "snapshot") {
						setSamples(
							event.points.slice(-SPARK_POINTS).map((p) => p.cpuPercent),
						);
					} else {
						setSamples((prev) =>
							[...prev, event.point.cpuPercent].slice(-SPARK_POINTS),
						);
					}
				},
				onError: () => setSamples([]),
			},
		);
		return () => subscription.unsubscribe();
	}, [name, on]);
	return samples;
}

/** Sparkline of the live CPU of one row; a stopped machine shows a dash. */
export function CpuSpark({
	machine,
	withLabel,
}: {
	machine: Machine;
	/** The phone card writes "8% CPU" like the click dummy; the table column is headed CPU already. */
	withLabel?: boolean;
}) {
	// a machine of a box that is away has no live reading: no stream, no old number (isLive says so)
	const live = isLive(machine);
	const samples = useCpuSamples(machine.name, live);
	if (!live) return <span className="dim mono">—</span>;
	return (
		<div className="mch-sp">
			<Spark
				data={samples}
				height={24}
				max={100}
				ariaLabel={`CPU of ${machine.name}`}
			/>
			<b className="mono">
				{Math.round(machine.cpuPercent ?? 0)}%{withLabel ? " CPU" : ""}
			</b>
		</div>
	);
}

type Props = {
	rows: Machine[];
	now: number;
	request: (machine: Machine, action: PowerAction) => void;
	/** The boxes: with a second one the table has a Box column and greys the rows of a box that is away. */
	boxes?: MachineBoxes;
};

const SINGLE: MachineBoxes = { multi: false, boxes: [], byId: new Map() };

/** Desktop machine table. Rows are links; arrow keys move between rows, Enter opens the machine. */
export function MachineTable({ rows, now, request, boxes = SINGLE }: Props) {
	const go = useGo();
	const webAddresses = useWebAddresses();
	const wrapRef = useRef<HTMLDivElement>(null);

	// Rows are focusable and carry their machine name, for the keyboard navigation below.
	useEffect(() => {
		const trs =
			wrapRef.current?.querySelectorAll<HTMLTableRowElement>("tbody tr");
		trs?.forEach((tr, i) => {
			const row = rows[i];
			if (!row) return;
			tr.tabIndex = 0;
			tr.dataset.id = row.name;
		});
	});

	const columns: Column<Machine>[] = [
		{
			key: "state",
			label: "Status",
			width: "150px",
			render: (m) =>
				m.offline ? (
					<OfflineStatus machine={m} />
				) : m.busy ? (
					<PendingOp machine={m} request={request} size="sm" plain />
				) : (
					<>
						<Status kind={stateKind(m.state)}>{stateLabel(m.state)}</Status>
						{/* when it last ran stays with the state, so it survives the Uptime column folding away on a narrow window */}
						{m.state === "stopped" && formatRan(m.stoppedAt, now) ? (
							<span className="dim t12 mch-ran">
								{formatRan(m.stoppedAt, now)}
							</span>
						) : null}
					</>
				),
		},
		{
			key: "name",
			label: "Name",
			link: true,
			render: (m) => (
				<NameCell icon={osIcon(m)} title={m.name} sub={m.os.label} />
			),
		},
		...(boxes.multi
			? [
					{
						key: "box",
						label: "Box",
						width: "140px",
						render: (m: Machine) => (
							<MachineBoxChip machine={m} boxes={boxes} />
						),
					},
				]
			: []),
		{
			key: "vcpu",
			label: "vCPU",
			width: "62px",
			align: "r",
			render: (m) => <span className="mono">{m.vcpus}</span>,
		},
		{
			key: "ram",
			label: "Memory",
			width: "112px",
			render: (m) =>
				isLive(m) && m.memoryUsedMiB !== null ? (
					<span className="mono">
						{formatMemoryMiB(m.memoryUsedMiB)}{" "}
						<span className="dim">/ {formatMemoryMiB(m.memoryMiB)}</span>
					</span>
				) : (
					<span className="mono dim">{formatMemoryMiB(m.memoryMiB)}</span>
				),
		},
		{
			key: "disk",
			label: "Disk",
			width: "200px",
			render: (m) => {
				const pct =
					m.diskCapacityBytes > 0
						? (m.diskAllocationBytes / m.diskCapacityBytes) * 100
						: 0;
				return (
					<MiniBar
						pct={pct}
						label={`${formatBytes(m.diskAllocationBytes)} / ${formatBytes(m.diskCapacityBytes)}`}
					/>
				);
			},
		},
		{
			key: "ip",
			label: "IP address",
			width: "116px",
			render: (m) => {
				const web = webAddresses.get(m.name);
				return (
					<>
						{m.ip && m.state !== "stopped" && !m.offline ? (
							<span className="mono">{m.ip}</span>
						) : (
							<span className="dim">—</span>
						)}
						{web ? (
							<a
								className="mch-weblink"
								href={web.url}
								target="_blank"
								rel="noreferrer noopener"
								title={web.url}
								aria-label={`Open ${web.url}`}
							>
								<Icon name="globe" size="sm" />
							</a>
						) : null}
					</>
				);
			},
		},
		{
			key: "cpu",
			label: "CPU",
			width: "130px",
			render: (m) => <CpuSpark machine={m} />,
		},
		{
			key: "up",
			label: "Uptime",
			width: "104px",
			render: (m) => {
				const up = isLive(m) ? formatUptime(m.startedAt, now) : null;
				return up ? (
					<span className="mono">{up}</span>
				) : (
					<span className="dim">—</span>
				);
			},
		},
		{
			key: "_actions",
			srLabel: "Actions",
			align: "r",
			width: "236px",
			render: (m) =>
				m.offline ? (
					<div className="cell-actions">
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon="more-horizontal"
							aria-label={`Actions for ${m.name}`}
							disabledReason={offlineReason(m, boxes)}
						/>
					</div>
				) : (
					<div className="cell-actions">
						{m.state === "running" ? (
							<Button size="sm" icon="monitor" asChild>
								<NavLink href={`${detailHref(m.name)}/console`}>
									Console
								</NavLink>
							</Button>
						) : null}
						{m.busy ? null : <QuickPower machine={m} request={request} />}
						{m.busy ? null : (
							<Kebab
								items={powerMenuItems(m, request)}
								label={`Actions for ${m.name}`}
							/>
						)}
					</div>
				),
		},
	];

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		const target = event.target as HTMLElement;
		if (target.tagName !== "TR") return;
		const trs = [
			...(wrapRef.current?.querySelectorAll<HTMLElement>("tbody tr") ?? []),
		];
		const at = trs.indexOf(target);
		if (event.key === "ArrowDown" && trs[at + 1]) {
			event.preventDefault();
			trs[at + 1]?.focus();
		} else if (event.key === "ArrowUp" && trs[at - 1]) {
			event.preventDefault();
			trs[at - 1]?.focus();
		} else if (event.key === "Enter" && target.dataset.href) {
			go(target.dataset.href);
		}
	}

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the rows are the focusable elements; this only forwards arrow keys
		<div
			ref={wrapRef}
			className={`mch-tbl${boxes.multi ? " mch-tbl-boxes" : ""}`}
			onKeyDown={onKeyDown}
		>
			<Table
				columns={columns}
				rows={rows}
				rowKey={(m) => m.name}
				rowHref={(m) => (m.offline ? undefined : detailHref(m.name))}
				rowAttrs={(m) => ({ "data-off": m.offline ? "" : undefined })}
				onNavigate={go}
			/>
		</div>
	);
}
