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
