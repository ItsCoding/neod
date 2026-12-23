import type {
	HwCpuResult,
	HwDiskResult,
	HwMemoryResult,
	HwNetworkResult,
	HwPart,
	HwResult,
} from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { Kv, type KvItem } from "@/components/ui/kv";
import { Tile } from "@/components/ui/table";
import { formatBytes } from "@/lib/format";
import { PART_ICON, PART_LABEL, VERDICT_BADGE } from "./model";

const dash = "—";
const num = (n: number | null, unit: string, digits = 0): string =>
	n === null
		? dash
		: `${n.toLocaleString("en", { maximumFractionDigits: digits })} ${unit}`;

export function memoryRows(r: HwMemoryResult): KvItem[] {
	return [
		{
			k: "Size",
			value: r.totalBytes === null ? dash : formatBytes(r.totalBytes),
		},
		{
			k: "Free when it began",
			value: r.availableBytes === null ? dash : formatBytes(r.availableBytes),
		},
		{
			k: "Tested",
			value:
				r.testedBytes > 0
					? `${formatBytes(r.testedBytes)}${r.testedShare === null ? "" : `, ${Math.round(r.testedShare * 100)} % of the memory`}`
					: "Nothing",
		},
		{ k: "Speed", value: num(r.speedMTs, "MT/s") },
		{
			k: "Slots",
			value:
				r.slotsUsed === null || r.slotsTotal === null
					? dash
					: `${r.slotsUsed} of ${r.slotsTotal} used`,
		},
		{
			k: "Errors",
			value:
				r.faults === null
					? "The test did not run"
					: r.faults === 0
						? "None"
						: `${r.faults} ${r.faults === 1 ? "test" : "tests"} found a fault`,
		},
	];
}

const READ_BACK: Record<HwDiskResult["readBack"], string> = {
	ok: "Right, read from the disk",
	bad: "Wrong or missing blocks",
	unverified: "Right, but possibly from memory",
	unstable: "Wrong at first, right when read again",
	skipped: "Not done",
};

export function diskRows(r: HwDiskResult): KvItem[] {
	const rows: KvItem[] = [
		{
			k: "Test",
			value: r.mode === "full" ? "Full" : "Quick",
		},
		{ k: "Written", value: formatBytes(r.writtenBytes) },
		{ k: "Read back right", value: formatBytes(r.verifiedBytes) },
		{ k: "Read back", value: READ_BACK[r.readBack] },
	];
	// the count of files read twice only means something for a read back that was unstable
	if (r.readBack === "unstable" && r.rereadOk > 0)
		rows.push({
			k: "Read again",
			value: `${r.rereadOk} ${r.rereadOk === 1 ? "file" : "files"}`,
		});
	if (r.problem) rows.push({ k: "Error", value: r.problem.text || dash });
	if (r.readBack === "bad" && r.holdsAboutBytes !== null)
		rows.push({
			k: "Really holds",
			value: `about ${formatBytes(r.holdsAboutBytes)}`,
		});
	rows.push(
		{ k: "Read speed", value: num(r.readMBps, "MB/s") },
		{ k: "Write speed", value: num(r.writeMBps, "MB/s") },
	);
	for (const drive of r.drives) {
		const name = drive.model ?? drive.device;
		rows.push(
			{
				k: `${name}`,
				value: `${drive.kind.toUpperCase()}${drive.sizeBytes === null ? "" : `, ${formatBytes(drive.sizeBytes)}`}`,
			},
			{
				k: "Health",
				value:
					drive.health === "passed"
						? "Good (SMART passed)"
						: drive.health === "failed"
							? "SMART failed"
							: "Not known",
			},
			{ k: "Wear", value: num(drive.wearPercent, "%") },
			{ k: "Power on", value: num(drive.powerOnHours, "hours") },
			{ k: "Temperature", value: num(drive.temperatureC, "°C") },
			{ k: "Bad blocks", value: num(drive.badBlocks, "") },
		);
	}
	return rows;
}

export function cpuRows(r: HwCpuResult): KvItem[] {
	const ghz = (mhz: number | null) =>
		mhz === null ? dash : `${(mhz / 1000).toFixed(2)} GHz`;
	return [
		{ k: "Model", value: r.model ?? dash },
		{
			k: "Cores",
			value:
				r.cores === null
					? dash
					: `${r.cores}${r.threads === null ? "" : `, ${r.threads} threads`}`,
		},
		{ k: "One thread", value: num(r.singleScore, "events/s") },
		{ k: "All threads", value: num(r.multiScore, "events/s") },
		{ k: "Clock at the start", value: ghz(r.clockStartMHz) },
		{ k: "Clock at the end", value: ghz(r.clockEndMHz) },
		{ k: "Top temperature", value: num(r.temperatureMaxC, "°C") },
		{
			k: "Slowing down",
			value: !r.hasSensors
				? "Cannot be seen (no sensors)"
				: r.throttled
					? "Yes"
					: "None",
		},
	];
}

export function networkRows(r: HwNetworkResult): KvItem[] {
	return [
		{ k: `To ${r.peer}`, value: num(r.upMbps, "Mbit/s") },
		{ k: `From ${r.peer}`, value: num(r.downMbps, "Mbit/s") },
		{ k: "Measured for", value: `${r.seconds} seconds each way` },
		{ k: "Measured through", value: "the ssh connection" },
	];
}

function rowsOf(part: HwPart, result: HwResult): KvItem[] {
	switch (part) {
		case "memory":
			return result.memory ? memoryRows(result.memory) : [];
		case "disk":
			return result.disk ? diskRows(result.disk) : [];
		case "cpu":
			return result.cpu ? cpuRows(result.cpu) : [];
		case "network":
			return result.network ? networkRows(result.network) : [];
	}
}

/** One part of a result: its verdict, what the box said about it in words, what the result covers, and the figures. */
export function PartVerdict({
	part,
	result,
}: {
	part: HwPart;
	result: HwResult;
}) {
	const r = result[part];
	if (!r) return null;
	const badge = VERDICT_BADGE[r.verdict];
	const rows = rowsOf(part, result);
	return (
		<article
			className={`card bx-v${r.verdict === "bad" ? " is-bad" : ""}`}
			aria-label={PART_LABEL[part]}
		>
			<Tile icon={PART_ICON[part]} />
			<div className="bx-v-h">
				<h2>{PART_LABEL[part]}</h2>
				<Badge kind={badge.kind} icon={badge.icon}>
					{badge.label}
				</Badge>
			</div>
			<p className="bx-v-t">{r.summary}</p>
			{r.note ? <p className="bx-v-n">{r.note}</p> : null}
			{rows.length > 0 ? (
				<details className="bx-v-x">
					<summary>More numbers</summary>
					<Kv items={rows} compact />
				</details>
			) : null}
		</article>
	);
}
