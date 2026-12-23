import { z } from "zod";
import { BoxId } from "./boxes.js";

// The hardware check of a box (second box, phase 2, milestone 4): memory, disk, processor and the network between two boxes.
//
// A check runs in one fixed systemd unit on the box that is tested (`neo-hwcheck`, started by neo-helper, see
// `apps/server/src/helper/hwcheck.ts`). Its fixed script writes a report; box 1's server parses it (`hwcheck/parse.ts`) into the
// results below and keeps them. The network part is measured by box 1 itself over its ssh connection to the box and says so.

export const HW_PARTS = ["memory", "disk", "cpu", "network"] as const;
export const HwPart = z.enum(HW_PARTS);
export type HwPart = z.infer<typeof HwPart>;

/** The parts the unit on the box runs; the network part is measured by box 1. */
export const HW_UNIT_PARTS = ["memory", "disk", "cpu"] as const;
export const HwUnitPart = z.enum(HW_UNIT_PARTS);
export type HwUnitPart = z.infer<typeof HwUnitPart>;

export const HW_DISK_MODES = ["quick", "full"] as const;
export const HwDiskMode = z.enum(HW_DISK_MODES);
export type HwDiskMode = z.infer<typeof HwDiskMode>;

export const HwVerdict = z.enum(["good", "warning", "bad", "unknown"]);
export type HwVerdict = z.infer<typeof HwVerdict>;

/** What the owner asks for. `box` is `local` (this server) or a box id. */
export const HwCheckInput = z.strictObject({
	box: BoxId,
	parts: z
		.array(HwPart)
		.min(1)
		.max(4)
		.refine((parts) => new Set(parts).size === parts.length, "Each part once"),
	disk: HwDiskMode,
});
export type HwCheckInput = z.infer<typeof HwCheckInput>;

/** Starting a check: the same, and whether the owner agreed to install the missing Debian packages (the plan lists them). */
export const HwStartInput = HwCheckInput.extend({
	installPackages: z.boolean(),
});
export type HwStartInput = z.infer<typeof HwStartInput>;

// ---- sizes (the script computes the same numbers in integer MiB; tests/unit-scripts/hwcheck.test.ts compares the two) ----

const MiB = 1024 * 1024;
export const HW_SIZES = {
	/** The quick disk test writes this much (less when the disk has no room for it). */
	quickBytes: 10 * 1024 * MiB,
	/** The full disk test leaves free at least this much, and at least a tenth of the free space. */
	fullReserveMinBytes: 20 * 1024 * MiB,
	/** The quick test leaves free at least this much (and a tenth), so a small disk is never filled. */
	quickReserveMinBytes: 5 * 1024 * MiB,
	reserveFraction: 0.1,
	/** The memory test leaves free at least this much of the free memory, or a fifth of it. */
	memoryReserveMinBytes: 2 * 1024 * MiB,
	memoryReserveFraction: 0.2,
	/** A disk test of less than this is not worth its name. */
	diskMinBytes: 1024 * MiB,
	memoryMinBytes: 256 * MiB,
} as const;

/** The bytes a disk test would write on a file system with `freeBytes` free; 0 when it has no room for a test. */
export function hwDiskTestBytes(mode: HwDiskMode, freeBytes: number): number {
	const free = Math.floor(Math.max(0, freeBytes) / MiB);
	const reserve = Math.max(
		Math.floor(free / 10),
		(mode === "full"
			? HW_SIZES.fullReserveMinBytes
			: HW_SIZES.quickReserveMinBytes) / MiB,
	);
	let size = free - reserve;
	if (mode === "quick") size = Math.min(size, HW_SIZES.quickBytes / MiB);
	return size * MiB >= HW_SIZES.diskMinBytes ? size * MiB : 0;
}

/** The bytes the memory test would take of `availableBytes` of free memory; 0 when there is too little to test. */
export function hwMemoryTestBytes(availableBytes: number): number {
	const avail = Math.floor(Math.max(0, availableBytes) / MiB);
	const reserve = Math.max(
		Math.floor(avail / 5),
		HW_SIZES.memoryReserveMinBytes / MiB,
	);
	const size = avail - reserve;
	return size * MiB >= HW_SIZES.memoryMinBytes ? size * MiB : 0;
}

/**
 * A rough guess of how long a check takes, in minutes: memtester needs about 3 minutes for each GB it tests, the disk about
 * 1 minute for each 8 GB (written, read back, fio) and 2 more, the processor 3, the network half a minute.
 */
export function hwEstimateMinutes(o: {
	parts: readonly HwPart[];
	memoryBytes: number;
	diskBytes: number;
}): number {
	let seconds = 0;
	if (o.parts.includes("memory"))
		seconds += 30 + (o.memoryBytes / (1024 * MiB)) * 180;
	if (o.parts.includes("disk"))
		seconds += 150 + (o.diskBytes / (1024 * MiB)) * 8;
	if (o.parts.includes("cpu")) seconds += 180;
	if (o.parts.includes("network")) seconds += 30;
	return Math.max(1, Math.ceil(seconds / 60));
}

/** The Debian package behind each tool a part needs (`hwcheck.status` of the helper names the ones that are missing). */
export const HW_PART_PACKAGES: Readonly<Record<HwUnitPart, readonly string[]>> =
	{
		memory: ["memtester"],
		disk: ["smartmontools", "fio"],
		cpu: ["sysbench"],
	};
export const HW_PACKAGES = [
	"fio",
	"memtester",
	"smartmontools",
	"sysbench",
] as const;
export const HwPackage = z.enum(HW_PACKAGES);
export type HwPackage = z.infer<typeof HwPackage>;

/** The packages `parts` need that are in `missing`. */
export function hwMissingFor(
	parts: readonly HwPart[],
	missing: readonly string[],
): string[] {
	const need = new Set<string>();
	for (const part of parts)
		if (part !== "network")
			for (const name of HW_PART_PACKAGES[part]) need.add(name);
	return [...need].filter((name) => missing.includes(name)).sort();
}

/** Texts the screens must show as they are (they say what a result covers and what it does not). */
export const HW_COPY = {
	quickDisk:
		"The quick test checks only the part of the disk that was written. It cannot tell whether the whole disk holds what it claims; only the full test can.",
	fullDisk:
		"The full test wrote to all the free space except a reserve, so it covers the free space of the file system, not the space already taken by files.",
	memory:
		"This test cannot reach memory that is in use. For a new machine, also run Memtest86+ from a USB stick or the boot menu.",
	network:
		"Measured through the ssh connection between the boxes, so it can be lower than what the network itself can do.",
	/** Said before the owner agrees to install the packages. */
	install:
		"Installing smartmontools also adds a background service (smartd) that would watch every drive and mail root. If the check installed it, the check switches that service off again; nothing else is changed.",
	/** Said when the data came back right but may not have come from the disk. */
	cacheUnverified:
		"The test files came back right, but they may have been read from memory and not from the disk, so this shows nothing about the disk itself.",
} as const;

// ---- results ----

const Summary = z.string().max(400);

export const HwMemoryResult = z.strictObject({
	verdict: HwVerdict,
	summary: Summary,
	totalBytes: z.number().int().min(0).nullable(),
	/** Memory that was free when the test began. */
	availableBytes: z.number().int().min(0).nullable(),
	testedBytes: z.number().int().min(0),
	/** `testedBytes` of the total memory, 0 to 1. */
	testedShare: z.number().min(0).max(1).nullable(),
	/** Speed in MT/s from dmidecode, when the box says. */
	speedMTs: z.number().int().min(0).nullable(),
	slotsUsed: z.number().int().min(0).nullable(),
	slotsTotal: z.number().int().min(0).nullable(),
	/** Tests that found a fault; `null` when memtester did not run. */
	faults: z.number().int().min(0).nullable(),
	note: z.string().max(400),
});
export type HwMemoryResult = z.infer<typeof HwMemoryResult>;

export const HwDrive = z.strictObject({
	/** `/dev/nvme0n1`: the name only helps the owner find the drive; it is not an argument anywhere. */
	device: z.string().max(60),
	model: z.string().max(100).nullable(),
	kind: z.enum(["nvme", "sata", "other"]),
	sizeBytes: z.number().int().min(0).nullable(),
	/** What SMART says: `passed`, `failed`, or `unknown` (no SMART, a virtual disk, or the reading failed). */
	health: z.enum(["passed", "failed", "unknown"]),
	/** Used up, in percent (NVMe: percentage used; SATA: the wear attribute when there is one). */
	wearPercent: z.number().min(0).max(255).nullable(),
	powerOnHours: z.number().int().min(0).nullable(),
	temperatureC: z.number().min(-50).max(200).nullable(),
	/** Reallocated or pending sectors (SATA), media errors (NVMe). */
	badBlocks: z.number().int().min(0).nullable(),
	verdict: HwVerdict,
	note: z.string().max(300),
});
export type HwDrive = z.infer<typeof HwDrive>;

export const HwDiskResult = z.strictObject({
	verdict: HwVerdict,
	summary: Summary,
	mode: HwDiskMode,
	drives: z.array(HwDrive).max(32),
	/** The file system the test files were on, as `df` sees it. */
	fileSystemBytes: z.number().int().min(0).nullable(),
	freeBytesBefore: z.number().int().min(0).nullable(),
	/** What the test meant to write, what it wrote, what it read back right. */
	plannedBytes: z.number().int().min(0),
	writtenBytes: z.number().int().min(0),
	verifiedBytes: z.number().int().min(0),
	/**
	 * `ok`: all read back right, from the disk. `bad`: a wrong or missing block. `unverified`: it came back right but may have
	 * been read from the cache. `unstable`: no file stayed wrong, but some were wrong once and right when read again (not proven bad,
	 * worth watching; `rereadOk` counts them). `skipped`: the test did not run, did not finish or wrote nothing.
	 */
	readBack: z.enum(["ok", "bad", "unverified", "unstable", "skipped"]),
	/** How many test files were read wrong once and right on the second read. */
	rereadOk: z.number().int().min(0).default(0),
	/** Why the write test did not run (`readBack` is `skipped`); null when it ran or when the reason is not known. */
	skipReason: z
		.enum(["no_room", "no_openssl", "nothing_written", "read_error"])
		.nullable()
		.default(null),
	/**
	 * What went wrong with a write or a read, in the tool's words. `io_error`: the drive itself answered with an input/output error
	 * (a finding: the verdict is bad). `write_error` and `read_error`: an error the test cannot explain (not the disk filling up, which
	 * is `stoppedEarly`); the verdict is unknown, because nothing shows that the hardware is wrong.
	 */
	problem: z
		.strictObject({
			kind: z.enum(["io_error", "write_error", "read_error"]),
			text: z.string().max(200),
		})
		.nullable()
		.default(null),
	/** Where in the test files the first wrong or missing block was (bytes from the start of the first file). */
	badAtBytes: z.number().int().min(0).nullable(),
	/** `holds less than it claims`: what the file system seems to hold, as far as the test could say; null when it is not known. */
	holdsAboutBytes: z.number().int().min(0).nullable(),
	/** The test stopped before it wrote what it planned: the disk filled up or its free space shrank. */
	stoppedEarly: z.boolean(),
	/** Whether the test covers all the free space (full) or only a part (quick). The screen says so. */
	coversAllFreeSpace: z.boolean(),
	readMBps: z.number().min(0).nullable(),
	writeMBps: z.number().min(0).nullable(),
	note: z.string().max(400),
});
export type HwDiskResult = z.infer<typeof HwDiskResult>;

export const HwCpuResult = z.strictObject({
	verdict: HwVerdict,
	summary: Summary,
	model: z.string().max(120).nullable(),
	cores: z.number().int().min(0).nullable(),
	threads: z.number().int().min(0).nullable(),
	/** sysbench events per second with one thread and with all. */
	singleScore: z.number().min(0).nullable(),
	multiScore: z.number().min(0).nullable(),
	/** The clock in MHz at the start of the load and at its end (the lowest of the last 10 seconds). */
	clockStartMHz: z.number().min(0).nullable(),
	clockEndMHz: z.number().min(0).nullable(),
	temperatureMaxC: z.number().min(-50).max(200).nullable(),
	throttled: z.boolean(),
	/** The box has no clock or temperature to read (a virtual machine). */
	hasSensors: z.boolean(),
	note: z.string().max(400),
});
export type HwCpuResult = z.infer<typeof HwCpuResult>;

export const HwNetworkResult = z.strictObject({
	verdict: HwVerdict,
	summary: Summary,
	/** The box at the other end (box 1 measures against it). */
	peer: z.string().max(60),
	/** Megabits a second, box 1 to the box and back. */
	upMbps: z.number().min(0).nullable(),
	downMbps: z.number().min(0).nullable(),
	seconds: z.number().min(0),
	/** Always says that the stream went through ssh. */
	via: z.literal("ssh"),
	note: z.string().max(400),
});
export type HwNetworkResult = z.infer<typeof HwNetworkResult>;

export const HwResult = z.strictObject({
	memory: HwMemoryResult.optional(),
	disk: HwDiskResult.optional(),
	cpu: HwCpuResult.optional(),
	network: HwNetworkResult.optional(),
});
export type HwResult = z.infer<typeof HwResult>;

/**
 * THE rule that folds verdicts into one, for a part (the drives, the checks of one disk) and for a whole check: bad, then warning,
 * then unknown, and "good" only when nothing else is there. "Good" is the one verdict that needs evidence, so no verdicts at all
 * is `unknown`.
 */
export function hwStrictWorst(verdicts: readonly HwVerdict[]): HwVerdict {
	if (verdicts.includes("bad")) return "bad";
	if (verdicts.includes("warning")) return "warning";
	if (verdicts.length === 0 || verdicts.includes("unknown")) return "unknown";
	return "good";
}

/**
 * The verdict of a whole check, and "good" only with evidence: the worst part counts (see `hwStrictWorst`). A part that is
 * `unknown`, and a part that was asked for (`asked`) and has no result, make the check `unknown` at best.
 */
export function hwOverallVerdict(
	result: HwResult,
	asked?: readonly HwPart[],
): HwVerdict {
	const verdicts: HwVerdict[] = [
		result.memory?.verdict,
		result.disk?.verdict,
		result.cpu?.verdict,
		result.network?.verdict,
	].filter((v): v is HwVerdict => v !== undefined);
	for (const part of asked ?? []) if (!result[part]) verdicts.push("unknown");
	return hwStrictWorst(verdicts);
}

// ---- runs, plans, progress ----

export const HwRunState = z.enum([
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);
export type HwRunState = z.infer<typeof HwRunState>;

export const HwRunId = z.string().regex(/^[a-f0-9]{16}$/);
export type HwRunId = z.infer<typeof HwRunId>;

export const HwRun = z.strictObject({
	id: HwRunId,
	box: BoxId,
	/** The box's name when the check ran (the box may be gone or renamed later). */
	boxName: z.string().max(60),
	state: HwRunState,
	parts: z.array(HwPart),
	disk: HwDiskMode,
	startedAt: z.number().int(),
	endedAt: z.number().int().nullable(),
	verdict: HwVerdict.nullable(),
	result: HwResult.nullable(),
	/** Why it did not finish; a sentence for the owner. */
	message: z.string().max(400).nullable(),
});
export type HwRun = z.infer<typeof HwRun>;

/** What `prepare` says before the owner starts: what it will do and write, and why it cannot start right now. */
export const HwPlan = z.strictObject({
	box: BoxId,
	boxName: z.string().max(60),
	parts: z.array(HwPart),
	disk: HwDiskMode,
	minutes: z.number().int().min(1),
	/** Memory: what will be tested of what is free (0: too little to test). */
	memoryTestBytes: z.number().int().min(0),
	memoryAvailableBytes: z.number().int().min(0).nullable(),
	/** The memory figures are a guess (a box that is not this one says only how much memory it has); the test itself measures. */
	memoryEstimated: z.boolean(),
	/** Disk: what will be written (0: too little room). The files are in one folder and removed at the end. */
	diskWriteBytes: z.number().int().min(0),
	diskFreeBytes: z.number().int().min(0).nullable(),
	/** Debian packages that will be installed (only after the owner agreed). */
	installPackages: z.array(z.string().max(40)),
	/** Machines running on the box: the check slows them down. */
	runningMachines: z.number().int().min(0),
	/** The box at the other end of the network part, null without one. */
	peer: z.strictObject({ id: BoxId, name: z.string().max(60) }).nullable(),
	/** Why a check cannot start now (a backup runs, the box is away, ...); null when it can. */
	refusal: z.string().max(300).nullable(),
});
export type HwPlan = z.infer<typeof HwPlan>;

/** How far a running check is. */
export const HwProgress = z.strictObject({
	id: HwRunId,
	box: BoxId,
	state: HwRunState,
	part: HwPart.nullable(),
	/** 0 to 100 of the whole check. */
	percent: z.number().min(0).max(100),
	message: z.string().max(200),
	installing: z.boolean(),
	/** A cancel was asked for and has not taken effect yet (it waits for apt while packages are installed). */
	cancelling: z.boolean(),
	startedAt: z.number().int(),
});
export type HwProgress = z.infer<typeof HwProgress>;

export const HwHistoryInput = z.strictObject({
	box: BoxId.optional(),
	limit: z.number().int().min(1).max(100).default(30),
});
export type HwHistoryInput = z.input<typeof HwHistoryInput>;

export const HwRunIdInput = z.strictObject({ id: HwRunId });
export const HwBoxInput = z.strictObject({ box: BoxId });

export const HwCompareInput = z.strictObject({ a: HwRunId, b: HwRunId });

export const HwCompareRow = z.strictObject({
	part: HwPart,
	key: z.string().max(40),
	label: z.string().max(60),
	unit: z.string().max(20),
	a: z.number().nullable(),
	b: z.number().nullable(),
	/** Which side is better; `same` within 5 %; null when one side has no value. */
	better: z.enum(["a", "b", "same"]).nullable(),
});
export type HwCompareRow = z.infer<typeof HwCompareRow>;

export const HwCompare = z.strictObject({
	a: HwRun,
	b: HwRun,
	rows: z.array(HwCompareRow),
});
export type HwCompare = z.infer<typeof HwCompare>;

// ---- the helper's operations (`hwcheck.*`, `smart.read`) ----

/**
 * What the helper hands out of a report or a SMART reading. For a box that is not this one the text travels as one JSON line of the
 * agent session (`AGENT_MAX_LINE_BYTES`) and quotes and newlines double in it, so twice this plus the envelope must stay below that.
 * The script keeps its report below this as well (`REPORT_CAP` in install/hwcheck/run.sh).
 */
export const HWCHECK_REPORT_MAX_BYTES = 400 * 1024;
export const SMART_TEXT_MAX_BYTES = 400 * 1024;
/** The answer of `hwcheck.status` or `smart.read` in the worst case (every character escaped): it must fit one agent line. */
export const HWCHECK_LINE_WORST_BYTES =
	2 * Math.max(HWCHECK_REPORT_MAX_BYTES, SMART_TEXT_MAX_BYTES) + 4096;

export const HwcheckStartArgs = z.strictObject({
	/** The id of the run (the server's row); the report carries it back, so a stale report is never taken for this run's. */
	run: HwRunId,
	parts: z
		.array(HwUnitPart)
		.min(1)
		.max(3)
		.refine((parts) => new Set(parts).size === parts.length),
	disk: HwDiskMode,
	/** The owner agreed that the missing packages are installed first. */
	install: z.boolean(),
});
export type HwcheckStartArgs = z.infer<typeof HwcheckStartArgs>;

export const HwcheckEmptyArgs = z.strictObject({});

export const HwcheckState = z.enum([
	"idle",
	"running",
	"done",
	"failed",
	"cancelled",
]);
export type HwcheckState = z.infer<typeof HwcheckState>;

export const HwcheckStatusResult = z.strictObject({
	state: HwcheckState,
	/** The run the files on the box belong to; null when there is none. */
	run: HwRunId.nullable(),
	/** `memory`, `disk`, `cpu`, `install`, or null. */
	part: z.string().max(20).nullable(),
	percent: z.number().min(0).max(100),
	message: z.string().max(200),
	startedAt: z.number().int().nullable(),
	endedAt: z.number().int().nullable(),
	/** Debian packages of the four tools that are not installed on the box. */
	missing: z.array(HwPackage),
	/** The report of a run that ended, as text; null while it runs or when there is none. */
	report: z.string().max(HWCHECK_REPORT_MAX_BYTES).nullable(),
});
export type HwcheckStatusResult = z.infer<typeof HwcheckStatusResult>;

export const SmartReadResult = z.strictObject({
	/** The raw readings of the script (`smartctl --json` of each drive in a frame); `hwcheck/parse.ts` reads them. */
	text: z.string().max(SMART_TEXT_MAX_BYTES),
	truncated: z.boolean(),
});
export type SmartReadResult = z.infer<typeof SmartReadResult>;

/** The unit that runs a check or a SMART reading, and how long each helper operation may take. */
export const HWCHECK_OP_TIMEOUT_MS = {
	start: 20_000,
	status: 10_000,
	cancel: 30_000,
	smart: 90_000,
} as const;

// The network part uses two operations of the agent, `net.sink` and `net.source` (see `AGENT_OPS` in boxes.ts).
export const HW_NET_SECONDS = 10;
