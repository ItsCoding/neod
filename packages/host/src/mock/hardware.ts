import type {
	HardwareDriver,
	RawHardware,
	RawHardwareFacts,
	RawThread,
} from "../ports.js";

// A mock machine for the Hardware tab: 6 cores with 2 threads, one package temperature, an integrated GPU, one disk, one NFS share.
// The counters are cumulative like the kernel's and each is the integral of a rate with a slow wave on top that never goes
// below zero, so a rate computed from two readings is never negative and the charts move.

const START = Date.UTC(2026, 9, 27, 12, 0, 0);
const THREADS = 12;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export interface MockHardwareOptions {
	/** The clock of the readings (tests step it). */
	clock?: () => number;
}

/** The integral of `base + wave * sin(2 pi t / period)` from 0 to `t` (seconds), never negative while `wave <= base`. */
const integral = (
	t: number,
	base: number,
	wave: number,
	period: number,
	phase = 0,
): number => {
	const w = (2 * Math.PI) / period;
	return base * t + (wave / w) * (Math.cos(phase) - Math.cos(w * t + phase));
};
const rate = (
	t: number,
	base: number,
	wave: number,
	period: number,
	phase = 0,
): number => base + wave * Math.sin(((2 * Math.PI) / period) * t + phase);

export function createMockHardware(
	options: MockHardwareOptions = {},
): HardwareDriver {
	const clock = options.clock ?? Date.now;

	async function read(): Promise<RawHardware> {
		const at = clock();
		const t = Math.max(0, (at - START) / 1000);
		const threads: RawThread[] = Array.from({ length: THREADS }, (_, id) => {
			// share of the thread in use: 10 to 60 percent, a different phase for every thread
			const base = 0.3 + (id % 3) * 0.05;
			const phase = id * 0.9;
			const used = integral(t, base, 0.2, 120, phase);
			return {
				id,
				core: id - (id % 2),
				busy: Math.round(used * 100),
				total: Math.round(t * 100),
				mhz: Math.round(rate(t, 2800, 1200, 45, phase)),
				deepIdleUs: Math.round((t - used) * 0.8 * 1e6),
			};
		});
		return {
			at,
			threads,
			temps: [
				{
					chip: "k10temp",
					label: "Tctl",
					celsius: rate(t, 58, 8, 150),
					highCelsius: null,
				},
				{
					chip: "amdgpu",
					label: "edge",
					celsius: rate(t, 46, 4, 200),
					highCelsius: null,
				},
			],
			gpu: {
				busyPct: Math.max(0, Math.round(rate(t, 6, 5, 80))),
				mhz: Math.round(rate(t, 800, 400, 60)),
				tempC: rate(t, 46, 4, 200),
				powerW: rate(t, 15, 3, 70),
				vramUsed: 256 * MIB,
				vramTotal: 512 * MIB,
				gttUsed: 12 * MIB,
				gttTotal: 15 * GIB,
			},
			memory: {
				swapInPages: Math.round(integral(t, 2, 2, 300)),
				swapOutPages: Math.round(integral(t, 3, 3, 300, 1)),
				majFaults: Math.round(integral(t, 5, 4, 100)),
				oomKills: 0,
				dirtyBytes: Math.round(rate(t, 400, 300, 90)) * 1024,
			},
			disks: [
				{
					name: "sda",
					readBytes: Math.round(integral(t, 2 * MIB, 1.5 * MIB, 90)),
					writeBytes: Math.round(integral(t, MIB, 0.8 * MIB, 110)),
					ios: Math.round(integral(t, 120, 80, 100)),
					busyMs: Math.round(integral(t, 80, 60, 130)),
				},
			],
			nfs: [
				{
					name: "movies",
					readBytes: Math.round(integral(t, 20 * MIB, 15 * MIB, 200)),
					writeBytes: 0,
					requests: Math.round(integral(t, 40, 30, 200)),
					// about 6 ms a request, in milliseconds of round trip time
					rttMs: Math.round(integral(t, 40, 30, 200) * 6),
					also: [],
				},
			],
			network: {
				tcpRetrans: Math.round(integral(t, 0.3, 0.2, 60)),
				tcpInErrs: Math.round(t / 600),
				established: Math.round(rate(t, 7, 2, 90)),
				conntrack: Math.round(rate(t, 150, 20, 120)),
				conntrackMax: 262_144,
				openFiles: Math.round(rate(t, 2700, 100, 300)),
			},
			sources: Object.fromEntries(
				[
					"cpu",
					"cpufreq",
					"cpuidle",
					"temperature",
					"gpu",
					"memory",
					"disk",
					"nfs",
					"network",
				].map((name) => [name, { ok: true, reason: null }]),
			),
		};
	}

	async function facts(): Promise<RawHardwareFacts> {
		return {
			pstateMode: "active",
			governor: "powersave",
			boost: "on",
			energyProfile: "performance",
			cpuModel: "AMD Ryzen 5 5600U with Radeon Graphics",
			threadCount: THREADS,
			coreCount: THREADS / 2,
		};
	}

	return { read, facts };
}
