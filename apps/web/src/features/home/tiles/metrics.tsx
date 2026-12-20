import type { ReactNode } from "react";
import type { Series } from "@/components/charts/TimeSeriesChart";
import type { IconName } from "@/components/icons";
import { UsageBar } from "@/components/ui/usage-bar";
import type { RouterOutputs } from "@/lib/trpc";

export type Sample = RouterOutputs["metrics"]["history"][number];

/** Decimal units labelled GB, as on the machines pages and in the server's messages. */
const gb = (bytes: number) => bytes / 1e9;
const mbytes = (bytesPerSecond: number) => bytesPerSecond / 1e6;
const mbits = (bytesPerSecond: number) => (bytesPerSecond * 8) / 1e6;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const f1 = (n: number) => n.toFixed(1);
/** Chart ceiling with headroom over the highest point. */
const peak = (values: number[]) => Math.max(1, ...values) * 1.15;

export type MetricKey = "cpu" | "memory" | "disk-io" | "network";

/** What one load tile shows: the head, the number, the lines under it, and the series its chart draws. */
export type MetricCard = {
	key: MetricKey;
	icon: IconName;
	name: string;
	/** Mono note in the head (load averages, cache, capacity, interfaces). */
	em?: string;
	big: string;
	small?: string;
	bar?: ReactNode;
	/** The line under the number. */
	sub?: string;
	series: Series[];
	max: number;
};

/** The four load tiles' content from the latest sample and the samples of the range. */
export function metricCards(
	latest: Sample,
	samples: Sample[],
): Record<MetricKey, MetricCard> {
	const { memory, disk, network } = latest;
	const reads = samples.map((s) => mbytes(s.disk.readBps));
	const writes = samples.map((s) => mbytes(s.disk.writeBps));
	const total = samples.map((s) => mbytes(s.disk.readBps + s.disk.writeBps));
	const downs = samples.map((s) => mbits(sum(s.network.map((n) => n.rxBps))));
	const ups = samples.map((s) => mbits(sum(s.network.map((n) => n.txBps))));
	const down = mbits(sum(network.map((n) => n.rxBps)));
	const up = mbits(sum(network.map((n) => n.txBps)));
	return {
		cpu: {
			key: "cpu",
			icon: "cpu",
			name: "CPU",
			em: `load ${latest.load1.toFixed(2)} ${latest.load5.toFixed(2)} ${latest.load15.toFixed(2)}`,
			big: String(Math.round(latest.cpuPercent)),
			small: "%",
			bar: (
				<UsageBar
					size="thin"
					legend={false}
					total={100}
					segments={[{ label: "CPU", value: latest.cpuPercent }]}
				/>
			),
			sub:
				latest.temperatureC === undefined
					? undefined
					: `${latest.temperatureC} °C`,
			series: [
				{
					data: samples.map((s) => s.cpuPercent),
					label: "CPU",
					unit: " %",
					dec: 0,
				},
			],
			max: 100,
		},
		memory: {
			key: "memory",
			icon: "memory",
			name: "Memory",
			em: `+${f1(gb(memory.cache))} GB cache`,
			big: f1(gb(memory.used)),
			small: `/ ${f1(gb(memory.total))} GB`,
			bar: (
				<UsageBar
					size="thin"
					legend={false}
					total={memory.total}
					format={(v) => `${f1(gb(v))} GB`}
					segments={[
						{ label: "Used", value: memory.used },
						{ label: "Cache", value: memory.cache, kind: "hatched" },
					]}
				/>
			),
			sub: `${f1(gb(memory.total - memory.used))} GB available`,
			series: [
				{
					data: samples.map((s) => gb(s.memory.used)),
					label: "Used",
					unit: " GB",
					dec: 1,
				},
			],
			max: gb(memory.total),
		},
		"disk-io": {
			key: "disk-io",
			icon: "hard-drive",
			name: "Disk I/O",
			em: `${f1(gb(disk.used))} / ${f1(gb(disk.total))} GB`,
			big: f1(mbytes(disk.readBps + disk.writeBps)),
			small: "MB/s",
			bar: (
				<UsageBar
					size="thin"
					legend={false}
					total={disk.total}
					format={(v) => `${f1(gb(v))} GB`}
					segments={[{ label: "Used", value: disk.used }]}
				/>
			),
			sub: `read ${f1(mbytes(disk.readBps))} · write ${f1(mbytes(disk.writeBps))} MB/s`,
			series: [
				{ data: reads, label: "Read", unit: " MB/s", dec: 1 },
				{ data: writes, label: "Write", unit: " MB/s", dec: 1 },
			],
			max: peak(total),
		},
		network: {
			key: "network",
			icon: "arrows-up-down",
			name: "Network",
			em: network.map((n) => n.iface).join(" ") || undefined,
			big: String(Math.round(down)),
			small: "Mb/s ↓",
			sub: `↑ ${f1(up)} Mb/s`,
			series: [
				{ data: downs, label: "Down", unit: " Mb/s", dec: 1 },
				{ data: ups, label: "Up", unit: " Mb/s", dec: 1 },
			],
			max: peak([...downs, ...ups]),
		},
	};
}
