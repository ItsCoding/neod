import type { Color, MachineDetail, PowerAction } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { type MenuItem, SplitButton } from "@/components/ui/menu";
import type { DetailTab } from "@/features/machines/detail/MachineDetailPage";
import { useDetailActions } from "@/features/machines/detail/MachineDetailPage";
import {
	formatBytes,
	formatMemoryMiB,
	formatUptime,
	osIcon,
	stateKind,
	stateLabel,
} from "@/features/machines/format";
import { MachineBoxChip, MachineTile } from "@/features/machines/MachineBox";
import { usePowerControl } from "@/features/machines/PowerButtons";
import { PendingOp } from "@/features/machines/ShutdownWait";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { useNow } from "@/features/machines/useMachines";
import { useWideLayout } from "@/features/native/app-host";
import { HeroCard } from "@/features/native/HeroCard";
import { copyText } from "@/lib/hooks";

/** The power buttons of a machine's state. Nothing while an operation runs (the label says which). */
function PowerButtons({
	m,
	request,
	consoleTab,
	onConsole,
	phone = false,
}: {
	m: MachineDetail;
	request: (m: MachineDetail, action: PowerAction) => void;
	consoleTab: boolean;
	/** The Console tab is open: its own toolbar is the way to the console, so the header has no Console button. */
	onConsole: boolean;
	/** Two buttons only (Console, Shut down); Restart and Pause move into the header menu. */
	phone?: boolean;
}) {
	if (m.busy) return <PendingOp machine={m} request={request} />;
	if (m.state === "stopped") {
		return (
			<Button variant="primary" icon="play" onClick={() => request(m, "start")}>
				Start
			</Button>
		);
	}
	if (m.state === "paused") {
		return (
			<>
				<Button
					variant="primary"
					icon="play"
					onClick={() => request(m, "resume")}
				>
					Resume
				</Button>
				<Button icon="power" onClick={() => request(m, "shutdown")}>
					Shut down
				</Button>
			</>
		);
	}
	return (
		<>
			{consoleTab && !onConsole ? (
				<Button variant="primary" icon="monitor" asChild>
					<NavLink href={`/machines/${encodeURIComponent(m.name)}/console`}>
						Console
					</NavLink>
				</Button>
			) : null}
			{phone && onConsole ? (
				<Button icon="restart" onClick={() => request(m, "reboot")}>
					Restart
				</Button>
			) : null}
			{phone ? null : (
				<>
					<Button icon="restart" onClick={() => request(m, "reboot")}>
						Restart
					</Button>
					<Button icon="pause" onClick={() => request(m, "pause")}>
						Pause
					</Button>
				</>
			)}
			{phone ? (
				<Button icon="power" onClick={() => request(m, "shutdown")}>
					Shut down
				</Button>
			) : (
				<SplitButton
					variant="secondary"
					icon="power"
					onClick={() => request(m, "shutdown")}
					menuLabel="More power options"
					items={[
						{
							label: "Force off…",
							icon: "zap",
							danger: true,
							onSelect: () => request(m, "forceOff"),
						},
					]}
				>
					Shut down
				</SplitButton>
			)}
		</>
	);
}

/**
 * Header of the machine detail: title, state, the IP copy chip, uptime, autostart and "Restart pending", the power
 * buttons and the actions menu. Export and Open terminal exist only with their features.
 */
export function DetailHeader({
	m,
	tabs,
	activeTab,
	features,
	moreActions = [],
	colour,
	boxes,
}: {
	m: MachineDetail;
	tabs: DetailTab[];
	activeTab: string;
	features: readonly string[];
	/** What else the page offers in the menu (moving the machine to the other box). */
	moreActions?: MenuItem[];
	/** The colour of the header's tile (`machineColours`). */
	colour?: Color;
	/** The boxes, for the chip with the machine's box (only with a second one). */
	boxes?: MachineBoxes;
}) {
	const wide = useWideLayout();
	const now = useNow();
	const { openDialog } = useDetailActions();
	const { request, dialog } = usePowerControl();
	const consoleTab = tabs.some((t) => t.id === "console");
	const onConsole = activeTab === "console";
	const pending =
		m.pendingRestart.length > 0 &&
		(m.state === "running" || m.state === "paused");
	const uptime =
		m.state === "stopped" || m.busy ? null : formatUptime(m.startedAt, now);
	const base = `/machines/${encodeURIComponent(m.name)}`;

	// On a phone the header has no room for Restart and Pause: they come first in the menu.
	const phonePower: MenuItem[] =
		!wide && m.state === "running" && !m.busy
			? [
					{
						label: "Restart",
						icon: "restart",
						onSelect: () => request(m, "reboot"),
					},
					{
						label: "Pause",
						icon: "pause",
						onSelect: () => request(m, "pause"),
					},
					{
						label: "Force off…",
						icon: "zap",
						danger: true,
						onSelect: () => request(m, "forceOff"),
					},
					{ divider: true },
				]
			: [];
	const menu: MenuItem[] = [
		...phonePower,
		{ label: "Rename…", icon: "list", onSelect: () => openDialog("rename") },
		{ label: "Clone…", icon: "copy", onSelect: () => openDialog("clone") },
		{
			label: "Make an image…",
			icon: "layers",
			onSelect: () => openDialog("image"),
		},
		...moreActions,
		...(features.includes("machines.export")
			? [
					{
						label: "Export / convert…",
						icon: "upload" as const,
						onSelect: () => openDialog("export"),
					},
				]
			: []),
		...(features.includes("terminal.vms")
			? [
					{
						label: "Open terminal",
						icon: "terminal" as const,
						href: `/terminal/new?target=${encodeURIComponent(m.name)}`,
					},
				]
			: []),
		{ divider: true },
		{
			label: "Delete…",
			icon: "trash",
			danger: true,
			onSelect: () => openDialog("delete"),
		},
	];

	const chips = [
		m.ip && m.state !== "stopped" ? (
			<button
				key="ip"
				type="button"
				className="copy-chip"
				aria-label="Copy IP address"
				onClick={() => void copyText(m.ip ?? "")}
			>
				<em>IP</em>
				{m.ip}
				<Icon name="copy" />
			</button>
		) : null,
		uptime ? (
			<span key="up" className="mch-hmeta">
				<Icon name="clock" size="xs" />
				Up {uptime}
			</span>
		) : null,
		m.autostart ? (
			<span key="auto" className="mch-hmeta">
				<Icon name="zap" size="xs" />
				Autostart
			</span>
		) : null,
		pending ? (
			<NavLink
				key="pending"
				href={`${base}/hardware`}
				className="badge badge-warn"
			>
				<Icon name="restart" size="xs" />
				Restart pending
			</NavLink>
		) : null,
	].filter((chip) => chip !== null);

	return (
		<HeroCard
			back={{ label: "Machines", href: "/machines" }}
			tile={<MachineTile icon={osIcon(m)} colour={colour} lg />}
			title={m.title ?? m.name}
			badges={
				<Badge kind={stateKind(m.state)} dot>
					{stateLabel(m.state)}
				</Badge>
			}
			sub={
				<>
					{`${m.os.label} · ${m.vcpus} vCPU · ${formatMemoryMiB(m.memoryMiB)} · ${formatBytes(m.diskCapacityBytes)}`}
					{boxes?.multi ? (
						<span className="mch-on">
							· on <MachineBoxChip machine={m} boxes={boxes} />
						</span>
					) : null}
				</>
			}
			actions={
				<div className="mch-pw">
					<PowerButtons
						m={m}
						request={request}
						consoleTab={consoleTab}
						onConsole={onConsole}
						phone={!wide}
					/>
				</div>
			}
			more={menu}
			moreLabel={`More actions for ${m.name}`}
		>
			{chips.length > 0 ? <div className="mch-head-chips">{chips}</div> : null}
			{dialog}
		</HeroCard>
	);
}
