import {
	type MachineDetail,
	type MachineLogLine,
	networkName,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Kv, type KvItem } from "@/components/ui/kv";
import { ActivityBreakdown } from "@/features/activity/ActivityBreakdown";
import { firstStartFacts } from "@/features/machines/detail/FirstStartNotice";
import { MachineColourCard } from "@/features/machines/detail/MachineColourCard";
import { TerminalAccessCard } from "@/features/machines/detail/TerminalAccessCard";
import { VitalsCharts } from "@/features/machines/detail/VitalsCharts";
import {
	formatBytes,
	formatClock,
	formatMemoryMiB,
} from "@/features/machines/format";
import { useWebAddresses } from "@/features/machines/queries";
import { AutoUpdateLine } from "@/features/maintenance/autoupdate/AutoUpdateLine";
import { NotesAtThing } from "@/features/notes/at-thing/NotesAtThing";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";

const SCREEN_EVERY_MS = 5000;

/** The console thumbnail: a screenshot every 5 s while the machine runs and the page is visible. */
function ScreenThumb({ m }: { m: MachineDetail }) {
	const [tick, setTick] = useState(0);
	const running = m.state === "running";
	useEffect(() => {
		if (!running) return;
		const timer = setInterval(() => {
			if (!document.hidden) setTick((t) => t + 1);
		}, SCREEN_EVERY_MS);
		return () => clearInterval(timer);
	}, [running]);
	if (!running) {
		return (
			<div className="mch-thumb is-off">
				<div className="mch-off">
					<Icon name="power" size="xl" />
					<b>{m.state === "stopped" ? "Powered off" : "Not running"}</b>
					<span>The screen shows once the machine runs.</span>
				</div>
			</div>
		);
	}
	return (
		<div className="mch-thumb">
			<img
				className="mch-thumb-img"
				alt={`Screen of ${m.name}`}
				src={`/api/machines/${encodeURIComponent(m.name)}/screenshot.png?t=${tick}`}
			/>
		</div>
	);
}

function RecentEvents({ name, timeZone }: { name: string; timeZone?: string }) {
	const events = useQuery({
		queryKey: ["machines", "logs", name, "events"],
		queryFn: (): Promise<MachineLogLine[]> =>
			trpcClient.machines.logs.query({ name, source: "events", lines: 6 }),
	});
	if (events.isError)
		return <p className="dim">Events are not available right now.</p>;
	if (!events.data?.length) return <p className="dim">No events yet.</p>;
	return (
		<ul className="list">
			{events.data.map((line) => (
				<li
					key={`${line.at}-${line.source}-${line.message}`}
					className="row g12"
				>
					<span className="mono dim">
						{formatClock(line.at, timeZone, true)}
					</span>
					<span className="grow">{line.message}</span>
					{line.level !== "info" ? (
						<Badge kind={line.level === "error" ? "error" : "warn"}>
							{line.level}
						</Badge>
					) : null}
				</li>
			))}
		</ul>
	);
}

/** The facts of the machine, as the detail lists them. */
function facts(m: MachineDetail, timeZone?: string): KvItem[] {
	const nics = m.nics.map((n) => networkName(n.source));
	return [
		{ k: "Guest OS", value: m.os.label },
		...firstStartFacts(m),
		{ k: "Architecture", value: `${m.arch} · ${m.machineType}` },
		{ k: "CPU model", value: m.cpuModel, mono: true },
		{
			k: "Firmware",
			value:
				m.firmware === "bios"
					? "BIOS"
					: m.firmware === "uefi"
						? "UEFI"
						: "UEFI with Secure Boot",
		},
		{ k: "TPM", value: m.tpm ? "2.0 (emulated)" : "none" },
		{
			k: "Memory",
			value: `${formatMemoryMiB(m.memoryMiB)} (maximum ${formatMemoryMiB(m.maxMemoryMiB)})`,
		},
		{
			k: "Disks",
			value:
				m.disks
					.map((d) => `${d.target} ${formatBytes(d.capacityBytes)}`)
					.join(" · ") || "none",
		},
		{ k: "Network", value: nics.join(" · ") || "none" },
		{
			k: "Boot order",
			value: m.bootOrder
				.map((d) =>
					d === "cdrom" ? "CD / DVD" : d === "disk" ? "Hard disk" : "Network",
				)
				.join(" → "),
		},
		{ k: "Autostart", value: m.autostart ? "On" : "Off" },
		{ k: "Machine ID", value: m.id, mono: true, copy: m.id },
		{ k: "Time zone", value: timeZone ?? "host" },
	];
}

export function OverviewTab({ m }: { m: MachineDetail }) {
	const host = useHostInfo();
	const timeZone = host.data?.timeZone;
	const web = useWebAddresses().get(m.name);
	const activityOn = useFeatures()?.includes("activity") === true;
	const items = facts(m, timeZone);
	if (web)
		items.splice(items.findIndex((i) => i.k === "Network") + 1, 0, {
			k: "Web address",
			mono: true,
			copy: web.url,
			value: (
				<a href={web.url} target="_blank" rel="noreferrer noopener">
					{web.url.replace(/^https:\/\//, "")}
				</a>
			),
		});
	return (
		<div className="mch-ovg">
			<div className="mch-ovl">
				<VitalsCharts m={m} timeZone={timeZone} />
				<ActivityBreakdown subject={{ kind: "vm", key: m.id }} label={m.name} />
			</div>
			<div className="mch-ovr">
				{/* The way into the console is the header's Console button; the preview is only a preview (P-50). */}
				<Card title="Console" className="mch-prevcard">
					<ScreenThumb m={m} />
				</Card>
				<MachineColourCard key={m.id} m={m} />
				<TerminalAccessCard m={m} />
				<NotesAtThing id={m.id} kind="machine" />
				<Card title="Details" className="mch-facts">
					<Kv items={items} />
					<AutoUpdateLine kind="vm" itemRef={m.id} />
				</Card>
				{/* One events source: the Activity card of this machine; this short list is only for a host without Activity (P-69). */}
				{activityOn ? null : (
					<Card title="Recent events" className="mch-recent">
						<RecentEvents name={m.name} timeZone={timeZone} />
					</Card>
				)}
			</div>
		</div>
	);
}
