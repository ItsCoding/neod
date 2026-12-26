import { z } from "zod";
import { BoxId } from "./ids.js";
import { MountName } from "./storage.js";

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
/** Characters of what the process history keeps of one: the program, at times with its sub-command or script. */
export const PROC_BRIEF_CHARS = 80;
/**
 * The only programs whose first argument is kept as a sub-command. For any other one a plain word may as well be a
 * password, so only a script's path is kept of it.
 */
export const PROC_SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set(
	(
		"docker podman nerdctl buildah skopeo helm oras crane git restic borg rclone kopia tailscale cloudflared caddy ngrok " +
		"apt apt-get dpkg npm pnpm node python python3 systemctl zfs zpool btrfs virsh"
	).split(" "),
);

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
	/**
	 * What the history keeps instead of the command line: the program, and its first argument when that is a script, or
	 * the sub-command of a program of `PROC_SUBCOMMAND_PROGRAMS`, after the same redaction; else the program alone.
	 */
	brief: z.string().max(PROC_BRIEF_CHARS),
	scope: ProcessScope,
	/** The command line did not come back in time: both are empty, and the process is asked about again. */
	commandPending: z.boolean().optional(),
});
export type ProcDetails = z.infer<typeof ProcDetails>;

export const ProcSampleResult = z.object({
	/** Epoch milliseconds, and the helper's monotonic clock, of the look. */
	sampledAt: Count,
	monotonicMs: Count,
	cpuCount: z.number().int().positive(),
	memTotalBytes: Count,
	totalProcesses: Count,
	/** Not every process was examined (too many, too little time): a missing one may not have ended. */
	truncated: z.boolean(),
	/**
	 * A disk counter read did not come back (or found no place among those out): that process is listed, without its
	 * counters. The list is whole all the same, so this says nothing about whether a missing process has ended.
	 */
	ioHeldUp: z.boolean().optional(),
	processes: z.array(ProcCounters).max(PROC_SAMPLE_MAX),
	details: z.array(ProcDetails).max(PROC_DESCRIBE_MAX),
});
export type ProcSampleResult = z.infer<typeof ProcSampleResult>;

// ---- `proc.files`: who has what open on the NAS shares ----

/** Most holders one look returns, files of one holder, and characters of a path or a mount's source. */
export const PROC_HOLDERS_MAX = 200;
export const PROC_HELD_FILES_MAX = 64;
export const PROC_PATH_CHARS = 300;
export const PROC_SHARES_MAX = 20;

export const ProcFilesArgs = z.strictObject({
	shares: z.array(MountName).min(1).max(PROC_SHARES_MAX),
});
export type ProcFilesArgs = z.infer<typeof ProcFilesArgs>;

const HeldPath = z.string().max(PROC_PATH_CHARS);
/**
 * The source field of a mount (`server:/export/folder`): it names the folder of the share that is mounted. Private like a
 * path. Null when it is too long to be given whole (a cut one could name another folder) and for a share not mounted.
 */
const MountSource = z.string().max(PROC_PATH_CHARS).nullable();

export const HeldFile = z.object({
	/** Null for the working folder. */
	fd: Count.nullable(),
	/** Where the share is mounted, as the holding process sees it (a container has its own). */
	mountPoint: HeldPath,
	/** The path below the mount point, starting with `/`; the end is kept when it is cut. Empty for a deleted one. */
	below: HeldPath,
	kind: z.enum(["file", "folder", "cwd"]),
	/** Null for the working folder. */
	access: z.enum(["read", "write", "readwrite"]).nullable(),
	append: z.boolean(),
	/** The position in the file; null for the working folder. */
	pos: Count.nullable(),
	deleted: z.boolean(),
	source: MountSource,
});
export type HeldFile = z.infer<typeof HeldFile>;

export const ShareHolder = z.object({
	pid: Pid,
	startTime: Count,
	/** `major:minor` of the share's file system. */
	device: z.string().max(20),
	/** Regular files first, then folders, then the working folder; within that by fd. */
	files: z.array(HeldFile).max(PROC_HELD_FILES_MAX),
	/** Files that are not in `files`. */
	more: Count,
});
export type ShareHolder = z.infer<typeof ShareHolder>;

export const ProcFilesResult = z.object({
	sampledAt: Count,
	/** One per asked share; `device` is null when it is not mounted. Shares with one device are one file system. */
	shares: z
		.array(
			z.object({
				name: MountName,
				device: z.string().max(20).nullable(),
				source: MountSource,
			}),
		)
		.max(PROC_SHARES_MAX),
	holders: z.array(ShareHolder).max(PROC_HOLDERS_MAX),
	fdsRead: Count,
	/** Not everything was looked at or fits the answer: a file that is missing is not necessarily closed. */
	truncated: z.boolean(),
});
export type ProcFilesResult = z.infer<typeof ProcFilesResult>;

// ---- `proc.sockets`: which process holds a socket ----

/** Most socket numbers one call may ask about. */
export const PROC_SOCKETS_MAX = 2048;

/** A socket's inode number, as `ss` prints it and as `/proc/<pid>/fd/<n>` names it (`socket:[n]`). */
const SocketInode = z.number().int().positive().max(0xffff_ffff);

export const ProcSocketsArgs = z.strictObject({
	inodes: z.array(SocketInode).min(1).max(PROC_SOCKETS_MAX),
});
export type ProcSocketsArgs = z.infer<typeof ProcSocketsArgs>;

export const ProcSocketsResult = z.object({
	/** One per asked socket that a process holds; of several holders the one that started last. */
	found: z
		.array(z.object({ inode: SocketInode, pid: Pid, startTime: Count }))
		.max(PROC_SOCKETS_MAX),
	/** Not every process was looked at: a socket that is not in `found` may still have one. */
	truncated: z.boolean(),
});
export type ProcSocketsResult = z.infer<typeof ProcSocketsResult>;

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

// ---- the process overview: what neod works out and sends to the browser ----

/** Files of one share a process row carries, and the names the one-line answer carries. */
export const PROC_USE_FILES_MAX = 5;
export const NAS_ANSWER_NAMES_MAX = 2;
export const NAS_ANSWER_OPEN_NAMES_MAX = 3;

/** How sure neod is that a holder causes a share's traffic; `open` is a holder that is only seen to hold something. */
export const HolderCertainty = z.enum(["likely", "possible", "open"]);
export type HolderCertainty = z.infer<typeof HolderCertainty>;

export const TrafficDirection = z.enum(["read", "write"]);
export type TrafficDirection = z.infer<typeof TrafficDirection>;

export const ShareJudgement = z.object({
	/** The share group's label. */
	share: z.string(),
	/** `requests`: no bytes, but listings or checks beyond neod's own. */
	traffic: z.enum(["none", "neod-check", "requests", "data"]),
	named: z.enum(["likely", "possible", "nobody"]),
	/**
	 * Set only when nobody is named and there was traffic other than neod's own check. `partial-list`: not everything
	 * was read, so nothing is said about the programs with a file open, whether there are any or not.
	 */
	reason: z.enum(["nobody-open", "idle", "no-fit", "partial-list"]).nullable(),
	/** Holders of this share, or the bytes of one of them, may be missing from what was read. */
	partial: z.boolean(),
	holders: z.array(
		z.object({
			/** The program: all processes with one app and one program name. */
			key: z.string(),
			certainty: HolderCertainty,
			/** The direction the certainty comes from; null for `open`. */
			direction: TrafficDirection.nullable(),
			/** Likely in `direction`, and possible in this other one. */
			alsoPossible: TrafficDirection.nullable(),
			/** A position in one of its files moved since the last look, and that is why it is named. */
			moved: z.boolean(),
		}),
	),
});
export type ShareJudgement = z.infer<typeof ShareJudgement>;

/** The one-line answer (above the process list) and the answer of the NAS part. The sentences are the web's. */
export const NasAnswer = z.object({
	state: z.enum(["first-look", "no-shares", "idle", "requests", "data"]),
	share: z.string().nullable(),
	direction: TrafficDirection.nullable(),
	rateBps: z.number().nonnegative(),
	requestsPerSec: z.number().nonnegative(),
	who: z
		.object({
			certainty: z.enum(["likely", "possible"]),
			names: z.array(z.string()).max(NAS_ANSWER_NAMES_MAX),
			more: Count,
		})
		.nullable(),
	why: z
		.enum([
			"moved",
			"fits",
			"possible",
			"nobody-open",
			"holders",
			"no-list",
			"partial-list",
		])
		.nullable(),
	/** The file that moved, for `why: "moved"`. */
	file: z.string().nullable(),
	/** Who has files open while only requests are seen. */
	openNames: z.array(z.string()).max(NAS_ANSWER_OPEN_NAMES_MAX),
	/** Other busy shares. */
	moreShares: Count,
});
export type NasAnswer = z.infer<typeof NasAnswer>;

export const ShareFile = z.object({
	/** The path in the share, or as the app sees it (`place: "app"`); null for a deleted one. */
	path: z.string().nullable(),
	place: z.enum(["share", "app"]),
	/** The path as the app sees it, when that differs from the path in the share. */
	inside: z.string().nullable(),
	kind: z.enum(["file", "folder", "cwd"]),
	movedBytes: Count.nullable(),
	deleted: z.boolean(),
});
export type ShareFile = z.infer<typeof ShareFile>;

/**
 * The row of the kernel's own connection to the NAS (`ss` lists it, no process holds it): `program` of the row, and its
 * name. It is no process: its `pid` and `startTime` are 0.
 */
export const NFS_CLIENT_PROGRAM = "nfs-client";
export const NFS_CLIENT_NAME = "NFS client (kernel)";

export const ProcessUse = z.object({
	/** 0 only for the NFS client's row. */
	pid: Count,
	startTime: Count,
	name: z.string(),
	/** The program it belongs to: the `key` of a share's judgement. All processes of one app with one name have one. */
	program: z.string(),
	command: z.string(),
	user: z.string(),
	app: z.object({
		kind: z.enum(["stack", "container", "vm", "service", "host", "kernel"]),
		name: z.string(),
		service: z.string().nullable(),
	}),
	kernel: z.boolean(),
	cpuPct: z.number().nonnegative(),
	rssBytes: Count,
	readBps: z.number().nonnegative(),
	writeBps: z.number().nonnegative(),
	net: z
		.object({
			rxBps: z.number().nonnegative(),
			txBps: z.number().nonnegative(),
			/** The process's own, its app's total, or TCP only. */
			basis: z.enum(["own", "app", "tcp"]),
		})
		.nullable(),
	/** Other processes that share the network the numbers would be for. */
	netSharedWith: Count,
	nas: z.array(
		z.object({
			share: z.string(),
			certainty: HolderCertainty,
			files: z.array(ShareFile).max(PROC_USE_FILES_MAX),
			/** Only folders and working folders are open: the chip says "folder", not "file". */
			folders: z.boolean(),
			/** What is open and not in `files`: the chip's number is both together. */
			more: Count,
		}),
	),
});
export type ProcessUse = z.infer<typeof ProcessUse>;

export const ShareLive = z.object({
	share: z.string(),
	members: z.array(MountName),
	mounted: z.boolean(),
	readBps: z.number().nonnegative(),
	writeBps: z.number().nonnegative(),
	requestsPerSec: z.number().nonnegative(),
	ops: z.object({ data: Count, list: Count, check: Count }),
	neodChecks: Count,
	judgement: ShareJudgement,
});
export type ShareLive = z.infer<typeof ShareLive>;

/** Most process rows one event holds. */
export const PROCESSES_OVERVIEW_MAX = 2000;

export const ProcessesOverviewInput = z.strictObject({
	/** `nas`: only the processes of programs that hold something on a share. */
	view: z.enum(["processes", "nas"]),
});
export type ProcessesOverviewInput = z.infer<typeof ProcessesOverviewInput>;

// ---- which computer: this server, or a second box ----

/** `processes.overview`, `timeline` and `top` take `box`; this server when it is left out. */
export const ProcessesOverviewQuery = ProcessesOverviewInput.extend({
	box: BoxId.default("local"),
});
export type ProcessesOverviewQuery = z.input<typeof ProcessesOverviewQuery>;

/** One message of `processes.overview`. The last one of a subscription that ran out is `lease-ended`. */
export const ProcessesOverviewEvent = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("sample"),
		at: Count,
		/** The time the rates and the share numbers cover; 0 before the second look. */
		windowMs: Count,
		/** The helper did not answer: the process list is the last good one, the share numbers are current. */
		stale: z.boolean(),
		answer: NasAnswer,
		processes: z.array(ProcessUse).max(PROCESSES_OVERVIEW_MAX),
		totalProcesses: Count,
		/** Not every process of the host is in the list. */
		truncated: z.boolean(),
		shares: z.array(ShareLive),
	}),
	z.object({
		kind: z.literal("unavailable"),
		message: z.string().max(300),
		answer: NasAnswer,
		shares: z.array(ShareLive),
	}),
	z.object({ kind: z.literal("lease-ended") }),
]);
export type ProcessesOverviewEvent = z.infer<typeof ProcessesOverviewEvent>;

// ---- the history: the biggest users of each minute ----

export const PROCESS_HISTORY_KEEP_MS = 7 * 24 * 3_600_000;
/** Rows of users kept in all; over it the oldest go first. */
export const PROCESS_HISTORY_ROWS_MAX = 200_000;
/** Per minute: the biggest programs by disk and network bytes, and more that only had files open on a moved share. */
export const PROCESS_HISTORY_BIGGEST = 10;
export const PROCESS_HISTORY_HOLDERS = 5;
/** Shares one row carries. */
export const PROCESS_HISTORY_SHARES_MAX = 5;

export const HistoryFile = z.object({
	/** The path in the share, or as the app sees it (`place: "app"`). */
	path: z.string(),
	place: z.enum(["share", "app"]),
});
export type HistoryFile = z.infer<typeof HistoryFile>;

export const HistoryNas = z.object({
	share: z.string(),
	certainty: HolderCertainty,
	files: z.array(HistoryFile).max(PROC_USE_FILES_MAX),
	/** Files that are not in `files`. */
	more: Count,
});
export type HistoryNas = z.infer<typeof HistoryNas>;

/** Bar widths in minutes; 2, 30 and 180 are the phone's, so that a bar can be tapped. */
export const HISTORY_STEPS = [1, 2, 5, 20, 30, 180] as const;
export const HISTORY_BARS_MAX = 600;
/** Share groups one bar or one answer carries; past it the smallest are left out. */
export const HISTORY_SHARES_MAX = 40;
export const HISTORY_USERS_MAX = 50;
export const HISTORY_OPEN_PROGRAMS_MAX = 3;

const Time = z.number().int().nonnegative().max(8_640_000_000_000_000);

const historyRange = {
	/** ms since the epoch; the range is at most the 7 days that are kept. */
	from: Time,
	to: Time,
};
const inRange = ({ from, to }: { from: number; to: number }) =>
	to > from && to - from <= PROCESS_HISTORY_KEEP_MS;
const RANGE_REFUSED =
	"The range must end after it starts and span at most 7 days";

export const ProcessHistoryRange = z
	.strictObject(historyRange)
	.refine(inRange, RANGE_REFUSED);
export type ProcessHistoryRange = z.infer<typeof ProcessHistoryRange>;

export const ProcessTimelineInput = z
	.strictObject({ ...historyRange, step: z.literal(HISTORY_STEPS) })
	.refine(inRange, RANGE_REFUSED)
	// by whole minutes, as the bars are cut
	.refine(
		({ from, to, step }) =>
			Math.ceil((Math.ceil(to / 60_000) - Math.floor(from / 60_000)) / step) <=
			HISTORY_BARS_MAX,
		"Too many bars: take a shorter range or a wider step",
	);
export type ProcessTimelineInput = z.infer<typeof ProcessTimelineInput>;

export const ProcessHistoryQuery = ProcessHistoryRange.safeExtend({
	box: BoxId.default("local"),
});
export type ProcessHistoryQuery = z.input<typeof ProcessHistoryQuery>;

export const ProcessTimelineQuery = ProcessTimelineInput.safeExtend({
	box: BoxId.default("local"),
});
export type ProcessTimelineQuery = z.input<typeof ProcessTimelineQuery>;

/**
 * Three kinds that add up to all. `named`: somebody was likely or possible, or it is neod's own check. `unnamed`: neod
 * looked at everything and no program with a file open fits. `unknown`: nobody is named and neod could not look at every
 * process or open file then.
 */
export const HistoryBarShare = z.object({
	share: z.string(),
	namedBytes: Count,
	unnamedBytes: Count,
	unknownBytes: Count,
	namedRequests: Count,
	unnamedRequests: Count,
	unknownRequests: Count,
});
export type HistoryBarShare = z.infer<typeof HistoryBarShare>;

export const HistoryBar = z.object({
	from: Time,
	to: Time,
	recordedMinutes: Count,
	/** How much of those minutes was really seen: rates are over these, never over whole minutes. */
	recordedSeconds: Count,
	/** Of it: what the share numbers cover, and the programs' numbers. 0 beside recorded seconds: could not be read. */
	shareSeconds: Count,
	processSeconds: Count,
	/** Minutes in which not every process or open file could be looked at. */
	partialMinutes: Count,
	diskBytes: Count,
	shares: z.array(HistoryBarShare).max(HISTORY_SHARES_MAX),
});
export type HistoryBar = z.infer<typeof HistoryBar>;

export const ProcessTimeline = z.object({
	/** The first minute there is; null before anything was recorded. */
	start: Time.nullable(),
	bars: z.array(HistoryBar).max(HISTORY_BARS_MAX),
});
export type ProcessTimeline = z.infer<typeof ProcessTimeline>;

/** As `ProcessUse.app`; `unknown`: a program that ran too short to be described. */
export const HistoryApp = z.object({
	kind: z.enum([
		"stack",
		"container",
		"vm",
		"service",
		"host",
		"kernel",
		"unknown",
	]),
	name: z.string(),
	service: z.string().nullable(),
});
export type HistoryApp = z.infer<typeof HistoryApp>;

export const HistoryShare = z.object({
	share: z.string(),
	readBytes: Count,
	writeBytes: Count,
	/** All requests, neod's checks among them. */
	requests: Count,
	neodChecks: Count,
	/** Bytes of the minutes in which nobody was named although everything was looked at. */
	unnamedBytes: Count,
	/** Bytes, and requests beyond neod's checks, of the minutes in which nobody is named for want of a full look. */
	unknownBytes: Count,
	unknownRequests: Count,
	likely: z
		.object({
			program: z.string(),
			app: HistoryApp,
			/** Minutes in which it had files open on the share. */
			minutesOpen: Count,
		})
		.nullable(),
	openPrograms: z.array(z.string()).max(HISTORY_OPEN_PROGRAMS_MAX),
});
export type HistoryShare = z.infer<typeof HistoryShare>;

/** What a program held on a share over a span. */
export const HistoryUserNas = HistoryNas.extend({
	/** Minutes in which it had `certainty`, the strongest it had there in the span. */
	minutes: Count,
});
export type HistoryUserNas = z.infer<typeof HistoryUserNas>;

export const HistoryUser = z.object({
	app: HistoryApp,
	program: z.string(),
	/** The most of them in one minute. */
	processes: Count,
	command: z.string().nullable(),
	readBytes: Count,
	writeBytes: Count,
	netBytes: Count,
	/** Minutes in which it was among the biggest users. */
	minutes: Count,
	nas: z.array(HistoryUserNas).max(PROCESS_HISTORY_SHARES_MAX),
});
export type HistoryUser = z.infer<typeof HistoryUser>;

export const ProcessHistoryTop = z.object({
	recordedMinutes: Count,
	/** How much of those minutes was really seen: rates are over these, never over whole minutes. */
	recordedSeconds: Count,
	/** As in `HistoryBar`. With `processSeconds` 0 an empty `users` does not mean that nothing ran. */
	shareSeconds: Count,
	processSeconds: Count,
	partialMinutes: Count,
	shares: z.array(HistoryShare).max(HISTORY_SHARES_MAX),
	users: z.array(HistoryUser).max(HISTORY_USERS_MAX),
});
export type ProcessHistoryTop = z.infer<typeof ProcessHistoryTop>;
