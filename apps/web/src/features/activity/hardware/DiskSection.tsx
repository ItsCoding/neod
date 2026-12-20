import type { HardwareDisk, HardwareNfs } from "@neo/shared";
import { rate } from "../format";
import { millis, pct, perSecond } from "./format";
import { HwChart, type HwRange } from "./HwChart";
import {
	ChartBox,
	Charts,
	HwSection,
	type SectionProps,
	Stat,
	Stats,
	sourceReason,
	Waiting,
} from "./parts";
import { type HwData, useHwData } from "./useHwData";

const MB = 1e6;
/** More than this many disks or shares make the page a wall of charts; the rest are counted, not drawn. */
export const SHOWN = 8;

function DiskBlock({
	d,
	data,
	range,
	timeZone,
}: {
	d: HardwareDisk;
	data: HwData;
	range: HwRange;
	timeZone?: string;
}) {
	const chart = { range, timeZone } as const;
	const base = `disk.${d.name}`;
	return (
		<section className="hw-sub" aria-label={`Disk ${d.name}`}>
			<h2 className="hw-h">Disk {d.name}</h2>
			<Stats>
				<Stat k="Read" v={rate(d.readBps ?? 0)} />
				<Stat k="Write" v={rate(d.writeBps ?? 0)} />
				<Stat k="Operations" v={perSecond(d.iops)} />
				<Stat k="Busy" v={pct(d.busyPct)} />
			</Stats>
			<Charts>
				<ChartBox title={`${d.name} throughput`}>
					<HwChart
						{...chart}
						title={`Disk ${d.name} throughput`}
						lines={[
							{ label: "Read", points: data.points(`${base}.read.bps`) },
							{ label: "Write", points: data.points(`${base}.write.bps`) },
						]}
						unit="MB/s"
						dec={2}
						scale={MB}
						floor={0.1 * MB}
					/>
				</ChartBox>
				<ChartBox title={`${d.name} operations`}>
					<HwChart
						{...chart}
						title={`Disk ${d.name} operations`}
						lines={[
							{ label: "Operations", points: data.points(`${base}.iops`) },
						]}
						unit="/s"
						dec={0}
						floor={10}
					/>
				</ChartBox>
				<ChartBox title={`${d.name} busy time`}>
					<HwChart
						{...chart}
						title={`Disk ${d.name} busy`}
						lines={[{ label: "Busy", points: data.points(`${base}.busy`) }]}
						unit="%"
						dec={0}
						max={100}
						ticks={[50]}
					/>
				</ChartBox>
			</Charts>
		</section>
	);
}

function NfsBlock({
	n,
	data,
	range,
	timeZone,
}: {
	n: HardwareNfs;
	data: HwData;
	range: HwRange;
	timeZone?: string;
}) {
	const chart = { range, timeZone } as const;
	const base = `nfs.${n.mount}`;
	return (
		<section className="hw-sub" aria-label={`Share ${n.mount}`}>
			<h2 className="hw-h">Share {n.mount}</h2>
			{n.also && n.also.length > 0 ? (
				<p className="dim hw-hint">
					Also mounted at {n.also.join(", ")}: the kernel counts them together,
					so these numbers are for all of them.
				</p>
			) : null}
			<Stats>
				<Stat k="Read" v={rate(n.readBps ?? 0)} />
				<Stat k="Write" v={rate(n.writeBps ?? 0)} />
				<Stat
					k="Latency"
					v={millis(n.latencyMs)}
					sub={n.latencyMs === null ? "no requests just now" : "per request"}
				/>
			</Stats>
			<Charts>
				<ChartBox title={`${n.mount} throughput`}>
					<HwChart
						{...chart}
						title={`Share ${n.mount} throughput`}
						lines={[
							{ label: "Read", points: data.points(`${base}.read.bps`) },
							{ label: "Write", points: data.points(`${base}.write.bps`) },
						]}
						unit="MB/s"
						dec={2}
						scale={MB}
						floor={0.1 * MB}
					/>
				</ChartBox>
				<ChartBox title={`${n.mount} latency`}>
					<HwChart
						{...chart}
						title={`Share ${n.mount} latency`}
						lines={[
							{ label: "Latency", points: data.points(`${base}.latency.ms`) },
						]}
						unit="ms"
						dec={1}
						floor={5}
					/>
				</ChartBox>
			</Charts>
		</section>
	);
}

/** Local disks (throughput, operations, busy time) and NFS shares (throughput and latency per request). */
export function DiskSection({
	live,
	recent,
	facts,
	range,
	timeZone,
}: SectionProps) {
	const disks = (live?.disks ?? []).slice(0, SHOWN);
	const shares = (live?.nfs ?? []).slice(0, SHOWN);
	const names = [
		...disks.flatMap((d) => [
			`disk.${d.name}.read.bps`,
			`disk.${d.name}.write.bps`,
			`disk.${d.name}.iops`,
			`disk.${d.name}.busy`,
		]),
		...shares.flatMap((n) => [
			`nfs.${n.mount}.read.bps`,
			`nfs.${n.mount}.write.bps`,
			`nfs.${n.mount}.latency.ms`,
		]),
	];
	const data = useHwData(names, range, recent);
	const diskReason = sourceReason(facts, "disk");
	const nfsReason = sourceReason(facts, "nfs");
	const hidden =
		Math.max(0, (live?.disks.length ?? 0) - SHOWN) +
		Math.max(0, (live?.nfs.length ?? 0) - SHOWN);
	return (
		<HwSection
			id="hw-disk"
			title="Disk and shares"
			subtitle="Throughput, operations and busy time of the disks; throughput and latency of the NFS shares"
		>
			{diskReason ? (
				<p className="dim hw-reason">{diskReason}</p>
			) : live === null ? (
				<Waiting what="disk" />
			) : disks.length === 0 ? (
				<p className="dim hw-reason">No disks were found.</p>
			) : (
				disks.map((d) => (
					<DiskBlock
						key={d.name}
						d={d}
						data={data}
						range={range}
						timeZone={timeZone}
					/>
				))
			)}
			{nfsReason ? (
				<p className="dim hw-reason">{nfsReason}</p>
			) : shares.length > 0 ? (
				shares.map((n) => (
					<NfsBlock
						key={n.mount}
						n={n}
						data={data}
						range={range}
						timeZone={timeZone}
					/>
				))
			) : null}
			{hidden > 0 ? (
				<p className="dim hw-hint">{hidden} more are not drawn here.</p>
			) : null}
		</HwSection>
	);
}
