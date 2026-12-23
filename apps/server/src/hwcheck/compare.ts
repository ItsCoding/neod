import type { HwCompareRow, HwPart, HwResult, HwRun } from "@neo/shared";

// Two saved checks side by side (the same box at two times, or the two boxes). Only figures both could have: a row appears when at
// least one of the two has the value. `better` is "same" within 5 %.

type Spec = {
	part: HwPart;
	key: string;
	label: string;
	unit: string;
	/** Higher is better (speeds), or lower (faults, wear, temperature). */
	higher: boolean;
	read: (r: HwResult) => number | null;
};

const GB = 1024 ** 3;
const maxOf = (values: Array<number | null>): number | null => {
	const known = values.filter((v): v is number => v !== null);
	return known.length === 0 ? null : Math.max(...known);
};

const SPECS: Spec[] = [
	{
		part: "memory",
		key: "memory.size",
		label: "Memory",
		unit: "GB",
		higher: true,
		read: (r) =>
			r.memory?.totalBytes != null
				? Math.round((r.memory.totalBytes / GB) * 10) / 10
				: null,
	},
	{
		part: "memory",
		key: "memory.speed",
		label: "Memory speed",
		unit: "MT/s",
		higher: true,
		read: (r) => r.memory?.speedMTs ?? null,
	},
	{
		part: "memory",
		key: "memory.faults",
		label: "Memory faults",
		unit: "",
		higher: false,
		read: (r) => r.memory?.faults ?? null,
	},
	{
		part: "disk",
		key: "disk.read",
		label: "Disk read speed",
		unit: "MB/s",
		higher: true,
		read: (r) => r.disk?.readMBps ?? null,
	},
	{
		part: "disk",
		key: "disk.write",
		label: "Disk write speed",
		unit: "MB/s",
		higher: true,
		read: (r) => r.disk?.writeMBps ?? null,
	},
	{
		part: "disk",
		key: "disk.wear",
		label: "Disk wear",
		unit: "%",
		higher: false,
		read: (r) => maxOf(r.disk?.drives.map((d) => d.wearPercent) ?? []),
	},
	{
		part: "disk",
		key: "disk.temperature",
		label: "Disk temperature",
		unit: "°C",
		higher: false,
		read: (r) => maxOf(r.disk?.drives.map((d) => d.temperatureC) ?? []),
	},
	{
		part: "cpu",
		key: "cpu.single",
		label: "Processor, one thread",
		unit: "events/s",
		higher: true,
		read: (r) => r.cpu?.singleScore ?? null,
	},
	{
		part: "cpu",
		key: "cpu.multi",
		label: "Processor, all threads",
		unit: "events/s",
		higher: true,
		read: (r) => r.cpu?.multiScore ?? null,
	},
	{
		part: "cpu",
		key: "cpu.clock",
		label: "Clock under load",
		unit: "MHz",
		higher: true,
		read: (r) => r.cpu?.clockEndMHz ?? null,
	},
	{
		part: "cpu",
		key: "cpu.temperature",
		label: "Processor temperature",
		unit: "°C",
		higher: false,
		read: (r) => r.cpu?.temperatureMaxC ?? null,
	},
	{
		part: "network",
		key: "network.up",
		label: "Network, to the other box",
		unit: "Mbit/s",
		higher: true,
		read: (r) => r.network?.upMbps ?? null,
	},
	{
		part: "network",
		key: "network.down",
		label: "Network, from the other box",
		unit: "Mbit/s",
		higher: true,
		read: (r) => r.network?.downMbps ?? null,
	},
];

export function compareRuns(a: HwRun, b: HwRun): HwCompareRow[] {
	const rows: HwCompareRow[] = [];
	for (const spec of SPECS) {
		const x = a.result ? spec.read(a.result) : null;
		const y = b.result ? spec.read(b.result) : null;
		if (x === null && y === null) continue;
		let better: HwCompareRow["better"] = null;
		if (x !== null && y !== null) {
			const scale = Math.max(Math.abs(x), Math.abs(y));
			if (scale === 0 || Math.abs(x - y) <= scale * 0.05) better = "same";
			else if (spec.higher) better = x > y ? "a" : "b";
			else better = x < y ? "a" : "b";
		}
		rows.push({
			part: spec.part,
			key: spec.key,
			label: spec.label,
			unit: spec.unit,
			a: x,
			b: y,
			better,
		});
	}
	return rows;
}
