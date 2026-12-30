import { z } from "zod";
import { BoxColor } from "./colors.js";
import { BoxId } from "./ids.js";

// Who reads and writes how much (Activity > Disk use), and the raw counters it is counted from. Both boxes are read by the same
// function without root (`readDiskCounters`, packages/host): this box through the host driver, a box through the agent's
// `disk.counters`. Days are local days of this server; neod keeps sums, never the raw counters of the past.

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

// ---- the raw counters ----

export const DISK_COUNTER_DISKS_MAX = 64;
/** As many cgroups as one round reads (`MAX_SCOPES` of the host package). */
export const DISK_COUNTER_GROUPS_MAX = 400;
/** Devices with a line in one cgroup's `io.stat`. With more, the reader keeps the first ones and says `truncated`. */
export const DISK_COUNTER_IO_MAX = 12;
export const DISK_COUNTER_PATH_MAX = 280;

/** The kernel's name of a block device (`sda`, `nvme0n1`, `dm-0`), never a path. */
const DeviceName = z
	.string()
	.max(32)
	.regex(/^[a-z][a-z0-9-]*$/);

/** One physical drive: a whole disk of `/sys/block`. */
export const DiskCounterDisk = z.strictObject({
	name: DeviceName,
	/** `/sys/block/<name>/diskseq`: a drive that is pulled and plugged in again has another one, and counts from 0. */
	seq: Count,
	sizeBytes: Count,
	/** Since the start of the box, from `/proc/diskstats`. */
	readBytes: Count,
	writeBytes: Count,
});
export type DiskCounterDisk = z.infer<typeof DiskCounterDisk>;

/**
 * One line of a cgroup's `io.stat`. `disk`: a physical drive, `dev` is one of `disks`. `crypt`: a dm-crypt device, whose writes
 * reach the drive without the cgroup. Lines of every other device (LVM, loop) are left out, so nothing is counted twice.
 */
export const DiskCounterIo = z.strictObject({
	dev: DeviceName,
	layer: z.enum(["disk", "crypt"]),
	readBytes: Count,
	writeBytes: Count,
});
export type DiskCounterIo = z.infer<typeof DiskCounterIo>;

export const DiskCounterGroup = z.strictObject({
	/** Relative to the cgroup root (`system.slice/neo.service`). Printable ASCII; a cgroup with another name is left out. */
	path: z
		.string()
		.max(DISK_COUNTER_PATH_MAX)
		.regex(/^[\x20-\x7e]+$/),
	/** The inode of the folder: a restarted service has the same path and another inode, and counts from 0. */
	id: Count,
	/** Null: the cgroup has no `io.stat` (nothing turned the io controller on). Empty: it has one and no I/O yet. */
	io: z.array(DiskCounterIo).max(DISK_COUNTER_IO_MAX).nullable(),
});
export type DiskCounterGroup = z.infer<typeof DiskCounterGroup>;

/** One look at a box: what `readDiskCounters` answers and `disk.counters` carries. The worst answer fits one agent line. */
export const DiskCounters = z.strictObject({
	/** `/proc/sys/kernel/random/boot_id`. */
	bootId: z.string().regex(/^[0-9A-Za-z-]{1,64}$/),
	/** From `/proc/uptime`: the length of an interval is its difference, never that of two wall times. */
	uptimeMs: Count,
	disks: z.array(DiskCounterDisk).max(DISK_COUNTER_DISKS_MAX),
	/** The direct children of the root, of `system.slice`, of `machine.slice` and of `docker`. */
	groups: z.array(DiskCounterGroup).max(DISK_COUNTER_GROUPS_MAX),
	truncated: z.boolean(),
});
export type DiskCounters = z.infer<typeof DiskCounters>;

// ---- what is kept ----

export const DISK_APP_DAYS_KEPT = 30;
export const DISK_DRIVE_DAYS_KEPT = 366;
/** At most this many app rows per box and day; more containers without a stack go to "Ended containers and builds". */
export const DISK_APP_DAY_MAX = 200;
/** A day of which at least this share was covered is a full day. */
export const DISK_FULL_DAY_SHARE = 0.9;

/** A local day, `YYYY-MM-DD`. */
export const DiskDayKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export type DiskDayKey = z.infer<typeof DiskDayKey>;

/**
 * What an app is (column `app_kind`). `machine`, `stack`, `container` (without a stack), `panel` (neod; its units are the parts)
 * and `program` (of the host, and "Signed-in users") are apps. The last three are rest rows: `ended` containers and builds, the
 * other programs of a `host` whose services have no counters, and `system`, what no single app caused.
 */
export const DiskAppKind = z.enum([
	"machine",
	"stack",
	"container",
	"panel",
	"program",
	"ended",
	"host",
	"system",
]);
export type DiskAppKind = z.infer<typeof DiskAppKind>;

/** The second line of a row. */
export const DISK_APP_KIND_LABEL: Record<DiskAppKind, string> = {
	machine: "Machine",
	stack: "Stack",
	container: "Container",
	panel: "This panel",
	program: "Program of the host",
	ended: "Counted together",
	host: "Program of the host",
	system: "File system and kernel",
};

/** The names of the rows that have no name of their own (their `app` column is empty). */
export const DISK_REST_NAMES = {
	ended: "Ended containers and builds",
	host: "Other programs of the host",
	system: "Not from one app",
} as const satisfies Partial<Record<DiskAppKind, string>>;

// ---- the page ----

export const DiskUseRange = z.enum(["today", "7", "30"]);
export type DiskUseRange = z.infer<typeof DiskUseRange>;

export const DISK_USE_RANGE_DAYS: Record<DiskUseRange, number> = {
	today: 1,
	"7": 7,
	"30": 30,
};

export const DiskUseInput = z.strictObject({ box: BoxId, range: DiskUseRange });
export type DiskUseInput = z.infer<typeof DiskUseInput>;

/** A box that cannot be asked now: its numbers are the stored ones. */
export const BoxAway = z.strictObject({
	/** `updating`: it runs another release and gets the one of this server; `old`: that has failed. */
	why: z.enum(["offline", "updating", "old"]),
	/** Its last good answer (epoch ms); null when it never gave one. */
	lastAt: Count.nullable(),
});
export type BoxAway = z.infer<typeof BoxAway>;

/** "box-2 is …" */
export const BOX_AWAY_WORDS: Record<BoxAway["why"], string> = {
	offline: "offline",
	updating: "being updated",
	old: "on another release",
};

/**
 * A row or part that read and wrote less than this is folded into one line with the others like it. The
 * `DISK_USE_ROWS_SHOWN_MIN` rows that wrote the most are listed however little that is.
 */
export const DISK_USE_SMALL_BYTES = 1e8;
export const DISK_USE_ROWS_SHOWN_MIN = 5;
export const DISK_USE_ROWS_MAX = 500;
export const DISK_USE_PARTS_MAX = 100;
export const DISK_USE_SMALL_NAMES_MAX = 50;

/** What a row opens to: a container of a stack, a unit of neod, or the smaller ones of either together. */
export const DiskUsePart = z.strictObject({
	name: z.string().max(200),
	readBytes: Count,
	writtenBytes: Count,
});
export type DiskUsePart = z.infer<typeof DiskUsePart>;

export const DiskUseRow = z.strictObject({
	/** Stable within a box: the client keys, opens and focuses rows by it. */
	id: z.string().min(1).max(300),
	kind: DiskAppKind,
	/** A machine's name also leads to its terminal. */
	name: z.string().max(200),
	readBytes: Count,
	writtenBytes: Count,
	/** Of a stack and of neod; empty otherwise. */
	parts: z.array(DiskUsePart).max(DISK_USE_PARTS_MAX),
});
export type DiskUseRow = z.infer<typeof DiskUseRow>;

/** The rows that are not listed one by one. */
export const DiskUseSmall = z.strictObject({
	count: Count,
	readBytes: Count,
	writtenBytes: Count,
	/** Of the ones that wrote the most. */
	names: z.array(z.string().max(200)).max(DISK_USE_SMALL_NAMES_MAX),
});
export type DiskUseSmall = z.infer<typeof DiskUseSmall>;

/**
 * The name neod gives a drive in addresses, Home items and rows: 16 hex digits of the hash of box and drive id, so that no serial
 * number is in them. The server makes it (`driveKey`).
 */
export const DriveKey = z.string().regex(/^[0-9a-f]{16}$/);
export type DriveKey = z.infer<typeof DriveKey>;

/** A drive as the foot of the page links to it (not the removable or unused ones): the time left, or "health and wear". */
export const DiskUseDrive = z.strictObject({
	key: DriveKey,
	title: z.string().max(128),
	/** `LifeEstimate.days`: null when there is no estimate. */
	lifeDays: z.number().min(0).nullable(),
});
export type DiskUseDrive = z.infer<typeof DiskUseDrive>;

export const DiskUseView = z.strictObject({
	box: BoxId,
	range: DiskUseRange,
	at: Count,
	/** When neod began to count this box (epoch ms); null: nothing is counted yet. */
	since: Count.nullable(),
	/** Nothing older than today is stored: all three ranges show the same. */
	firstDayOnly: z.boolean(),
	away: BoxAway.nullable(),
	/** Every computer neod counts, this one first: with more than one, the page has a switch. */
	boxes: z.array(
		z.strictObject({
			box: BoxId,
			name: z.string().max(253),
			color: BoxColor.nullable(),
		}),
	),
	/** Any order. With `small` they add up to the totals; a row's share is its `writtenBytes` of the total. */
	rows: z.array(DiskUseRow).max(DISK_USE_ROWS_MAX),
	small: DiskUseSmall.nullable(),
	readBytes: Count,
	writtenBytes: Count,
	drives: z.array(DiskUseDrive).max(64),
});
export type DiskUseView = z.infer<typeof DiskUseView>;

/** Where the tab shows a box and a range (the switches, and the link from a drive). */
export const diskUseHref = (box: string, range: DiskUseRange): string =>
	`/activity/use/${box}${range === "today" ? "" : `?range=${range}`}`;
