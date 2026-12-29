import { z } from "zod";
import { EraseMethod, SOURCE_STATES, TARGET_STATES } from "./system-move.js";

// Disk › Drives (docs/superpowers/specs/2026-12-15-backups-overview-disk-design.md, 5 and 8 item 21): the physical drives of the
// host, their partitions and what uses them, as the root helper's read-only `disk.drives` answers. The helper builds the answer from
// `lsblk`, `/proc/swaps`, `/proc/self/mountinfo`, `/proc/mdstat`, `pvs` and `/sys/block/<disk>/holders`; the server validates it
// again with `DriveList` before the page sees it. Whether a drive may be changed (D2: mount, format, partition) is decided by
// `eligibility` (apps/server/src/helper/drive-eligibility.ts), which the helper runs again at the time of every operation.

/** At most this many drives and partitions per answer (a host has a handful; the cap bounds the size of the answer). */
export const DRIVES_MAX = 64;
export const DRIVE_PARTITIONS_MAX = 128;
export const DRIVE_MOUNTPOINTS_MAX = 16;

/** How a drive is connected. `other` is any bus the Drives page has no name for (IDE, SAS, SCSI, a plain `sd` disk with no transport). */
export const DriveBus = z.enum([
	"sata",
	"nvme",
	"usb",
	"mmc",
	"virtio",
	"other",
]);
export type DriveBus = z.infer<typeof DriveBus>;

/**
 * What a drive or partition is used for. `system`: holds `/`, `/boot`, `/boot/efi`, `/usr`, `/var` or `/etc`. `mounted`: any
 * file system of it is mounted. `swap`: active swap. `lvm`: a physical volume (or holds logical volumes). `raid`: a member of a
 * software RAID. `luks`: an opened encrypted container. `vm-pool`: under the folder of the machines' disks. `neo-state`: under
 * neo's own data or the encrypted state volume. `nas`: mounted under the folder neo keeps its NAS share mounts in.
 * `old-system`: the disk the system moved away from, kept as the way back until it is erased. `move-target`: the disk a move is
 * writing to, or one that holds a newer copy of the system after the way back. `encrypting`: the system disk while an in-place
 * encryption runs, is paused or has failed and starts again (it is locked as the system anyway; the use only changes the reason).
 * `data-disk`: a file system of it is one a data disk of this host is mounted by (helper/data-disks.ts), mounted or not.
 */
export const DriveUse = z.enum([
	"system",
	"mounted",
	"swap",
	"lvm",
	"raid",
	"luks",
	"vm-pool",
	"neo-state",
	"nas",
	"old-system",
	"move-target",
	"encrypting",
	"data-disk",
	"pool",
	"machine-disk",
]);
export type DriveUse = z.infer<typeof DriveUse>;

/** The stable name of a drive: letters, digits and `._:-` only (it is sent back to the helper by D2 and must never be a path). */
export const DriveId = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9._:-]+$/);
export type DriveId = z.infer<typeof DriveId>;

const Bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** Text the drive or its file system reports about itself: shown to the owner, so the helper has already removed control characters. */
const Text = z.string().max(128);

export const DrivePartition = z.strictObject({
	/** `/dev/sda1`. A file system directly on a drive with no partition table is one partition with `number` 0 and the drive's path. */
	path: z.string().min(1).max(128),
	number: z.number().int().nonnegative().max(65_535),
	/** Where it starts on the drive, in bytes (0 for a whole-drive file system). */
	start: Bytes,
	sizeBytes: Bytes,
	fsType: Text.nullable(),
	label: Text.nullable(),
	uuid: Text.nullable(),
	mountpoints: z.array(z.string().max(512)).max(DRIVE_MOUNTPOINTS_MAX),
	/** Bytes used, for a mounted file system; null when it is not mounted or the file system has no such number. */
	usedBytes: Bytes.nullable(),
	use: z.array(DriveUse).max(16),
});
export type DrivePartition = z.infer<typeof DrivePartition>;

export const Drive = z.strictObject({
	id: DriveId,
	/** `/dev/nvme0n1` */
	path: z.string().min(1).max(128),
	model: Text.nullable(),
	vendor: Text.nullable(),
	serial: Text.nullable(),
	bus: DriveBus,
	sizeBytes: Bytes,
	removable: z.boolean(),
	readOnly: z.boolean(),
	table: z.enum(["gpt", "dos"]).nullable(),
	/** The partition table's own id (PTUUID of a GPT or a disk id of a DOS table); absent when the drive has none or the helper is older. */
	tableId: Text.nullable().optional(),
	partitions: z.array(DrivePartition).max(DRIVE_PARTITIONS_MAX),
	/** Every use of the drive and of its partitions, each once. */
	use: z.array(DriveUse).max(16),
	/** Whether Mount, Format and Partition may be offered (D2). False means there is a reason in `lockedReason`. */
	changeable: z.boolean(),
	/** A sentence for the owner ("Holds the system", "A partition is mounted at /srv"); null when the drive is changeable. */
	lockedReason: Text.nullable(),
});
export type Drive = z.infer<typeof Drive>;

/** What `disk.drives` says about a move of the system that is open or just over (`broken`: the record cannot be read). */
export const SystemMoveInfo = z.strictObject({
	role: z.enum(["source", "target"]).nullable(),
	state: z.enum([...SOURCE_STATES, ...TARGET_STATES]).nullable(),
	mode: z.enum(["encrypted", "plain"]).nullable(),
	/** The earliest time the old disk may be erased; null before the move is finished. */
	keepUntil: z.number().int().nonnegative().nullable(),
	/** The disk the system moved away from, when it is plugged in. */
	oldDriveId: DriveId.nullable(),
	/** The disk the system moved to, when it is plugged in. */
	newDriveId: DriveId.nullable(),
	/** The old disk may be erased now: the keep period is over and the disk is there. */
	canErase: z.boolean(),
	broken: z.boolean(),
	/** How the old disk was erased, once it was. */
	method: EraseMethod.nullable(),
});
export type SystemMoveInfo = z.infer<typeof SystemMoveInfo>;

export const DriveList = z.strictObject({
	drives: z.array(Drive).max(DRIVES_MAX),
	/** The system move this host is in the middle of (or has just finished), if there is a record of one. */
	systemMove: SystemMoveInfo.optional(),
	/** Epoch milliseconds the helper read the drives at. */
	at: z.number().int().nonnegative(),
	/** The file systems this host can make (ext4 always; exFAT and FAT32 when their tools are installed). Absent: ext4 only. */
	formats: z
		.array(z.enum(["ext4", "exfat", "vfat"]))
		.max(3)
		.optional(),
});
export type DriveList = z.infer<typeof DriveList>;

/** `disk.drives` takes no arguments: nothing of the request reaches a program or a path. */
export const DrivesArgs = z.strictObject({});
export type DrivesArgs = z.infer<typeof DrivesArgs>;

/** The folder the helper puts a NAS share's mount point in (`FIXED.mountRoot`): a mount below it is a NAS bind. */
export const DRIVES_NAS_ROOT = "/mnt/neo";

// ---- operations (D2): mount, unmount, eject, format, partition --------------------------------------------------------------
//
// The root helper re-reads the drives at the time of every operation and judges the drive again (`eligibility`); the arguments
// below only name things. A path is `/dev/<name>`, a drive is named by the `id` of the list (its fingerprint: the helper refuses
// when the drive of that name is not the same drive any more), and nothing else of the request reaches a program.

const MIB = 1024 * 1024;
/** What a partition may be at least (a file system needs room for its own tables) and the unit of every size (alignment). */
export const DRIVE_PART_MIN_BYTES = 32 * MIB;
export const DRIVE_ALIGN_BYTES = MIB;
/** A partition table of neo has at most this many partitions. */
export const DRIVE_PARTS_MAX = 4;

/** Where the helper mounts removable drives: `/media/neo/<name>`. */
export const DRIVES_MEDIA_ROOT = "/media/neo";

/** The file systems neo makes: ext4 always, exFAT and FAT32 only where their tools are installed (`DriveList.formats`). */
export const DriveFs = z.enum(["ext4", "exfat", "vfat"]);
export type DriveFs = z.infer<typeof DriveFs>;

/** `/dev/sdb1`: a plain name below `/dev`, starting with a letter or digit (never `.`, `..`, `-` or a folder). */
export const DriveDevicePath = z
	.string()
	.regex(/^\/dev\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export type DriveDevicePath = z.infer<typeof DriveDevicePath>;

/**
 * The longest label of each file system (ext4: 16 bytes, exFAT: 11 characters, FAT32: 11 characters). exfatprogs, which Debian 13
 * ships, encodes the label into an 11-character UTF-16 buffer and refuses a longer one: after wipefs has cleared the drive.
 */
export const DRIVE_LABEL_MAX: Record<DriveFs, number> = {
	ext4: 16,
	exfat: 11,
	vfat: 11,
};

/** A label: empty, or letters, digits, `.`, `_` and `-` (no space, no control or bidi character, never starting with `-`). */
export const DriveLabel = z
	.string()
	.max(16)
	.regex(/^(?:[A-Za-z0-9][A-Za-z0-9._-]*)?$/);

export const driveLabelFits = (fs: DriveFs, label: string): boolean =>
	label.length <= DRIVE_LABEL_MAX[fs];

/**
 * FAT32 labels: mkfs.fat (dosfstools 4.2) dies on `*?.,;:/\|+=<>[]"`, and `DriveLabel` lets only `.` of these through. A format
 * must not wipe the drive and then fail on the label, so the dot is refused before anything runs.
 */
const FAT_LABEL = /^[A-Za-z0-9_-]*$/;
export const driveLabelAllowed = (fs: DriveFs, label: string): boolean =>
	fs !== "vfat" || FAT_LABEL.test(label);

const LABEL_FITS = "The label is too long for that file system";
const LABEL_FAT = "FAT32 labels cannot hold a dot";

const FS_NAME: Record<DriveFs, string> = {
	ext4: "ext4",
	exfat: "exFAT",
	vfat: "FAT32",
};

/** Why a label does not suit a file system (the sentence for the owner, as the page shows it), or null when it does. */
export const driveLabelProblem = (fs: DriveFs, label: string): string | null =>
	!driveLabelFits(fs, label)
		? `${FS_NAME[fs]} labels are at most ${DRIVE_LABEL_MAX[fs]} characters`
		: !driveLabelAllowed(fs, label)
			? LABEL_FAT
			: null;

/** The zod issues of a label that does not suit its file system (length, FAT32 characters), at `path`. */
function labelIssues(
	ctx: {
		addIssue: (i: {
			code: "custom";
			path: (string | number)[];
			message: string;
		}) => void;
	},
	path: (string | number)[],
	fs: DriveFs,
	label: string,
): void {
	if (!driveLabelFits(fs, label))
		ctx.addIssue({ code: "custom", path, message: LABEL_FITS });
	else if (!driveLabelAllowed(fs, label))
		ctx.addIssue({ code: "custom", path, message: LABEL_FAT });
}

/** The layout digest of a drive (`driveLayoutDigest`): 32 lower-case hex characters. */
export const DriveDigest = z.string().regex(/^[0-9a-f]{32}$/);
export type DriveDigest = z.infer<typeof DriveDigest>;

/** What `driveLayoutDigest` reads of a drive: the facts of the medium itself, not what is mounted or used. */
export interface DriveDigestFacts {
	id: string;
	path: string;
	sizeBytes: number;
	model: string | null;
	vendor: string | null;
	serial: string | null;
	table: "gpt" | "dos" | null;
	/** The partition table's own id (PTUUID); absent in an answer of an older helper. */
	tableId?: string | null | undefined;
	partitions: readonly {
		path: string;
		start: number;
		sizeBytes: number;
		uuid: string | null;
	}[];
}

/** 128 bits of cyrb128 (public domain): a fast text hash that runs the same in the browser and in node, with no async API. */
function hash128(text: string): string {
	let h1 = 1779033703;
	let h2 = 3144134277;
	let h3 = 1013904242;
	let h4 = 2773480762;
	for (let i = 0; i < text.length; i += 1) {
		const k = text.charCodeAt(i);
		h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
		h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
		h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
		h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
	}
	h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
	h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
	h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
	h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
	h1 ^= h2 ^ h3 ^ h4;
	h2 ^= h1;
	h3 ^= h1;
	h4 ^= h1;
	return [h1, h2, h3, h4]
		.map((n) => (n >>> 0).toString(16).padStart(8, "0"))
		.join("");
}

/**
 * Pins the medium the owner saw (M-D2-1): the page sends this digest with every operation, and the helper recomputes it from its
 * own fresh read and refuses on a mismatch. A drive id alone does not do it: a card reader keeps its serial and its `/dev` name
 * when the card is swapped, so card B of the same size would be erased in place of card A. The digest takes what tells media apart
 * (size, serial, the partition table's id, each partition's place, size and UUID) and leaves out what changes with the use of
 * the same medium (mounts, usage, labels). It is an accident guard, not a secret: the same function runs in the page and in the helper.
 */
export function driveLayoutDigest(drive: DriveDigestFacts): string {
	const parts = [...drive.partitions]
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
		.map((p) => [p.path, p.start, p.sizeBytes, p.uuid]);
	return hash128(
		JSON.stringify([
			1,
			drive.id,
			drive.path,
			drive.sizeBytes,
			drive.model,
			drive.vendor,
			drive.serial,
			drive.table,
			drive.tableId ?? null,
			parts,
		]),
	);
}

/** The answer to a drive operation with no layout digest: a page from before the update (a tab left open, a cached bundle). */
export const DRIVE_PAGE_OLD_MESSAGE =
	"This page is from before neod was updated. Reload the page, then try again.";

/** The refusal of a digest that does not match: the drive is not the one the owner looked at. */
export const DRIVE_CHANGED_MESSAGE =
	"The drive changed since you looked at it. Look at the list again.";

export const DriveMountArgs = z.strictObject({
	partition: DriveDevicePath,
	driveId: DriveId,
	expect: DriveDigest,
});
export type DriveMountArgs = z.infer<typeof DriveMountArgs>;
export const DriveMountResult = z.strictObject({
	/** `/media/neo/<name>` */
	mountPoint: z.string().min(1).max(256),
});
export type DriveMountResult = z.infer<typeof DriveMountResult>;

export const DriveUnmountArgs = DriveMountArgs;
export type DriveUnmountArgs = DriveMountArgs;
export const DriveUnmountResult = z.strictObject({ ok: z.literal(true) });
export type DriveUnmountResult = z.infer<typeof DriveUnmountResult>;

export const DriveEjectArgs = z.strictObject({
	driveId: DriveId,
	expect: DriveDigest,
});
export type DriveEjectArgs = z.infer<typeof DriveEjectArgs>;
export const DriveEjectResult = z.strictObject({
	/** The device was switched off: it is safe to unplug. False: it was unmounted and flushed, and has no switch (a card reader). */
	poweredOff: z.boolean(),
});
export type DriveEjectResult = z.infer<typeof DriveEjectResult>;

export const DriveFormatArgs = z
	.strictObject({
		/** The whole drive or one of its partitions. */
		target: DriveDevicePath,
		driveId: DriveId,
		expect: DriveDigest,
		fs: DriveFs,
		label: DriveLabel,
	})
	.superRefine((a, ctx) => labelIssues(ctx, ["label"], a.fs, a.label));
export type DriveFormatArgs = z.infer<typeof DriveFormatArgs>;
export const DriveFormatResult = z.strictObject({ ok: z.literal(true) });
export type DriveFormatResult = z.infer<typeof DriveFormatResult>;

/** One partition of a new table: a size in whole MiB, or `rest` (the last one only), and what goes on it. */
export const DrivePartSpec = z.strictObject({
	sizeBytes: z.union([
		z.literal("rest"),
		z
			.number()
			.int()
			.min(DRIVE_PART_MIN_BYTES)
			.max(Number.MAX_SAFE_INTEGER)
			.refine((n) => n % DRIVE_ALIGN_BYTES === 0, {
				message: "A size is a whole number of MiB",
			}),
	]),
	fs: DriveFs,
	label: DriveLabel,
});
export type DrivePartSpec = z.infer<typeof DrivePartSpec>;

const PartsList = z
	.array(DrivePartSpec)
	.min(1)
	.max(DRIVE_PARTS_MAX)
	.superRefine((parts, ctx) => {
		parts.forEach((p, i) => {
			if (p.sizeBytes === "rest" && i !== parts.length - 1)
				ctx.addIssue({
					code: "custom",
					path: [i, "sizeBytes"],
					message: "Only the last partition can take the rest",
				});
			labelIssues(ctx, [i, "label"], p.fs, p.label);
		});
	});

export const DrivePartitionArgs = z.strictObject({
	driveId: DriveId,
	expect: DriveDigest,
	table: z.literal("gpt"),
	parts: PartsList,
});
export type DrivePartitionArgs = z.infer<typeof DrivePartitionArgs>;
export const DrivePartitionResult = z.strictObject({
	partitions: z
		.array(
			z.strictObject({
				path: z.string().min(1).max(128),
				sizeBytes: Bytes,
				fs: DriveFs,
				label: DriveLabel,
			}),
		)
		.max(DRIVE_PARTS_MAX),
});
export type DrivePartitionResult = z.infer<typeof DrivePartitionResult>;

/** What the page sends: the arguments of the helper and the device name the owner typed (`sdb`), checked by the server. */
const TypedName = z.string().min(1).max(64);
export const DriveMountInput = DriveMountArgs;
export type DriveMountInput = DriveMountArgs;
export const DriveUnmountInput = DriveUnmountArgs;
export type DriveUnmountInput = DriveUnmountArgs;
export const DriveEjectInput = DriveEjectArgs;
export type DriveEjectInput = DriveEjectArgs;
export const DriveFormatInput = z
	.strictObject({
		target: DriveDevicePath,
		driveId: DriveId,
		expect: DriveDigest,
		fs: DriveFs,
		label: DriveLabel,
		confirm: TypedName,
	})
	.superRefine((a, ctx) => labelIssues(ctx, ["label"], a.fs, a.label));
export type DriveFormatInput = z.infer<typeof DriveFormatInput>;
export const DrivePartitionInput = z.strictObject({
	driveId: DriveId,
	expect: DriveDigest,
	table: z.literal("gpt"),
	parts: PartsList,
	confirm: TypedName,
});
export type DrivePartitionInput = z.infer<typeof DrivePartitionInput>;

// ---- the old system disk (install/tools/system-move/): what the helper is told, and what the owner sends ---------------------------
//
// The helper reads the record of the move and the drives again; the three values below only say which disk the owner means. The
// serial and the table id are the identity of the disk (`/dev` names are not), the helper compares both with the record.

/** The disk the owner means: its id in the list and the identity the page showed (the table id is empty after a cut erase). */
export const SystemMoveEraseArgs = z.strictObject({
	driveId: DriveId,
	serial: z.string().max(128),
	tableId: z.string().max(64),
});
export type SystemMoveEraseArgs = z.infer<typeof SystemMoveEraseArgs>;

/** What the page sends to erase it: the same, the layout digest it looked at and the device name typed by hand. */
export const SystemMoveEraseInput = SystemMoveEraseArgs.extend({
	expect: DriveDigest,
	confirm: TypedName,
});
export type SystemMoveEraseInput = z.infer<typeof SystemMoveEraseInput>;

/** What the erase would try, in this order, and why a stronger method is not on the list (a frozen drive, a missing program). */
export const SystemMoveErasePlan = z.strictObject({
	methods: z.array(EraseMethod).min(1).max(8),
	note: z.string().max(400),
});
export type SystemMoveErasePlan = z.infer<typeof SystemMoveErasePlan>;

/**
 * Where a new partition table puts its partitions, in bytes. The table keeps 1 MiB free at the start and 1 MiB at the end (the
 * backup copy of a GPT), every size is a whole MiB, and the sizes must fit. `rest` takes what the others leave and must still be
 * at least the minimum. The same function runs in the page (to say what does not fit) and in the helper (which has the last word).
 */
export function partitionFit(
	driveSizeBytes: number,
	parts: readonly { sizeBytes: number | "rest" }[],
): { ok: true; sizes: number[] } | { ok: false; reason: string } {
	const usable =
		Math.floor(driveSizeBytes / DRIVE_ALIGN_BYTES) * DRIVE_ALIGN_BYTES -
		2 * DRIVE_ALIGN_BYTES;
	let fixed = 0;
	for (const p of parts) if (p.sizeBytes !== "rest") fixed += p.sizeBytes;
	if (fixed > usable)
		return { ok: false, reason: "The partitions are larger than the drive" };
	const sizes: number[] = [];
	for (const p of parts) {
		if (p.sizeBytes !== "rest") {
			sizes.push(p.sizeBytes);
			continue;
		}
		const rest = usable - fixed;
		if (rest < DRIVE_PART_MIN_BYTES)
			return {
				ok: false,
				reason: "Not enough room is left for the last partition",
			};
		sizes.push(rest);
	}
	return { ok: true, sizes };
}
