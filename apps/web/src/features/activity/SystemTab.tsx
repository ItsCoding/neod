import type { DiskFact, SystemFacts } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { Status } from "@/components/ui/status-dot";
import { UsageBar } from "@/components/ui/usage-bar";
import { useHostInfo } from "@/lib/host";
import { activityHref, useShownBox } from "./box-context";
import { bytes, clock, inTime, percent, rate, uptime } from "./format";
import { SourceNotes } from "./SourceNotes";
import { useActivityLive, useSystemFacts } from "./useActivity";

/** What a disk's forecast says, in words; the reason is spelled out when there is no date. */
export function forecastText(f: DiskFact["forecast"], now: number): string {
	if (f.fullAt !== null)
		return `At the current pace (${bytes(Math.abs(f.bytesPerDay))} a day) it is full ${inTime(f.fullAt, now)}.`;
	if (f.reason === "short-history")
		return "Not enough history for a forecast yet (it needs 6 hours of samples).";
	return f.bytesPerDay < 0
		? "Usage is going down."
		: "It is not filling in any way that matters.";
}

function DiskRow({
	d,
	now,
	timeZone,
}: {
	d: DiskFact;
	now: number;
	timeZone?: string;
}) {
	const pct = d.totalBytes > 0 ? (d.usedBytes / d.totalBytes) * 100 : 0;
	return (
		<li className="act-disk">
			<div className="act-disk-h">
				<b className="mono">{d.mount}</b>
				<span className="dim">{d.fstype}</span>
				<span>
					{bytes(d.usedBytes)} of {bytes(d.totalBytes)} ({Math.round(pct)} %)
				</span>
			</div>
			<UsageBar
				size="thin"
				legend={false}
				total={d.totalBytes}
				format={bytes}
				segments={[{ label: "Used", value: d.usedBytes }]}
			/>
			<p className="dim">
				{forecastText(d.forecast, now)}
				{d.forecast.fullAt !== null ? (
					<>
						{" "}
						<span title={clock(d.forecast.fullAt, timeZone, true)}>
							({clock(d.forecast.fullAt, timeZone, true)})
						</span>
					</>
				) : null}
			</p>
		</li>
	);
}

function Facts({ facts }: { facts: SystemFacts }) {
	const timeZone = useHostInfo().data?.timeZone;
	const now = facts.at;
	const box = useShownBox();
	const busy = facts.cpuCount > 0 && facts.load.one / facts.cpuCount > 1;
	return (
		<>
			<div className="act-grid">
				<Card title="Load" subtitle={`${facts.cpuCount} cores`}>
					<Kv
						compact
						items={[
							{ k: "1 minute", value: facts.load.one.toFixed(2) },
							{ k: "5 minutes", value: facts.load.five.toFixed(2) },
							{ k: "15 minutes", value: facts.load.fifteen.toFixed(2) },
							{
								k: "Up for",
								value: uptime(facts.uptimeSeconds),
							},
						]}
					/>
					{busy ? (
						<p className="dim">
							More tasks want to run than {box?.name ?? "the host"} has cores.
						</p>
					) : null}
				</Card>
				<Card title="Memory and swap">
					<UsageBar
						legend={false}
						size="thin"
						total={facts.memory.totalBytes || 1}
						format={bytes}
						segments={[{ label: "Memory used", value: facts.memory.usedBytes }]}
					/>
					<p>
						{bytes(facts.memory.usedBytes)} of {bytes(facts.memory.totalBytes)}
					</p>
					{facts.swap.totalBytes > 0 ? (
						<p className="dim">
							Swap {bytes(facts.swap.usedBytes)} of{" "}
							{bytes(facts.swap.totalBytes)}
						</p>
					) : (
						<p className="dim">No swap is set up.</p>
					)}
				</Card>
				<Card
					title="Pressure"
					subtitle="How long tasks waited, last 10 seconds"
				>
					{facts.pressure.cpu === null &&
					facts.pressure.memory === null &&
					facts.pressure.io === null ? (
						<p className="dim">
							This kernel has no pressure files (it needs a 4.20 kernel with PSI
							switched on).
						</p>
					) : (
						<Kv
							compact
							items={[
								{ k: "CPU", value: pressureText(facts.pressure.cpu) },
								{ k: "Memory", value: pressureText(facts.pressure.memory) },
								{ k: "Disk I/O", value: pressureText(facts.pressure.io) },
							]}
						/>
					)}
				</Card>
			</div>

			<Card
				title="Disks"
				subtitle="Local file systems, with when each would fill"
			>
				{facts.disks.length === 0 ? (
					<Empty
						icon="hard-drive"
						title="No local disks found"
						text="Only ext4, xfs, btrfs, f2fs and zfs file systems are listed. Network shares are on the Storage page."
					/>
				) : (
					<ul className="act-disks">
						{facts.disks.map((d) => (
							<DiskRow key={d.mount} d={d} now={now} timeZone={timeZone} />
						))}
					</ul>
				)}
			</Card>

			<div className="act-grid">
				<Card title="Temperatures and fans">
					{facts.sensors.length === 0 ? (
						<p className="dim">
							The kernel reports no sensors here (hwmon). On a virtual or cloud
							host that is normal.
						</p>
					) : (
						<ul className="act-sensors">
							{facts.sensors.map((s) => (
								<li key={`${s.chip}/${s.label}/${s.kind}`}>
									<span>
										{s.label} <span className="dim">{s.chip}</span>
									</span>
									<b
										className={
											s.kind === "temp" && s.high !== null && s.value >= s.high
												? "is-hot"
												: undefined
										}
									>
										{s.kind === "temp"
											? `${Math.round(s.value)} °C`
											: `${Math.round(s.value)} rpm`}
									</b>
								</li>
							))}
						</ul>
					)}
				</Card>
				<Card title="Failed units">
					{!facts.failedUnits.known ? (
						<p className="dim">
							systemd could not be asked, so this list means nothing.
						</p>
					) : facts.failedUnits.units.length === 0 ? (
						<Status kind="running">No failed units</Status>
					) : (
						<ul className="act-failed">
							{facts.failedUnits.units.map((u) => (
								<li key={u.unit}>
									<Status kind="error">{u.unit}</Status>
									<span className="dim">{u.description}</span>
								</li>
							))}
						</ul>
					)}
				</Card>
			</div>
		</>
	);
}

const pressureText = (v: number | null) =>
	v === null ? "not available" : percent(v);

function Services() {
	const box = useShownBox()?.box ?? "local";
	const live = useActivityLive();
	const units = (live.latest?.rows ?? [])
		.filter((r) => r.kind === "unit")
		.sort((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes);
	if (!live.latest) return <Skeleton lines={3} />;
	if (units.length === 0)
		return (
			<>
				<SourceNotes sources={live.latest.sources} only={["cgroups"]} />
				<p className="dim">No services measured yet.</p>
			</>
		);
	return (
		<ul className="act-units">
			<li className="act-units-h">
				<span className="act-unit-name">Service</span>
				<span>CPU</span>
				<span>Memory</span>
				<span>Disk I/O</span>
			</li>
			{units.slice(0, 15).map((u) => (
				<li key={u.key}>
					<NavLink
						href={activityHref("processes", box)}
						className="act-unit-name"
					>
						<b>{u.name}</b>
					</NavLink>
					<span>{percent(u.cpuPct)}</span>
					<span>{bytes(u.memBytes)}</span>
					<span className="dim">{rate(u.ioReadBps + u.ioWriteBps)}</span>
				</li>
			))}
		</ul>
	);
}

/** System: load, memory, pressure, disks with a fill forecast, sensors, failed units and what the services use. */
export function SystemTab() {
	const facts = useSystemFacts();
	const box = useShownBox();
	const failed = facts.isError || facts.failureCount > 0;
	// a box's facts of an earlier look are not shown as this one's
	const current = box && failed ? undefined : facts.data;
	return (
		<div className="act-tab act-system">
			{current ? (
				<Facts facts={current} />
			) : failed ? (
				<Banner kind="warn" title="System numbers are not available">
					{box?.name ?? "The host"} did not answer just now. This page tries
					again every few seconds.
				</Banner>
			) : (
				<Skeleton lines={5} />
			)}
			<Card
				title="Services"
				subtitle={`What ${box ? `${box.name}'s` : "the host's"} own services use`}
			>
				<Services />
			</Card>
		</div>
	);
}
