import { z } from "zod";
import { ActivityForBox, ActivityRange } from "./activity.js";

// Hardware metrics of the Activity app (docs/superpowers/specs/2026-11-17-hardware-metrics-design.md): per-thread CPU usage and
// clock, temperature, power, GPU, memory and swap, disks, NFS shares and TCP health, with saved history in the generic metric
// table. Also the root helper operation `power.read` (the RAPL energy counters, which only root may read).

// ---- helper operation power.read ----

/** Domains one answer holds: package, core, uncore, dram and a few more; a machine has one or two packages. */
export const POWER_DOMAINS_MAX = 8;

/** No arguments: the helper reads fixed files of a fixed directory and nothing a request says reaches a path. */
export const PowerReadArgs = z.strictObject({});
export type PowerReadArgs = z.infer<typeof PowerReadArgs>;

/** One RAPL domain: its name (`package-0`, `core`), its energy counter and the value it wraps at, in microjoules. */
export const PowerDomain = z.strictObject({
	name: z.string().min(1).max(40),
	energyUj: z.number().int().nonnegative(),
	rangeUj: z.number().int().positive(),
});
export type PowerDomain = z.infer<typeof PowerDomain>;

export const PowerReadResult = z.strictObject({
	domains: z.array(PowerDomain).max(POWER_DOMAINS_MAX),
});
export type PowerReadResult = z.infer<typeof PowerReadResult>;

/**
 * The refusal of `power.read` when powercap domains exist but none could be read (the counters are root-only: a sandbox or
 * permission that blocks the helper looks like this). Fixed text, no path; the server recognises it and tells the owner so,
 * which is not the same as "this machine has no power counters" (an empty list).
 */
export const POWER_UNREADABLE_MESSAGE = "The power counters could not be read";

// ---- what the server sends to the Hardware tab ----

/** A saved series name: dotted, lower case, from the fixed templates of the spec (`cpu.thread.3.usage`, `disk.sda.iops`). */
export const HardwareSeriesName = z.string().regex(/^[a-z0-9._:-]{1,120}$/);

export const HardwareSeriesInput = z.strictObject({
	names: z.array(HardwareSeriesName).min(1).max(32),
	range: ActivityRange,
});
export type HardwareSeriesInput = z.infer<typeof HardwareSeriesInput>;

export const HardwareSeriesQuery = HardwareSeriesInput.extend(ActivityForBox);
export type HardwareSeriesQuery = z.input<typeof HardwareSeriesQuery>;

/** The most points one series holds: the longest tier answer is 7 days at 5 minutes (2,016); 1 d at 1 minute is 1,440. */
export const HARDWARE_SERIES_POINTS = 2100;

export const HardwarePoint = z.object({
	at: z.number().int().nonnegative(),
	value: z.number(),
});
export type HardwarePoint = z.infer<typeof HardwarePoint>;

export const HardwareSeries = z.array(
	z.object({
		name: HardwareSeriesName,
		points: z.array(HardwarePoint).max(HARDWARE_SERIES_POINTS),
	}),
);
export type HardwareSeries = z.infer<typeof HardwareSeries>;

const Num = z.number().nonnegative().nullable();

export const HardwareThread = z.object({
	id: z.number().int().nonnegative(),
	/** The core this thread belongs to (sibling threads share it). */
	core: z.number().int().nonnegative(),
	usagePct: z.number().min(0).max(100),
	mhz: Num,
	/** Share of the last interval the thread spent in its deepest idle state. */
	idleSharePct: z.number().min(0).max(100).nullable(),
});
export type HardwareThread = z.infer<typeof HardwareThread>;

export const HardwareTemp = z.object({
	name: z.string().max(80),
	celsius: z.number(),
	highCelsius: z.number().nullable(),
});
export type HardwareTemp = z.infer<typeof HardwareTemp>;

/** The processor's sensor by the names of `HardwareLive.temps`: AMD's `Tctl`, else Intel's package sensor. */
const PROCESSOR_TEMPS = ["Tctl", "coretemp Package id 0"];

export const processorTemp = <T extends { name: string }>(
	temps: readonly T[],
): T | undefined =>
	PROCESSOR_TEMPS.map((name) => temps.find((t) => t.name === name)).find(
		(t) => t !== undefined,
	);

export const HardwareGpu = z.object({
	busyPct: Num,
	mhz: Num,
	vramUsed: Num,
	vramTotal: Num,
	gttUsed: Num,
	gttTotal: Num,
});
export type HardwareGpu = z.infer<typeof HardwareGpu>;

export const HardwareDisk = z.object({
	name: z.string().max(80),
	readBps: Num,
	writeBps: Num,
	iops: Num,
	busyPct: Num,
});
export type HardwareDisk = z.infer<typeof HardwareDisk>;

export const HardwareNfs = z.object({
	mount: z.string().max(80),
	/** Other mount points that report the very same counters (one NFS superblock): the numbers are those of all of them. */
	also: z.array(z.string().max(200)).max(8).optional(),
	readBps: Num,
	writeBps: Num,
	latencyMs: Num,
});
export type HardwareNfs = z.infer<typeof HardwareNfs>;

export const HardwareLive = z.object({
	at: z.number().int().nonnegative(),
	threads: z.array(HardwareThread).max(256),
	temps: z.array(HardwareTemp).max(32),
	power: z.object({ packageW: Num, coreW: Num, gpuW: Num }),
	gpu: HardwareGpu.nullable(),
	memory: z.object({
		swapInPps: Num,
		swapOutPps: Num,
		majFaultPs: Num,
		dirtyBytes: Num,
		oomKills: Num,
	}),
	disks: z.array(HardwareDisk).max(32),
	nfs: z.array(HardwareNfs).max(64),
	network: z.object({
		tcpRetransPs: Num,
		tcpErrorsPs: Num,
		established: Num,
		conntrack: Num,
		conntrackMax: Num,
		openFiles: Num,
	}),
});
export type HardwareLive = z.infer<typeof HardwareLive>;

/** Whether one source of the Hardware tab answered, and when it did not, a sentence that says why (never an error text). */
export const HardwareSourceStatus = z.object({
	ok: z.boolean(),
	reason: z.string().max(300).nullable(),
});
export type HardwareSourceStatus = z.infer<typeof HardwareSourceStatus>;

export const HardwareFacts = z.object({
	/** `amd_pstate/status`: active, passive, guided. */
	pstateMode: z.string().max(40).nullable(),
	governor: z.string().max(40).nullable(),
	/** `cpufreq/boost`: "on" or "off" when the kernel says. */
	boost: z.string().max(40).nullable(),
	energyProfile: z.string().max(40).nullable(),
	cpuModel: z.string().max(120).nullable(),
	threadCount: z.number().int().nonnegative(),
	coreCount: z.number().int().nonnegative(),
	/** Per source (cpu, cpufreq, cpuidle, temperature, gpu, power, memory, disk, nfs, network). */
	sources: z.record(z.string().max(40), HardwareSourceStatus),
});
export type HardwareFacts = z.infer<typeof HardwareFacts>;

/** The optional electricity price: a cost line next to the energy total (CPU package only, not the machine at the wall). */
export const PriceSetting = z
	.strictObject({
		perKwh: z.number().min(0).max(100),
		// a label like "EUR", "€" or "ct": no control or format characters (they could reorder what is shown) and no white space
		currency: z
			.string()
			.min(1)
			.max(5)
			.regex(/^[^\p{C}\s]+$/u),
	})
	.nullable();
export type PriceSetting = z.infer<typeof PriceSetting>;
