import { z } from "zod";
import { DriveDevicePath, DriveDigest, DriveId, DriveLabel } from "./drives.js";
import { StackName } from "./stack-names.js";
import { MountName } from "./storage.js";

// Data disks (Disk > Drives): a second disk neod mounts at /srv/disks/diskN at every start and may keep things on. The root helper
// (apps/server/src/helper/data-disks.ts) takes only the shapes below; it reads the drives again itself before it does anything, so
// nothing here is a promise about the host.

/** The places a data disk can have. A name the owner gives a disk never becomes a path: the slot does. */
export const DATA_SLOTS = [
	"disk1",
	"disk2",
	"disk3",
	"disk4",
	"disk5",
	"disk6",
	"disk7",
	"disk8",
] as const;
export const DataSlot = z.enum(DATA_SLOTS);
export type DataSlot = z.infer<typeof DataSlot>;

export const DATA_DISKS_ROOT = "/srv/disks";
export const dataDiskPath = (slot: DataSlot): string =>
	`${DATA_DISKS_ROOT}/${slot}`;
/** The systemd unit of a slot (the name systemd derives from the path). */
export const dataDiskUnit = (slot: DataSlot): string =>
	`srv-disks-${slot}.mount`;
/** What an encrypted disk is called in `/dev/mapper` while it is open. Fixed: nothing else may have that name. */
export const dataDiskMapper = (slot: DataSlot): string => `neo-${slot}`;
/** The systemd unit that opens the encrypted disk of a slot before its mount unit. */
export const dataDiskOpenUnit = (slot: DataSlot): string =>
	`neo-data-disk-open@${slot}.service`;
/** What to do about a unit of a slot that neod cannot read: only a person takes it away. */
export const dataDiskByHand = (slot: DataSlot): string =>
	`neod cannot read the unit of this place. Remove /etc/systemd/system/${dataDiskUnit(slot)} by hand, run sudo systemctl daemon-reload, then try again.`;

/** The small file in the top folder of a data disk that says it is one, and which. It holds no name. */
export const DATA_DISK_MARKER = ".neod-disk";
/** neod's own folder on a data disk. Everything outside it is the owner's. */
export const DATA_DISK_FOLDER = "neod";

/** An address with its `.`, `..` and double slashes worked out, by its text alone. */
const plain = (path: string): string => {
	const parts: string[] = [];
	for (const part of path.split("/"))
		if (part === "..") parts.pop();
		else if (part !== "" && part !== ".") parts.push(part);
	return `/${parts.join("/")}`;
};

/**
 * Why an app may not have this folder of a data disk, in one sentence; null when it may, and for a path that is on none. The one
 * rule for the compose file, for the folders added in the panel and for the App Store. A caller asks for the path as written and
 * for where it really leads.
 */
export function dataDiskBindProblem(path: string): string | null {
	const at = plain(path);
	if (at !== DATA_DISKS_ROOT && !at.startsWith(`${DATA_DISKS_ROOT}/`))
		return null;
	const [slot, first] = at.slice(DATA_DISKS_ROOT.length + 1).split("/") as [
		string,
		string?,
	];
	// The whole disk has neod's folder in it, and its place is an empty folder of the system disk while the disk is away.
	if (slot === "" || (DataSlot.safeParse(slot).success && !first))
		return "An app can use a folder on a data disk, not the whole disk.";
	if (!DataSlot.safeParse(slot).success)
		return "neod has no data disk at that place.";
	if (first === DATA_DISK_FOLDER || first === DATA_DISK_MARKER)
		return "neod keeps its own things there on a data disk. Choose another folder of the disk.";
	return null;
}

/** The file systems a disk with files can be kept with. neod makes ext4 when it erases one. */
export const DATA_DISK_FS = ["ext4", "xfs"] as const;
export const DataDiskFs = z.enum(DATA_DISK_FS);
export type DataDiskFs = z.infer<typeof DataDiskFs>;

/** A file system id as ext4 and xfs write it. It goes into a unit file and a path under /dev, so nothing else passes. */
export const DataFsUuid = z
	.string()
	.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** neod's own random name for a data disk, written into its marker. A copy of the disk carries the same one. */
export const DataDiskId = z.string().regex(/^[0-9a-f]{32}$/);

export const DataDiskMarker = z.strictObject({
	format: z.literal("neod-disk"),
	v: z.literal(1),
	diskId: DataDiskId,
	slot: DataSlot,
	fsUuid: DataFsUuid,
	createdAt: z.number().int().nonnegative(),
});
export type DataDiskMarker = z.infer<typeof DataDiskMarker>;

/**
 * What is said of the marker of a disk that is not connected. Its `fsUuid` is the file system it was written for: on another one it came
 * with files that were copied, and the disk is not the one it names.
 */
const FoundMarker = DataDiskMarker.pick({
	diskId: true,
	slot: true,
	fsUuid: true,
});

export const DATA_DISK_NAME_MAX = 32;
/** What the owner calls a disk. Shown only; never a path, a unit or a program argument. */
export const DataDiskName = z
	.string()
	.trim()
	.min(1)
	.max(DATA_DISK_NAME_MAX)
	.regex(/^[\p{L}\p{N} ._()'-]+$/u);

/** At most this many names of the top folder are shown before the owner decides. */
export const DATA_DISK_PEEK_NAMES = 20;

/**
 * A drive with no partition table and no partition: nothing to lose on it. Everything else counts as a drive that holds
 * files, also a table with no file system yet. (The helper asks more: no signature anywhere on the drive.)
 */
export const isBlankDrive = (drive: {
	table: string | null;
	partitions: readonly unknown[];
}): boolean => drive.table === null && drive.partitions.length === 0;

/** The phrase that erases a drive: its name, with `erase ` before it when the drive is not blank. */
export const erasePhrase = (drive: {
	path: string;
	table: string | null;
	partitions: readonly unknown[];
}): string => {
	const name = drive.path.replace(/^\/dev\//, "");
	return isBlankDrive(drive) ? name : `erase ${name}`;
};

const Bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Text = z.string().max(128);

export const DataDiskPeekArgs = z.strictObject({
	driveId: DriveId,
	expect: DriveDigest,
	/** Which partition to look into; null when the drive is to be asked (it has one file system at most, or none). */
	partition: DriveDevicePath.nullable(),
});
export type DataDiskPeekArgs = z.infer<typeof DataDiskPeekArgs>;

/**
 * Why the files on a disk cannot be kept. `type`: not a file system neod can keep. `errors`: the file system says it has errors.
 * `folder`: something called `neod` is already there and is not neod's. `no-id`: the file system has no id to find it by.
 */
export const DataDiskKeepProblem = z.enum([
	"type",
	"errors",
	/** neod could not look: nothing is known about the files. */
	"unchecked",
	"folder",
	"no-id",
	/** It is encrypted and this system has its key: `sudo neo disks use-again` connects it, with its files. */
	"key-here",
]);
export type DataDiskKeepProblem = z.infer<typeof DataDiskKeepProblem>;

/**
 * What neod keeps in its own folder on a data disk, by the folder's name there; `other` is what it has no word for. A look says only
 * which kinds have something in them, never a name of an app, a machine or a file.
 */
export const DATA_DISK_THINGS = [
	"apps",
	"machines",
	"docker",
	"drop",
	"other",
] as const;
export const DataDiskThing = z.enum(DATA_DISK_THINGS);
export type DataDiskThing = z.infer<typeof DataDiskThing>;

export const DataDiskPeekResult = z.strictObject({
	/** No partition table and no file system anywhere on the drive: there is nothing to lose. */
	blank: z.boolean(),
	/** Every partition (or the drive itself) with a file system. More than one and no `partition` asked: nothing below is read. */
	partitions: z.array(DriveDevicePath).max(128),
	partition: DriveDevicePath.nullable(),
	fsType: Text.nullable(),
	label: Text.nullable(),
	uuid: Text.nullable(),
	sizeBytes: Bytes.nullable(),
	usedBytes: Bytes.nullable(),
	/** Names in the top folder, cleaned, at most 20. Shown to the owner only: never stored, logged or put in the activity log. */
	entries: z.array(z.string().max(255)).max(DATA_DISK_PEEK_NAMES),
	/** How many names there are besides those. */
	more: z.number().int().nonnegative(),
	/** Nothing of the owner's in the top folder: `lost+found` and neod's own things (`neod`) do not count. */
	empty: z.boolean(),
	/** The disk says it was a data disk of neod. */
	marker: FoundMarker.nullable(),
	/** What is in neod's own folder on it; null when that is not there or has nothing in it, not even an empty folder. */
	neod: z.array(DataDiskThing).max(DATA_DISK_THINGS.length).nullable(),
	/** Null when the files can be kept. */
	cannotKeep: DataDiskKeepProblem.nullable(),
	/** Whether a disk that is erased here is encrypted, which goes by the system alone; null when that could not be told. */
	encrypts: z.boolean().nullable(),
});
export type DataDiskPeekResult = z.infer<typeof DataDiskPeekResult>;

export const DataDiskEraseArgs = z.strictObject({
	driveId: DriveId,
	expect: DriveDigest,
	/** Where the disk goes afterwards: nothing is erased for a place that could not take it. */
	slot: DataSlot,
	/** What the owner was told when they confirmed. A drive with a file system is refused unless this is true. */
	holdsFiles: z.boolean(),
	label: DriveLabel,
});
export type DataDiskEraseArgs = z.infer<typeof DataDiskEraseArgs>;

export const DataDiskEraseResult = z.strictObject({
	partition: DriveDevicePath,
	uuid: DataFsUuid,
	/** The drive as it is now: what the attach that follows is pinned to. */
	driveId: DriveId,
	expect: DriveDigest,
	/** Whether the disk was encrypted: the helper decides it by the system it runs on, the caller cannot ask for either. */
	encrypted: z.boolean(),
	/** It was encrypted, and no copy of its header could be kept. */
	headerMissed: z.boolean(),
});
export type DataDiskEraseResult = z.infer<typeof DataDiskEraseResult>;

export const DataDiskEraseProgress = z.strictObject({
	step: z.enum(["erase", "format"]),
});
export type DataDiskEraseProgress = z.infer<typeof DataDiskEraseProgress>;

export const DataDiskAttachArgs = z.strictObject({
	driveId: DriveId,
	expect: DriveDigest,
	partition: DriveDevicePath,
	uuid: DataFsUuid,
	slot: DataSlot,
	diskId: DataDiskId,
	/** The disk carries the marker of another data disk and the owner wants this neod to take it. */
	takeOver: z.boolean(),
});
export type DataDiskAttachArgs = z.infer<typeof DataDiskAttachArgs>;

export const DataDiskAttachResult = z.strictObject({
	fsType: DataDiskFs,
	removable: z.boolean(),
	encrypted: z.boolean(),
});
export type DataDiskAttachResult = z.infer<typeof DataDiskAttachResult>;

export const DataDiskAttachProgress = z.strictObject({
	step: z.enum(["check-files", "connect", "protect", "folder"]),
});
export type DataDiskAttachProgress = z.infer<typeof DataDiskAttachProgress>;

export const DataDiskSlotArgs = z.strictObject({ slot: DataSlot });
export type DataDiskSlotArgs = z.infer<typeof DataDiskSlotArgs>;

export const DataDiskEjectArgs = z.strictObject({
	slot: DataSlot,
	driveId: DriveId,
	expect: DriveDigest,
});
export type DataDiskEjectArgs = z.infer<typeof DataDiskEjectArgs>;

/**
 * Which file system may be in a disk that goes to a place: the one neod remembers there, or, at a place that is free, none it
 * remembers at another.
 */
export const DataDiskFits = z.union([
	z.strictObject({ only: DataFsUuid }),
	z.strictObject({ not: z.array(DataFsUuid).max(DATA_SLOTS.length) }),
]);
export type DataDiskFits = z.infer<typeof DataDiskFits>;

/**
 * Makes sure this system has a key of its own for an encrypted data disk of an earlier one, and says what is in it. The recovery
 * key is not in here: `sudo neo disks use-again` leaves it where only root can (helper/disk-key-child.ts), and without it a
 * disk this system has no key for is refused. Nothing is changed on a disk that is not a data disk of neod or does not fit.
 */
export const DataDiskUnlockArgs = z.strictObject({
	driveId: DriveId,
	expect: DriveDigest,
	partition: DriveDevicePath,
	slot: DataSlot,
	fits: DataDiskFits,
});
export type DataDiskUnlockArgs = z.infer<typeof DataDiskUnlockArgs>;
export const DataDiskUnlockResult = z.strictObject({
	uuid: DataFsUuid,
	fsType: DataDiskFs,
	marker: FoundMarker.nullable(),
});
export type DataDiskUnlockResult = z.infer<typeof DataDiskUnlockResult>;

/**
 * Writes the unit of a slot again from what neod has stored (`neo disks repair`). Changes no disk; an encrypted one is opened to
 * see that it is the disk neod remembers.
 */
export const DataDiskRestoreArgs = z.strictObject({
	slot: DataSlot,
	uuid: DataFsUuid,
	fsType: DataDiskFs,
	removable: z.boolean(),
	encrypted: z.boolean(),
});
export type DataDiskRestoreArgs = z.infer<typeof DataDiskRestoreArgs>;
export const DataDiskRestoreResult = z.strictObject({
	ok: z.literal(true),
	/** The disk is connected now; false when its unit is written and the mount did not work. */
	mounted: z.boolean(),
});

/**
 * Makes the copy of an encrypted disk's header on this system when it is missing, and puts one on the backup share (null: there is
 * none), encrypted with the disk's own recovery key. The helper writes that as neod's user, into a folder of its own; the older
 * copies of the same disk go.
 */
export const DataDiskHeaderArgs = z.strictObject({
	slot: DataSlot,
	share: MountName.nullable(),
});
export type DataDiskHeaderArgs = z.infer<typeof DataDiskHeaderArgs>;
export const DataDiskHeaderResult = z.strictObject({
	/** There is a copy on this system. */
	here: z.boolean(),
	/** One was put on the share now. */
	shared: z.boolean(),
	/** It was, and an older one could not be removed: that one opens with the keys of its time. */
	olderLeft: z.boolean(),
});
export type DataDiskHeaderResult = z.infer<typeof DataDiskHeaderResult>;

export const DATA_DISK_SUBFOLDERS = ["apps", "drop", "machines"] as const;
/** What the helper says when the new folder of an app's data is there already: the caller takes the next number. */
export const DATA_FOLDER_THERE = "That folder is on the disk already";
/** One part of an app's data, as `StackDataFolder` (`stack-data.ts`) names it; written out here, as that module needs this one. */
const AppDataFolder = z
	.string()
	.regex(
		/^(?:vol|dir)-[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?-[0-9a-f]{8}\.[1-9][0-9]{0,2}$/,
	);
export const DataDiskFolderArgs = z
	.strictObject({
		slot: DataSlot,
		folder: z.enum(DATA_DISK_SUBFOLDERS),
		/**
		 * With `apps`: a new folder for a part of an app's data, `apps/<stack>/<data>`. It must not be there yet (CONFLICT) and is
		 * root's, as Docker makes the folder of a volume. The folder of the stack above it is closed to everybody else.
		 */
		app: z.strictObject({ stack: StackName, data: AppDataFolder }).optional(),
	})
	.refine((v) => v.app === undefined || v.folder === "apps", {
		message: "only the folder of the apps has data of apps",
	});
export type DataDiskFolderArgs = z.infer<typeof DataDiskFolderArgs>;

export const DataDiskStatusArgs = z.strictObject({});

/** What the host says about one slot that has a unit. No file names. */
export const DataDiskSlotStatus = z.strictObject({
	slot: DataSlot,
	uuid: DataFsUuid,
	fsType: DataDiskFs,
	removable: z.boolean(),
	/** systemd's `ActiveState` and `Result` of the mount unit. */
	unit: Text,
	result: Text,
	/** The system connects it by itself: when it starts, and a removable disk also when it is plugged in. Not one that was stopped. */
	comesBack: z.boolean(),
	/** A block device with that file system id is there, for an encrypted disk the device it is in. */
	present: z.boolean(),
	encrypted: z.boolean(),
	/** The disk is encrypted and there, and it is not open. */
	locked: z.boolean(),
	/** The drive it is on, when present. */
	driveId: DriveId.nullable(),
	/** Something is mounted at the slot. */
	mounted: z.boolean(),
	/** What is mounted there is this file system. */
	ours: z.boolean(),
	readOnly: z.boolean(),
	/** The disk id of the marker at the slot, when mounted and readable. */
	markerDiskId: DataDiskId.nullable(),
	/**
	 * The marker could not be read for an error of the disk, so nothing says whether it is this one's. Only there when it is so: during an
	 * update one side can be of a release without it.
	 */
	markerUnread: z.literal(true).optional(),
	/** That marker was written for this place and for the file system the unit names. */
	markerFits: z.boolean(),
	totalBytes: Bytes.nullable(),
	freeBytes: Bytes.nullable(),
});
export type DataDiskSlotStatus = z.infer<typeof DataDiskSlotStatus>;

export const DataDiskStatus = z.strictObject({
	slots: z.array(DataDiskSlotStatus).max(DATA_SLOTS.length),
	/** Places with a unit that neod wrote and can no longer read: taken, and nothing acts on them. */
	unreadable: z.array(DataSlot).max(DATA_SLOTS.length),
});
export type DataDiskStatus = z.infer<typeof DataDiskStatus>;

// ---- what the panel asks of the server (`disk.data.*`) ----

/**
 * How a data disk is now. `ready` and `read-only`: connected. `preparing`: being set up. `stopped`: the owner took it out of
 * use. `missing`: not there. `failed`: there, and not connected. `wrong`: something else is at its place. `errors`: connected, and its
 * file system had an error, so it can neither be read nor written until it is connected anew. `not-set-up`: neod
 * remembers it, but this system has no way to connect it (`neo disks repair`). `not-finished`: its set up was cut off; it
 * can be set up again or taken off. `unreadable`: the unit of its place was changed by hand.
 */
export const DataDiskState = z.enum([
	"ready",
	"read-only",
	"preparing",
	"stopped",
	"missing",
	"failed",
	"wrong",
	"errors",
	"not-set-up",
	"not-finished",
	"unreadable",
]);
export type DataDiskState = z.infer<typeof DataDiskState>;

export const DataDiskOrigin = z.enum(["erased", "kept"]);
export type DataDiskOrigin = z.infer<typeof DataDiskOrigin>;

export const DataDiskView = z.strictObject({
	slot: DataSlot,
	/** neod's own id of the disk: what is said or kept about this disk names it, as another can get its place. */
	diskId: DataDiskId,
	name: DataDiskName,
	path: z.string(),
	state: DataDiskState,
	fsType: DataDiskFs.nullable(),
	/** What is on it cannot be read without this system or its recovery key. */
	encrypted: z.boolean(),
	/** It is there and neod could not open it (only an encrypted disk can be this). */
	locked: z.boolean(),
	/**
	 * The copies of its header neod knows of, on this system and on the backup share that is set up now: without one a damaged
	 * header loses the disk. Null for a disk that is not encrypted.
	 */
	headerCopies: z
		.strictObject({ here: z.boolean(), share: z.boolean() })
		.nullable(),
	/**
	 * Whether the owner said that the recovery key is written down. The key itself is only ever shown in the terminal
	 * (`recoveryKeyCommand`). Null for a disk that is not encrypted.
	 */
	recoveryKey: z
		.strictObject({ confirmedAt: z.number().int().nonnegative().nullable() })
		.nullable(),
	/** The set up that runs for it now (`disk.attach`). */
	jobId: z.string().nullable(),
	/** It is there and being connected now; its file system may be looked through first, which can take minutes. */
	connecting: z.boolean(),
	removable: z.boolean(),
	/** The system connects it by itself when it is there; false for one the owner stopped. */
	comesBack: z.boolean(),
	/** The drive it is on now; null when it is not there. */
	driveId: DriveId.nullable(),
	totalBytes: Bytes.nullable(),
	freeBytes: Bytes.nullable(),
	/** Epoch milliseconds neod last saw it connected. */
	lastMountedAt: z.number().int().nonnegative().nullable(),
});
export type DataDiskView = z.infer<typeof DataDiskView>;

export const DataDiskList = z.strictObject({
	disks: z.array(DataDiskView).max(DATA_SLOTS.length),
	/**
	 * Places the system still connects a disk at that neod does not remember: a set up that was cut off, or a database that
	 * lost them. `takeBack`: neod may take the disk there back into its list, on the owner's word.
	 */
	leftovers: z
		.array(z.strictObject({ slot: DataSlot, takeBack: z.boolean() }))
		.max(DATA_SLOTS.length),
	/** Places neod does not remember whose unit it cannot read. */
	unreadable: z.array(DataSlot).max(DATA_SLOTS.length),
});
export type DataDiskList = z.infer<typeof DataDiskList>;

const attachDrive = {
	driveId: DriveId,
	expect: DriveDigest,
	name: DataDiskName,
};

/** `disk.data.attach`: erase the drive first, or keep the files of one partition. */
export const DataDiskAttachInput = z.discriminatedUnion("mode", [
	z.strictObject({
		...attachDrive,
		mode: z.literal("erase"),
		/** The phrase the owner typed (`erasePhrase`). */
		confirm: z.string().max(64),
	}),
	z.strictObject({
		...attachDrive,
		mode: z.literal("keep"),
		partition: DriveDevicePath,
		takeOver: z.boolean(),
	}),
]);
export type DataDiskAttachInput = z.infer<typeof DataDiskAttachInput>;

export const DataDiskRenameInput = z.strictObject({
	slot: DataSlot,
	name: DataDiskName,
});
export type DataDiskRenameInput = z.infer<typeof DataDiskRenameInput>;

/** `disk.data.recoveryKey`: the owner wrote the recovery key down, or takes that back. The key is never part of it. */
export const DataDiskKeyInput = z.strictObject({
	slot: DataSlot,
	diskId: DataDiskId,
	written: z.boolean(),
});
export type DataDiskKeyInput = z.infer<typeof DataDiskKeyInput>;

/** Something of neod that keeps things on a data disk, for a line with a link. */
export const DataDiskUser = z.strictObject({
	kind: z.enum(["machine", "app", "docker", "drop"]),
	/** As the owner knows it; an app that is a stack is `stack <name>`. */
	name: z.string(),
	/** It uses the disk now, so the disk cannot be stopped; false for one that is off and still has its things there. */
	now: z.boolean(),
});
export type DataDiskUser = z.infer<typeof DataDiskUser>;
export const DataDiskUses = z
	.array(z.strictObject({ slot: DataSlot, users: z.array(DataDiskUser) }))
	.max(DATA_SLOTS.length);
export type DataDiskUses = z.infer<typeof DataDiskUses>;

const RECOVERY_KEY = /(?:[A-Z2-7]{7}[\s-]?){7}[A-Z2-7]{7}/gi;
/** `text` without a recovery key (8 groups of 7 characters, also written without the dashes) that slipped into it. */
export const withoutRecoveryKey = (text: string): string =>
	text.replace(RECOVERY_KEY, "(a recovery key)");

// What the owner types on the server itself: keys never pass the panel.
export const recoveryKeyCommand = (slot: DataSlot): string =>
	`sudo neo disks recovery-key ${slot}`;
export const headerBackupCommand = (slot: DataSlot): string =>
	`sudo neo disks header-backup ${slot}`;
/** Without `--yes`: it names what still has its things there, and takes the disk off the list when that is nothing. */
export const forgetDiskCommand = (slot: DataSlot): string =>
	`sudo neo disks forget ${slot}`;
export const diskAgainCommand = (slot: DataSlot, partition: string): string =>
	`sudo neo disks use-again ${slot} ${partition}`;
