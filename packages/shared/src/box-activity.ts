import { z } from "zod";
import { ContainerState } from "./docker.js";
import { PowerReadResult } from "./hardware.js";
import { MachineState } from "./machines.js";
import {
	PROC_DESCRIBE_MAX,
	PROC_SAMPLE_MAX,
	ProcCounters,
	ProcDetails,
	ProcessScope,
	ProcSampleArgs,
	ProcSampleResult,
	ProcSocketsArgs,
	ProcSocketsResult,
} from "./processes.js";

// The live values of a second box (the Activity app): one request on the open control session, `activity.read`, that the panel
// sends at the pace of its own rounds. The box reads with the very drivers the panel uses on itself and answers with their raw
// numbers; the panel does the rates, the rows and the history.
//
// Everything here comes from another computer: the panel checks an answer against these schemas and takes nothing that does not
// fit. Every string has a longest length and no control characters, every list a longest size, every number is finite. Nothing
// in an answer is ever used as a path or in a command. The box cleans and cuts what it sends so that a healthy box always fits
// (apps/server/src/agent/activity-ops.ts).

/** The most of each list one reading holds. */
export const BOX_ACTIVITY_LIMITS = {
	scopes: 800,
	containers: 300,
	machines: 200,
	threads: 256,
	temps: 32,
	disks: 32,
	nfs: 64,
	/** Other mount points that share the counters of one NFS mount. */
	also: 8,
	mounts: 64,
	sensors: 128,
	failedUnits: 100,
	interfaces: 64,
	sources: 32,
} as const;

/** The longest a string of each sort may be. */
export const BOX_ACTIVITY_TEXT = {
	name: 200,
	path: 300,
	mount: 200,
	id: 80,
	short: 40,
	label: 80,
	reason: 300,
	model: 120,
} as const;

const PRINTABLE = /^\P{Cc}*$/u;
const Text = (max: number) => z.string().max(max).regex(PRINTABLE);
const Name = (max: number) => Text(max).min(1);
const Num = z.number().min(0).max(1e19);
const Signed = z.number().min(-1e19).max(1e19);
const Int = z.number().int().min(0);

/** `HostSample` with a longest length for its list and names. */
export const BoxHostSample = z.object({
	timestamp: Int,
	cpuPercent: z.number().min(0).max(100),
	load1: Num,
	load5: Num,
	load15: Num,
	memory: z.object({ total: Int, used: Int, cache: Int }),
	disk: z.object({ total: Int, used: Int, readBps: Num, writeBps: Num }),
	network: z
		.array(
			z.object({ iface: Text(BOX_ACTIVITY_TEXT.id), rxBps: Num, txBps: Num }),
		)
		.max(BOX_ACTIVITY_LIMITS.interfaces),
	temperatureC: Signed.optional(),
});
export type BoxHostSample = z.infer<typeof BoxHostSample>;

/** The counters of one cgroup scope (`ScopeCounters` of the host drivers). */
export const BoxScope = z.object({
	path: Name(BOX_ACTIVITY_TEXT.path),
	cpuUsec: Num,
	memoryBytes: Num,
	memoryLimitBytes: Num.nullable(),
	ioReadBytes: Num,
	ioWriteBytes: Num,
	pids: Int.nullable(),
});
export type BoxScope = z.infer<typeof BoxScope>;

export const BoxScopes = z.object({
	available: z.boolean(),
	reason: Text(BOX_ACTIVITY_TEXT.reason).nullable(),
	at: Int,
	cpuCount: Int.max(4096),
	memTotalBytes: Num,
	scopes: z.array(BoxScope).max(BOX_ACTIVITY_LIMITS.scopes),
});
export type BoxScopes = z.infer<typeof BoxScopes>;

export const BoxRawThread = z.object({
	id: Int.max(4095),
	core: Int.max(4095),
	busy: Num,
	total: Num,
	mhz: Num.nullable(),
	deepIdleUs: Num.nullable(),
});

export const BoxRawTemp = z.object({
	chip: Text(BOX_ACTIVITY_TEXT.label),
	label: Text(BOX_ACTIVITY_TEXT.label),
	celsius: Signed,
	highCelsius: Signed.nullable(),
});

export const BoxRawGpu = z.object({
	busyPct: Num.nullable(),
	mhz: Num.nullable(),
	tempC: Signed.nullable(),
	powerW: Num.nullable(),
	vramUsed: Num.nullable(),
	vramTotal: Num.nullable(),
	gttUsed: Num.nullable(),
	gttTotal: Num.nullable(),
});

export const BoxRawDisk = z.object({
	name: Name(BOX_ACTIVITY_TEXT.id),
	readBytes: Num,
	writeBytes: Num,
	ios: Num,
	busyMs: Num,
});

export const BoxRawNfs = z.object({
	name: Name(BOX_ACTIVITY_TEXT.id),
	readBytes: Num,
	writeBytes: Num,
	requests: Num,
	rttMs: Num,
	also: z
		.array(Text(BOX_ACTIVITY_TEXT.mount))
		.max(BOX_ACTIVITY_LIMITS.also)
		.optional(),
});

export const BoxSourceStatus = z.object({
	ok: z.boolean(),
	reason: Text(BOX_ACTIVITY_TEXT.reason).nullable(),
});

/** `RawHardware` of the host drivers. */
export const BoxRawHardware = z.object({
	at: Int,
	threads: z.array(BoxRawThread).max(BOX_ACTIVITY_LIMITS.threads),
	temps: z.array(BoxRawTemp).max(BOX_ACTIVITY_LIMITS.temps),
	gpu: BoxRawGpu.nullable(),
	memory: z.object({
		swapInPages: Num.nullable(),
		swapOutPages: Num.nullable(),
		majFaults: Num.nullable(),
		oomKills: Num.nullable(),
		dirtyBytes: Num.nullable(),
	}),
	disks: z.array(BoxRawDisk).max(BOX_ACTIVITY_LIMITS.disks),
	nfs: z.array(BoxRawNfs).max(BOX_ACTIVITY_LIMITS.nfs),
	network: z.object({
		tcpRetrans: Num.nullable(),
		tcpInErrs: Num.nullable(),
		established: Num.nullable(),
		conntrack: Num.nullable(),
		conntrackMax: Num.nullable(),
		openFiles: Num.nullable(),
	}),
	sources: z
		.record(Text(BOX_ACTIVITY_TEXT.short), BoxSourceStatus)
		.refine((r) => Object.keys(r).length <= BOX_ACTIVITY_LIMITS.sources),
});
export type BoxRawHardware = z.infer<typeof BoxRawHardware>;

export const BoxHardwareFacts = z.object({
	pstateMode: Text(BOX_ACTIVITY_TEXT.short).nullable(),
	governor: Text(BOX_ACTIVITY_TEXT.short).nullable(),
	boost: Text(BOX_ACTIVITY_TEXT.short).nullable(),
	energyProfile: Text(BOX_ACTIVITY_TEXT.short).nullable(),
	cpuModel: Text(BOX_ACTIVITY_TEXT.model).nullable(),
	threadCount: Int.max(4096),
	coreCount: Int.max(4096),
});
export type BoxHardwareFacts = z.infer<typeof BoxHardwareFacts>;

/** `RawSystemFacts` of the host drivers (the System tab), read every 30 seconds. */
export const BoxSystemFacts = z.object({
	at: Int,
	cpuCount: Int.max(4096),
	load: z.object({ one: Num, five: Num, fifteen: Num }),
	memory: z.object({ totalBytes: Num, usedBytes: Num }),
	swap: z.object({ totalBytes: Num, usedBytes: Num }),
	pressure: z.object({
		cpu: Num.nullable(),
		memory: Num.nullable(),
		io: Num.nullable(),
	}),
	uptimeSeconds: Num,
	mounts: z
		.array(
			z.object({
				mount: Name(BOX_ACTIVITY_TEXT.mount),
				fstype: Text(BOX_ACTIVITY_TEXT.short),
				totalBytes: Num,
				usedBytes: Num,
			}),
		)
		.max(BOX_ACTIVITY_LIMITS.mounts),
	sensors: z
		.array(
			z.object({
				chip: Text(BOX_ACTIVITY_TEXT.label),
				label: Text(BOX_ACTIVITY_TEXT.label),
				kind: z.enum(["temp", "fan"]),
				value: Signed,
				high: Signed.nullable(),
			}),
		)
		.max(BOX_ACTIVITY_LIMITS.sensors),
	failedUnits: z.object({
		known: z.boolean(),
		units: z
			.array(
				z.object({
					unit: Text(BOX_ACTIVITY_TEXT.name),
					description: Text(BOX_ACTIVITY_TEXT.name),
				}),
			)
			.max(BOX_ACTIVITY_LIMITS.failedUnits),
	}),
});
export type BoxSystemFacts = z.infer<typeof BoxSystemFacts>;

/** What of a container the panel needs for its rows and for the names of processes: no labels, mounts or anything else. */
export const BoxContainer = z.object({
	id: Name(BOX_ACTIVITY_TEXT.id),
	name: Name(BOX_ACTIVITY_TEXT.name),
	stack: Name(BOX_ACTIVITY_TEXT.name).nullable(),
	project: Name(BOX_ACTIVITY_TEXT.name).nullable(),
	service: Name(BOX_ACTIVITY_TEXT.name).nullable(),
	state: ContainerState,
	networkMode: Text(BOX_ACTIVITY_TEXT.name).nullable(),
});
export type BoxContainer = z.infer<typeof BoxContainer>;

export const BoxContainerStats = z.object({
	id: Name(BOX_ACTIVITY_TEXT.id),
	cpuPercent: Num,
	memoryBytes: Num,
	memoryLimitBytes: Num,
	netRxBytes: Num.optional(),
	netTxBytes: Num.optional(),
	blockReadBytes: Num.optional(),
	blockWriteBytes: Num.optional(),
	at: Num,
});
export type BoxContainerStats = z.infer<typeof BoxContainerStats>;

export const BoxMachine = z.object({
	id: Name(BOX_ACTIVITY_TEXT.id),
	name: Name(BOX_ACTIVITY_TEXT.name),
	state: MachineState,
	memoryMiB: Num,
});
export type BoxMachine = z.infer<typeof BoxMachine>;

/** `DomainStats` of the host drivers. */
export const BoxDomainStats = z.object({
	name: Name(BOX_ACTIVITY_TEXT.name),
	uuid: Name(BOX_ACTIVITY_TEXT.id),
	state: Int,
	at: Num,
	cpuTimeNs: Num,
	vcpus: Num,
	balloonCurrentKiB: Num.nullable(),
	balloonAvailableKiB: Num.nullable(),
	balloonUnusedKiB: Num.nullable(),
	blockRdBytes: Num,
	blockWrBytes: Num,
	netRxBytes: Num,
	netTxBytes: Num,
});
export type BoxDomainStats = z.infer<typeof BoxDomainStats>;

/**
 * Why the box's power could not be read: its helper is older than this operation, there is no helper, the helper cannot read
 * the counters, or the call failed. Null with `power` null: not asked.
 */
export const BoxPowerIssue = z.enum([
	"old",
	"no-helper",
	"unreadable",
	"failed",
]);
export type BoxPowerIssue = z.infer<typeof BoxPowerIssue>;

export const BoxActivityArgs = z.strictObject({
	/** Also the System tab's facts and the hardware facts (a `systemctl` call is in them): asked every 30 seconds. */
	facts: z.boolean(),
});
export type BoxActivityArgs = z.infer<typeof BoxActivityArgs>;

/** One reading of a box. A part that could not be read is null; the others are there all the same. */
export const BoxActivityReading = z.object({
	/** The box's wall clock when it began to read, and its monotonic clock at the same moment. */
	at: Int,
	monotonicMs: Num,
	uptimeSeconds: Num,
	/** Processor threads. */
	threads: Int.min(1).max(4096),
	host: BoxHostSample.nullable(),
	scopes: BoxScopes.nullable(),
	hardware: BoxRawHardware.nullable(),
	power: PowerReadResult.nullable(),
	powerIssue: BoxPowerIssue.nullable(),
	/** `dockerOff`: the box has no Docker (switched off, or not installed), which is not the same as a Docker that hangs. */
	dockerOff: z.boolean(),
	containers: z
		.array(BoxContainer)
		.max(BOX_ACTIVITY_LIMITS.containers)
		.nullable(),
	stats: z
		.array(BoxContainerStats)
		.max(BOX_ACTIVITY_LIMITS.containers)
		.nullable(),
	/** `vmOff`: the box runs no libvirt. */
	vmOff: z.boolean(),
	machines: z.array(BoxMachine).max(BOX_ACTIVITY_LIMITS.machines).nullable(),
	domains: z.array(BoxDomainStats).max(BOX_ACTIVITY_LIMITS.machines).nullable(),
	/** Absent when not asked for; null when it could not be read. */
	facts: BoxSystemFacts.nullable().optional(),
	hardwareFacts: BoxHardwareFacts.nullable().optional(),
});
export type BoxActivityReading = z.infer<typeof BoxActivityReading>;

// ---- the box's processes (Activity > Processes) ----
//
// The box's own helper reads them and takes secrets out of command lines before anything leaves the box, exactly as this
// server's helper does for this server.

/** The sockets of one listing: more than this and the listing is cut and says so. */
export const BOX_TCP_SOCKETS_MAX = 4096;

/** `ProcSampleResult` from another computer: no control characters in any of its texts. */
export const BoxProcSample = ProcSampleResult.extend({
	processes: z
		.array(ProcCounters.extend({ name: Text(64) }))
		.max(PROC_SAMPLE_MAX),
	details: z
		.array(
			ProcDetails.extend({
				user: Text(32),
				command: Text(200),
				brief: Text(80),
				scope: ProcessScope.extend({ name: Text(100) }),
			}),
		)
		.max(PROC_DESCRIBE_MAX),
});

/**
 * The most processes of one look that the panel follows: more than a busy server runs. What the sampler, the recorder and
 * the process list do with a look, and what they keep, grows with this number.
 */
export const BOX_PROCS_MAX = 4000;

/**
 * One row per pid, at most `BOX_PROCS_MAX` of them: of too many, the ones that used the most CPU time stay (a choice that
 * does not change from one look to the next), the rest are counted and the list says that it is cut. Nothing is said of a
 * process that is not listed.
 */
export function cutBoxProcs(sample: ProcSampleResult): ProcSampleResult {
	const byPid = new Map<number, ProcCounters>();
	for (const p of sample.processes) if (!byPid.has(p.pid)) byPid.set(p.pid, p);
	let processes = [...byPid.values()];
	const listed = processes.length;
	const over = processes.length > BOX_PROCS_MAX;
	if (over) {
		const keep = new Set(
			[...processes]
				.sort((a, b) => b.ticks - a.ticks || a.pid - b.pid)
				.slice(0, BOX_PROCS_MAX),
		);
		processes = processes.filter((p) => keep.has(p));
		for (const [pid, p] of byPid) if (!keep.has(p)) byPid.delete(pid);
	}
	const described = new Set<number>();
	const details = sample.details.filter((d) => {
		if (byPid.get(d.pid)?.startTime !== d.startTime || described.has(d.pid))
			return false;
		described.add(d.pid);
		return true;
	});
	return {
		...sample,
		processes,
		details,
		totalProcesses: Math.max(sample.totalProcesses, listed),
		truncated: sample.truncated || over,
	};
}

export const BoxTcpSockets = z.object({
	sockets: z
		.array(
			z.object({
				inode: Int.max(0xffff_ffff),
				sent: Int,
				received: Int,
				nas: z.boolean(),
			}),
		)
		.max(BOX_TCP_SOCKETS_MAX),
	truncated: z.boolean(),
});
export type BoxTcpSockets = z.infer<typeof BoxTcpSockets>;

/** How long the panel waits for one reading. */
export const BOX_ACTIVITY_TIMEOUT_MS = 8000;

/** The agent operations of the Activity app (spread into `AGENT_OPS`). None is core: an older box is not asked. */
export const ACTIVITY_OPS = {
	"activity.read": {
		args: BoxActivityArgs,
		result: BoxActivityReading,
		timeoutMs: BOX_ACTIVITY_TIMEOUT_MS,
	},
	"activity.procs": {
		args: ProcSampleArgs,
		result: BoxProcSample,
		timeoutMs: 12_000,
	},
	"activity.sockets": {
		args: ProcSocketsArgs,
		result: ProcSocketsResult,
		timeoutMs: BOX_ACTIVITY_TIMEOUT_MS,
	},
	"activity.tcp": {
		args: z.strictObject({}),
		result: BoxTcpSockets,
		timeoutMs: BOX_ACTIVITY_TIMEOUT_MS,
	},
} as const;
