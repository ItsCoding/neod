import type {
	HardwareFacts,
	HardwareLive,
	HardwarePoint,
	HardwareSeries,
	HardwareSourceStatus,
} from "@neo/shared";

// A little mini PC for the Hardware tab's tests: 6 cores with 2 threads, one package temperature, an integrated GPU, one disk,
// one NFS share. `reading(i)` is the i-th reading, five seconds after the one before.

export const T0 = Date.UTC(2026, 10, 17, 12);
export const MIB = 1e6;
export const GIB = 1e9;

export const SOURCE_NAMES = [
	"cpu",
	"cpufreq",
	"cpuidle",
	"temperature",
	"gpu",
	"memory",
	"disk",
	"nfs",
	"network",
	"power",
] as const;

export function reading(
	i = 0,
	patch: Partial<HardwareLive> = {},
): HardwareLive {
	return {
		at: T0 + i * 5000,
		threads: Array.from({ length: 12 }, (_, id) => ({
			id,
			core: id - (id % 2),
			usagePct: 10 + id * 5,
			mhz: 2000 + id * 100,
			idleSharePct: 40 + id,
		})),
		temps: [
			{ name: "Tctl", celsius: 62 + (i % 3), highCelsius: null },
			{ name: "amdgpu edge", celsius: 49, highCelsius: null },
		],
		power: { packageW: 20 + (i % 5), coreW: 12, gpuW: 18 },
		gpu: {
			busyPct: 6,
			mhz: 800,
			vramUsed: 256 * MIB,
			vramTotal: 512 * MIB,
			gttUsed: 12 * MIB,
			gttTotal: 15 * GIB,
		},
		memory: {
			swapInPps: 2,
			swapOutPps: 3,
			majFaultPs: 5,
			dirtyBytes: 400 * 1024,
			oomKills: 0,
		},
		disks: [
			{
				name: "sda",
				readBps: 2 * MIB,
				writeBps: MIB,
				iops: 120,
				busyPct: 8,
			},
		],
		nfs: [{ mount: "movies", readBps: 20 * MIB, writeBps: 0, latencyMs: 6 }],
		network: {
			tcpRetransPs: 0.3,
			tcpErrorsPs: 0.1,
			established: 7,
			conntrack: 164,
			conntrackMax: 262_144,
			openFiles: 2700,
		},
		...patch,
	};
}

const ok: HardwareSourceStatus = { ok: true, reason: null };

export function hwFacts(
	patch: Partial<HardwareFacts> = {},
	missing: Record<string, string> = {},
): HardwareFacts {
	return {
		pstateMode: "active",
		governor: "powersave",
		boost: "on",
		energyProfile: "performance",
		cpuModel: "AMD Ryzen 5 5600U",
		threadCount: 12,
		coreCount: 6,
		sources: Object.fromEntries(
			SOURCE_NAMES.map((name) => [
				name,
				missing[name] ? { ok: false, reason: missing[name] } : ok,
			]),
		),
		...patch,
	};
}

/** `n` points a minute apart ending at `T0`, `value(i)` each; the same times for every series, as the store writes them. */
export function points(
	n: number,
	value: (i: number) => number = () => 1,
	step = 60_000,
): HardwarePoint[] {
	return Array.from({ length: n }, (_, i) => ({
		at: T0 - (n - 1 - i) * step,
		value: value(i),
	}));
}

/** Every requested name with `n` points; `value(name, i)` picks the numbers. */
export function seriesFor(
	names: readonly string[],
	n = 30,
	value: (name: string, i: number) => number = (name, i) =>
		10 + (name.length % 7) + (i % 5),
): HardwareSeries {
	return names.map((name) => ({
		name,
		points: points(n, (i) => value(name, i)),
	}));
}
