import type { ActivityKind, ActivityRow } from "@neo/shared";
import { formatBytes, formatShortDateTime, formatTime } from "@/lib/format";

/** Bytes through the one byte formatter (`lib/format`, decimal units: "1.2 GB", "340 MB"). */
export const bytes = formatBytes;

/** A rate in bytes per second as "1.2 MB/s"; under a kilobyte it is "0 B/s" so a quiet row reads as quiet. */
export function rate(value: number): string {
	if (!Number.isFinite(value) || value < 1) return "0 B/s";
	return `${bytes(value)}/s`;
}

/** A percent of the host: one decimal below 10, whole above, "<0.1 %" for a trace. */
export function percent(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "0 %";
	if (value < 0.1) return "<0.1 %";
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} %`;
}

export type Metric = "cpu" | "memory" | "disk" | "network";

export const METRIC_LABEL: Record<Metric, string> = {
	cpu: "CPU",
	memory: "Memory",
	disk: "Disk I/O",
	network: "Network",
};

/** What one row counts for in a metric: CPU share, bytes, bytes per second (read plus write, received plus sent). */
export function metricValue(row: ActivityRow, metric: Metric): number {
	switch (metric) {
		case "cpu":
			return row.cpuPct;
		case "memory":
			return row.memBytes;
		case "disk":
			return row.ioReadBps + row.ioWriteBps;
		case "network":
			return row.netRxBps + row.netTxBps;
	}
}

export function metricText(value: number, metric: Metric): string {
	if (metric === "cpu") return percent(value);
	if (metric === "memory") return bytes(value);
	return rate(value);
}

/** Where a row's own page is, for the drill-down links. */
export function hrefOf(row: ActivityRow): string | null {
	if (row.kind === "stack") return `/docker/${encodeURIComponent(row.key)}`;
	if (row.kind === "container" && row.stack)
		return `/docker/${encodeURIComponent(row.stack)}`;
	if (row.kind === "vm") return `/machines/${encodeURIComponent(row.name)}`;
	return null;
}

export const KIND_LABEL: Record<ActivityKind, string> = {
	host: "Host",
	vm: "Machine",
	container: "Container",
	stack: "Stack",
	unit: "Service",
	disk: "Disk",
};

/** "in 12 days", "in 3 h", for a forecast date. */
export function inTime(at: number, now: number): string {
	const minutes = Math.max(0, Math.round((at - now) / 60_000));
	if (minutes < 60) return `in ${Math.max(1, minutes)} min`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `in ${hours} h`;
	const days = Math.round(hours / 24);
	if (days < 90) return `in ${days} days`;
	return `in ${Math.round(days / 30)} months`;
}

/** "5 days 3 h" for an uptime in seconds. */
export function uptime(seconds: number): string {
	const total = Math.floor(seconds / 60);
	const days = Math.floor(total / 1440);
	const hours = Math.floor((total % 1440) / 60);
	const minutes = total % 60;
	if (days > 0) return `${days} d ${hours} h`;
	if (hours > 0) return `${hours} h ${minutes} min`;
	return `${minutes} min`;
}

export function clock(at: number, timeZone?: string, withDay = false): string {
	return withDay ? formatShortDateTime(at, timeZone) : formatTime(at, timeZone);
}

/** Docker reports a container's network and disk counters rounded to three digits, so the rates built from them are approximate. */
export const CONTAINER_IO_NOTE =
	"Container network and disk rates are approximate: Docker reports its counters rounded.";
