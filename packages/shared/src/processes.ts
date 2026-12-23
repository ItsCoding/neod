import { z } from "zod";

/**
 * The Processes tab of the Activity app: the answer of the helper operation `proc.top` (a list of the busiest processes,
 * read from /proc as root, command lines redacted before they leave the helper) and what the server adds to it.
 * Read-only: there is no operation that signals, renices or otherwise touches a process.
 */

export const ProcSort = z.enum(["cpu", "mem"]);
export type ProcSort = z.infer<typeof ProcSort>;

/** Most rows one answer holds (also the most a caller may ask for). */
export const PROC_TOP_MAX = 100;
/** Characters of a command line in the answer, after redaction. */
export const PROC_COMMAND_CHARS = 200;

export const ProcTopArgs = z.strictObject({
	sort: ProcSort,
	limit: z.number().int().min(1).max(PROC_TOP_MAX),
});
export type ProcTopArgs = z.infer<typeof ProcTopArgs>;

/**
 * Where a process lives: a Docker container (the helper knows the 12-character id from the cgroup path, the server
 * replaces it with the container's name), a libvirt domain (a VM), a systemd unit, a user's session slice, or the host
 * itself (kernel threads and anything else).
 */
export const ProcessScope = z.object({
	kind: z.enum(["container", "vm", "unit", "user", "host"]),
	name: z.string().max(100),
});
export type ProcessScope = z.infer<typeof ProcessScope>;

export const ProcessRow = z.object({
	pid: z.number().int().positive(),
	/** The account's name, or its number when /etc/passwd does not know it. */
	user: z.string().max(32),
	/** The program name the kernel keeps (`comm`, at most 15 characters, cleaned). */
	name: z.string().max(64),
	/** The command line: arguments that look like secrets replaced, control characters removed, cut to 200 characters. */
	command: z.string().max(PROC_COMMAND_CHARS),
	/** Share of one core used during the sample window; 100 is one full core and several threads can exceed it. */
	cpuPct: z.number().min(0).max(100_000),
	rssBytes: z.number().int().nonnegative(),
	scope: ProcessScope,
});
export type ProcessRow = z.infer<typeof ProcessRow>;

export const ProcTopResult = z.object({
	sort: ProcSort,
	/** Epoch milliseconds at the end of the sample window. */
	sampledAt: z.number().int().nonnegative(),
	/** How long the CPU share was measured over. */
	windowMs: z.number().int().nonnegative(),
	cpuCount: z.number().int().positive(),
	memTotalBytes: z.number().int().nonnegative(),
	/** Processes the helper saw (not only the ones returned). */
	totalProcesses: z.number().int().nonnegative(),
	/** More processes exist than the helper examines; the list may miss some. */
	truncated: z.boolean(),
	processes: z.array(ProcessRow).max(PROC_TOP_MAX),
});
export type ProcTopResult = z.infer<typeof ProcTopResult>;

// ---- `proc.sample`: the counters of every process, for the process overview ----

/** Most processes one look returns, and most processes whose details one call may ask for. */
export const PROC_SAMPLE_MAX = 16_384;
export const PROC_DESCRIBE_MAX = 256;

const Count = z.number().int().nonnegative();
const Pid = z.number().int().positive();

export const ProcSampleArgs = z.strictObject({
	describe: z.array(Pid).max(PROC_DESCRIBE_MAX),
});
export type ProcSampleArgs = z.infer<typeof ProcSampleArgs>;

/** The two lines of `/proc/<pid>/io` that count bytes on a disk or a share. Since the process began. */
export const ProcIo = z.object({ readBytes: Count, writeBytes: Count });
export type ProcIo = z.infer<typeof ProcIo>;

export const ProcCounters = z.object({
	pid: Pid,
	/** With the pid the identity of a process: a number is used again, the start time (in ticks) is not. */
	startTime: Count,
	ppid: Count,
	name: z.string().max(64),
	/** CPU time since the process began (utime + stime, in ticks). */
	ticks: Count,
	rssBytes: Count,
	/** A kernel thread (PF_KTHREAD). */
	kernel: z.boolean(),
	/** Minor page faults of the process and of the children it reaped. */
	faults: Count,
	/** Those of the reaped children alone: it rises only when the kernel added an ended child to this process. */
	childFaults: Count,
	/** Read, and no longer listed when the look was over. */
	ended: z.boolean(),
	/** Null when the file could not be read. */
	io: ProcIo.nullable(),
});
export type ProcCounters = z.infer<typeof ProcCounters>;

export const ProcDetails = z.object({
	pid: Pid,
	startTime: Count,
	user: z.string().max(32),
	/** Redacted, like the command of `proc.top`. */
	command: z.string().max(PROC_COMMAND_CHARS),
	scope: ProcessScope,
});
export type ProcDetails = z.infer<typeof ProcDetails>;

export const ProcSampleResult = z.object({
	/** Epoch milliseconds, and the helper's monotonic clock, of the look. */
	sampledAt: Count,
	monotonicMs: Count,
	cpuCount: z.number().int().positive(),
	memTotalBytes: Count,
	totalProcesses: Count,
	/** Some processes were not examined (too many, or too little time): one that is missing has not necessarily ended. */
	truncated: z.boolean(),
	processes: z.array(ProcCounters).max(PROC_SAMPLE_MAX),
	details: z.array(ProcDetails).max(PROC_DESCRIBE_MAX),
});
export type ProcSampleResult = z.infer<typeof ProcSampleResult>;

// ---- what the server sends to the Processes tab ----

export const ProcessesInput = z.strictObject({
	sort: ProcSort,
	limit: z.number().int().min(1).max(PROC_TOP_MAX).default(PROC_TOP_MAX),
});
export type ProcessesInput = z.input<typeof ProcessesInput>;

/** One message of `processes.live`. The first is always a `top` or an `unavailable`. */
export const ProcessesEvent = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("top"),
		/** The last good answer is kept when the helper fails once; it is marked old. */
		stale: z.boolean(),
		top: ProcTopResult,
	}),
	z.object({
		kind: z.literal("unavailable"),
		/** Why, in a sentence that says what to do (the helper is not running, and so on). */
		message: z.string().max(300),
	}),
	/** The lease ran out: the tab subscribes again while it is open and visible. */
	z.object({ kind: z.literal("lease-ended") }),
]);
export type ProcessesEvent = z.infer<typeof ProcessesEvent>;

/** How long one `processes.live` subscription lives before the tab must renew it, and how often it gets a new sample. */
export const PROCESSES_LEASE_MS = 5 * 60_000;
export const PROCESSES_INTERVAL_MS = 3000;
