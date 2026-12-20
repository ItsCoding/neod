import type { HardwareLive, HardwarePoint, HardwareSeries } from "@neo/shared";

/** The server answers at most this many series per call (`HardwareSeriesInput`). */
export const SERIES_PER_CALL = 32;

/** The live range keeps this many readings: 5 minutes at the 5 s cadence. */
export const LIVE_KEEP = 60;

export function chunkNames(
	names: readonly string[],
	size = SERIES_PER_CALL,
): string[][] {
	const out: string[][] = [];
	for (let i = 0; i < names.length; i += size)
		out.push(names.slice(i, i + size));
	return out;
}

/**
 * The newest readings as the series the saved history would give, under the names the server saves them by (the spec's
 * templates; `disk` and `nfs` names are already series-safe in `HardwareLive`). A value that is null is not a point.
 */
export function liveSeries(readings: readonly HardwareLive[]): HardwareSeries {
	const lines = new Map<string, HardwarePoint[]>();
	for (const r of readings) {
		const put = (name: string, value: number | null | undefined) => {
			if (value == null || !Number.isFinite(value)) return;
			const line = lines.get(name) ?? [];
			line.push({ at: r.at, value });
			lines.set(name, line);
		};
		const tctl = r.temps.find((t) => t.name === "Tctl");
		put("cpu.temp.tctl", tctl?.celsius);
		put("power.package.w", r.power.packageW);
		put("power.core.w", r.power.coreW);
		if (r.gpu) {
			put("gpu.busy", r.gpu.busyPct);
			put("gpu.mhz", r.gpu.mhz);
			put("gpu.vram.used", r.gpu.vramUsed);
			put("gpu.gtt.used", r.gpu.gttUsed);
			put("gpu.power.w", r.power.gpuW);
			put(
				"gpu.temp",
				r.temps.find((t) => t.name.startsWith("amdgpu "))?.celsius,
			);
		}
		put("mem.swapin.pps", r.memory.swapInPps);
		put("mem.swapout.pps", r.memory.swapOutPps);
		put("mem.majfault.ps", r.memory.majFaultPs);
		put("mem.dirty", r.memory.dirtyBytes);
		put("net.tcp.retrans.ps", r.network.tcpRetransPs);
		put("net.conntrack", r.network.conntrack);
		put("sys.files", r.network.openFiles);
		for (const d of r.disks) {
			put(`disk.${d.name}.read.bps`, d.readBps);
			put(`disk.${d.name}.write.bps`, d.writeBps);
			put(`disk.${d.name}.iops`, d.iops);
			put(`disk.${d.name}.busy`, d.busyPct);
		}
		for (const n of r.nfs) {
			put(`nfs.${n.mount}.read.bps`, n.readBps);
			put(`nfs.${n.mount}.write.bps`, n.writeBps);
			put(`nfs.${n.mount}.latency.ms`, n.latencyMs);
		}
		for (const t of r.threads) {
			put(`cpu.thread.${t.id}.usage`, t.usagePct);
			put(`cpu.thread.${t.id}.mhz`, t.mhz);
			put(`cpu.thread.${t.id}.c3`, t.idleSharePct);
		}
	}
	return [...lines].map(([name, points]) => ({ name, points }));
}

/** Lines on one shared time axis: a line that has no point at a time has `null` there (the chart breaks the line). */
export function alignLines(lines: HardwareSeries): {
	times: number[];
	data: Map<string, (number | null)[]>;
} {
	const times = [
		...new Set(lines.flatMap((l) => l.points.map((p) => p.at))),
	].sort((a, b) => a - b);
	const data = new Map<string, (number | null)[]>();
	for (const line of lines) {
		const at = new Map(line.points.map((p) => [p.at, p.value]));
		data.set(
			line.name,
			times.map((t) => at.get(t) ?? null),
		);
	}
	return { times, data };
}

/** The mean of the lines at each time they have a point at (a line without one is left out of that time's mean). */
export function averageOf(
	lines: HardwareSeries,
	name: string,
): HardwareSeries[number] {
	const sums = new Map<number, { n: number; sum: number }>();
	for (const line of lines)
		for (const p of line.points) {
			const s = sums.get(p.at) ?? { n: 0, sum: 0 };
			s.n += 1;
			s.sum += p.value;
			sums.set(p.at, s);
		}
	return {
		name,
		points: [...sums]
			.sort((a, b) => a[0] - b[0])
			.map(([at, s]) => ({ at, value: s.sum / s.n })),
	};
}

const HOUR_MS = 3_600_000;

/**
 * Energy in kWh: the watts series integrated over time (trapezoids). A gap longer than three times the usual step (the collector
 * was not running) counts for nothing, so a day with a restart is not billed for the hours nobody measured. Null without two points.
 */
export function integrateKwh(points: readonly HardwarePoint[]): number | null {
	if (points.length < 2) return null;
	const steps = points
		.slice(1)
		.map((p, i) => p.at - (points[i] as HardwarePoint).at)
		.filter((s) => s > 0)
		.sort((a, b) => a - b);
	if (steps.length === 0) return null;
	const limit = 3 * (steps[Math.floor(steps.length / 2)] as number);
	let wattHours = 0;
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1] as HardwarePoint;
		const b = points[i] as HardwarePoint;
		const dt = b.at - a.at;
		if (dt <= 0 || dt > limit) continue;
		wattHours += (((a.value + b.value) / 2) * dt) / HOUR_MS;
	}
	return wattHours / 1000;
}
