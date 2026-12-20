import type { HostSample } from "@neo/shared";

/** Cumulative kernel counters read at one moment. */
export interface CounterSnapshot {
	/** Monotonic time from /proc/uptime, in ms since boot. Never the wall clock. */
	uptimeMs: number;
	/** Jiffies from the aggregate cpu line of /proc/stat. */
	cpu: { idle: number; total: number };
	/** Bytes per interface from /proc/net/dev. */
	net: Record<string, { rx: number; tx: number }>;
	/** Bytes from whole disks in /proc/diskstats. */
	disk: { read: number; write: number };
}

export type Rates = Pick<HostSample, "cpuPercent" | "network"> & {
	disk: { readBps: number; writeBps: number };
};

/** Bytes (or jiffies) per second. A counter that went backwards or no elapsed time is 0, never negative. */
function perSecond(prev: number, next: number, seconds: number): number {
	if (!(seconds > 0) || next < prev) return 0;
	return (next - prev) / seconds;
}

/** Rates between two readings. An interface missing from prev has a zero rate. */
export function rates(prev: CounterSnapshot, next: CounterSnapshot): Rates {
	const seconds = (next.uptimeMs - prev.uptimeMs) / 1000;
	const totalDelta = next.cpu.total - prev.cpu.total;
	const idleDelta = next.cpu.idle - prev.cpu.idle;
	const cpuPercent =
		totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta
			? (100 * (totalDelta - idleDelta)) / totalDelta
			: 0;

	const network = Object.entries(next.net).map(([iface, now]) => {
		const before = prev.net[iface];
		return {
			iface,
			rxBps: before ? perSecond(before.rx, now.rx, seconds) : 0,
			txBps: before ? perSecond(before.tx, now.tx, seconds) : 0,
		};
	});

	return {
		cpuPercent,
		network,
		disk: {
			readBps: perSecond(prev.disk.read, next.disk.read, seconds),
			writeBps: perSecond(prev.disk.write, next.disk.write, seconds),
		},
	};
}
