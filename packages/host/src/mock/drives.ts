import {
	DRIVE_CHANGED_MESSAGE,
	type Drive,
	type DriveList,
	type DrivePartition,
	driveLayoutDigest,
	NeoError,
	partitionFit,
	type SystemMoveEraseArgs,
	type SystemMoveErasePlan,
	type SystemMoveEraseProgress,
	type SystemMoveEraseResult,
	type SystemMoveInfo,
} from "@neo/shared";

// What the mock helper answers to `disk.drives`: a believable small server, the same every time. A system NVMe, a data SATA disk
// with LVM that holds the disks of the machines, an unused SATA disk and, when the mock flag `NEO_MOCK_DRIVES=usb` is set, a USB
// stick that is plugged in (and with `data` a blank USB disk, to try the data disk flow). `changeable` and `lockedReason` are what the real helper's rule (`eligibility`) gives for these drives;
// a test in apps/server checks that the two agree.

import {
	createMockDataDisks,
	type MockDataDisks,
	type MockDataDiskTroubles,
} from "./data-disks.js";

const GIB = 1000 ** 3;
const MIB = 2 ** 20;

const part = (
	over: Partial<DrivePartition> & Pick<DrivePartition, "path" | "number">,
): DrivePartition => ({
	start: 1 * MIB,
	sizeBytes: 0,
	fsType: null,
	label: null,
	uuid: null,
	mountpoints: [],
	usedBytes: null,
	use: [],
	...over,
});

const NVME: Drive = {
	id: "wwn-eui.0025385b21412345",
	path: "/dev/nvme0n1",
	model: "Samsung SSD 970 EVO Plus 500GB",
	vendor: null,
	serial: "S4EVNX0N123456A",
	bus: "nvme",
	sizeBytes: 500 * GIB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "5f3c1a2e-7a40-4d0b-9a4c-0000000000a1",
	partitions: [
		part({
			path: "/dev/nvme0n1p1",
			number: 1,
			start: 1 * MIB,
			sizeBytes: 512 * MIB,
			fsType: "vfat",
			label: "EFI",
			uuid: "7A3B-91C4",
			mountpoints: ["/boot/efi"],
			usedBytes: 6 * MIB,
			use: ["system", "mounted"],
		}),
		part({
			path: "/dev/nvme0n1p2",
			number: 2,
			start: 513 * MIB,
			sizeBytes: 460 * GIB,
			fsType: "ext4",
			uuid: "0c8d2d52-3e57-4f3f-9d7b-5a4c1f9a1001",
			mountpoints: ["/"],
			usedBytes: 118 * GIB,
			use: ["system", "mounted"],
		}),
		part({
			path: "/dev/nvme0n1p3",
			number: 3,
			start: 460 * GIB + 513 * MIB,
			sizeBytes: 8 * GIB,
			fsType: "swap",
			uuid: "5b1e8f10-6b0c-4c63-9e31-77a2f1c3b002",
			use: ["swap"],
		}),
	],
	use: ["system", "mounted", "swap"],
	changeable: false,
	lockedReason: "Holds the system",
};

const SATA_DATA: Drive = {
	id: "WDC_WD20EFRX-WD-WCC4M0123456-2000398934016",
	path: "/dev/sda",
	model: "WDC WD20EFRX-68EUZN0",
	vendor: "ATA",
	serial: "WD-WCC4M0123456",
	bus: "sata",
	sizeBytes: 2000 * GIB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "5f3c1a2e-7a40-4d0b-9a4c-0000000000a2",
	partitions: [
		part({
			path: "/dev/sda1",
			number: 1,
			start: 1 * MIB,
			sizeBytes: 2000 * GIB - 2 * MIB,
			fsType: "LVM2_member",
			uuid: "dS0aGh-4nPq-0xYz-1b2C-3dEf-4gHi-5jKl6M",
			mountpoints: ["/var/lib/libvirt/images/neo-vms"],
			usedBytes: 700 * GIB,
			use: ["vm-pool", "mounted", "lvm"],
		}),
	],
	use: ["vm-pool", "mounted", "lvm"],
	changeable: false,
	lockedReason: "Holds the disks of the machines",
};

const SATA_SPARE: Drive = {
	id: "ST4000VN006-3CW104-ZW60A1B2-4000787030016",
	path: "/dev/sdb",
	model: "ST4000VN006-3CW104",
	vendor: "ATA",
	serial: "ZW60A1B2",
	bus: "sata",
	sizeBytes: 4000 * GIB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "5f3c1a2e-7a40-4d0b-9a4c-0000000000a3",
	partitions: [
		part({
			path: "/dev/sdb1",
			number: 1,
			start: 1 * MIB,
			sizeBytes: 4000 * GIB - 2 * MIB,
			fsType: "ext4",
			label: "old-backups",
			uuid: "e4b6c1a0-5d2e-4a52-8f0b-2c9d3a7e1003",
		}),
	],
	use: [],
	changeable: true,
	lockedReason: null,
};

const USB_STICK: Drive = {
	id: "SanDisk_Ultra_Fit-4C530001231221108292-31914983424",
	path: "/dev/sdc",
	model: "Ultra Fit",
	vendor: "SanDisk",
	serial: "4C530001231221108292",
	bus: "usb",
	sizeBytes: 32 * GIB,
	removable: true,
	readOnly: false,
	table: "dos",
	tableId: "c0ffee01",
	partitions: [
		part({
			path: "/dev/sdc1",
			number: 1,
			start: 1 * MIB,
			sizeBytes: 32 * GIB - 1 * MIB,
			fsType: "exfat",
			label: "TRAVEL",
			uuid: "5E2A-1B7C",
		}),
	],
	use: [],
	changeable: true,
	lockedReason: null,
};

/** A new, blank USB disk (the flag `data`): what "Use this disk" offers to prepare. */
const USB_BLANK: Drive = {
	id: "Samsung_PSSD_T7-S6WJNS0T123456-1000204886016",
	path: "/dev/sdd",
	model: "PSSD T7",
	vendor: "Samsung",
	serial: "S6WJNS0T123456",
	bus: "usb",
	sizeBytes: 1000 * GIB,
	removable: true,
	readOnly: false,
	table: null,
	tableId: null,
	partitions: [],
	use: [],
	changeable: true,
	lockedReason: null,
};

// ---- a system move (install/tools/system-move/) --------------------------------------------------------------------------------
//
// The mock flag `NEO_MOCK_SYSTEM_MOVE` puts a second internal disk and the record of a move into the mock host:
//   `source-preparing`  the system still runs from the NVMe; a new disk is being prepared (the record says role source, copied)
//   `target-kept-due`   the system runs from the NVMe (the new disk); the old system disk is plugged in, its keep period is over:
//                       it can be erased (`system-move.erase-old` of the mock wipes it in a few steps)
//   `target-erase-stopped`  as `target-kept-due`, but an erase was started and stopped: the old disk has no partition table and no
//                       partitions any more, the record says the erase was started, and it can be erased again
// Disk identities are serial and table id, as in the record of the real host.

export type MockSystemMoveMode =
	"none" | "source-preparing" | "target-kept-due" | "target-erase-stopped";

export function mockSystemMoveMode(
	env: string | undefined,
): MockSystemMoveMode {
	const flag = (env ?? "").trim();
	return flag === "source-preparing" ||
		flag === "target-kept-due" ||
		flag === "target-erase-stopped"
		? flag
		: "none";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The disk the system moved to in `source-preparing`: a bigger NVMe, with the three partitions `move.sh` makes. */
const NEW_SYSTEM_DISK: Drive = {
	id: "wwn-eui.0025385b21499999",
	path: "/dev/nvme1n1",
	model: "Samsung SSD 990 PRO 1TB",
	vendor: null,
	serial: "NEOMOVE000002",
	bus: "nvme",
	sizeBytes: 1000 * GIB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "5f3c1a2e-7a40-4d0b-9a4c-0000000000b2",
	partitions: [
		part({
			path: "/dev/nvme1n1p1",
			number: 1,
			start: 1 * MIB,
			sizeBytes: 1 * GIB,
			fsType: "vfat",
			label: "EFI",
			uuid: "7A3B-91C5",
		}),
		part({
			path: "/dev/nvme1n1p2",
			number: 2,
			start: 1025 * MIB,
			sizeBytes: 2 * GIB,
			fsType: "ext4",
			label: "boot",
			uuid: "0c8d2d52-3e57-4f3f-9d7b-5a4c1f9a2002",
		}),
		part({
			path: "/dev/nvme1n1p3",
			number: 3,
			start: 3 * GIB + 1 * MIB,
			sizeBytes: 900 * GIB,
			fsType: "crypto_LUKS",
			uuid: "0c8d2d52-3e57-4f3f-9d7b-5a4c1f9a2003",
		}),
	],
	use: ["move-target"],
	changeable: false,
	lockedReason: "Being prepared as the new system disk",
};

/** The old system disk in `target-kept-due`: a small SATA SSD with the layout of the old install. */
const OLD_SYSTEM_DISK: Drive = {
	id: "MOCK-M.2_SSD-NEOSSD000001-512110190592",
	path: "/dev/sdd",
	model: "Mock M.2 SSD 512GB",
	vendor: "ATA",
	serial: "NEOSSD000001",
	bus: "sata",
	sizeBytes: 512 * GIB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "5f3c1a2e-7a40-4d0b-9a4c-0000000000b1",
	partitions: [
		part({
			path: "/dev/sdd1",
			number: 1,
			start: 1 * MIB,
			sizeBytes: 512 * MIB,
			fsType: "vfat",
			label: "EFI",
			uuid: "7A3B-91C6",
		}),
		part({
			path: "/dev/sdd2",
			number: 2,
			start: 513 * MIB,
			sizeBytes: 480 * GIB,
			fsType: "ext4",
			uuid: "0c8d2d52-3e57-4f3f-9d7b-5a4c1f9a3002",
		}),
	],
	use: ["old-system"],
	changeable: false,
	lockedReason: null,
};

/** The old system disk of `target-erase-stopped`: the same disk, the stopped erase removed its partition table. */
const ERASE_STOPPED_DISK: Drive = {
	...OLD_SYSTEM_DISK,
	table: null,
	tableId: null,
	partitions: [],
};

const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The one drive of the second box of the mock host: its system disk. */
const SECOND_NVME: Drive = {
	id: "wwn-eui.002538c100000002",
	path: "/dev/nvme0n1",
	model: "Samsung SSD 980 PRO 1TB",
	vendor: null,
	serial: "S5MOCK0000000002",
	bus: "nvme",
	sizeBytes: 1000 * GIB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "5f3c1a2e-7a40-4d0b-9a4c-0000000000b1",
	partitions: [
		part({
			path: "/dev/nvme0n1p1",
			number: 1,
			start: 1 * MIB,
			sizeBytes: 512 * MIB,
			fsType: "vfat",
			label: "EFI",
			uuid: "3C1D-77A0",
			mountpoints: ["/boot/efi"],
			usedBytes: 6 * MIB,
			use: ["system", "mounted"],
		}),
		part({
			path: "/dev/nvme0n1p2",
			number: 2,
			start: 513 * MIB,
			sizeBytes: 1000 * GIB - 513 * MIB,
			fsType: "ext4",
			uuid: "9d2e4f10-1a77-4c02-9b1d-6c3a5b8e2001",
			mountpoints: ["/"],
			usedBytes: 188 * GIB,
			use: ["system", "mounted"],
		}),
	],
	use: ["system", "mounted"],
	changeable: false,
	lockedReason: "Holds the system",
};

/** The ids of the mock host's drives, for what is scripted about them (`disk-use.ts`). */
export const MOCK_DRIVE_IDS = {
	system: NVME.id,
	data: SATA_DATA.id,
	spare: SATA_SPARE.id,
	usb: USB_STICK.id,
	second: SECOND_NVME.id,
} as const;

/** True when the mock flag asks for the USB stick:`NEO_MOCK_DRIVES=usb` (a comma list of flags; this one reads `usb`). */
export function mockDrivesFlag(env: string | undefined): boolean {
	return (env ?? "")
		.split(",")
		.map((s) => s.trim())
		.includes("usb");
}

/** True with the flag `data`: a blank USB disk is plugged in as well, to try the data disk flow on. */
export function mockBlankDiskFlag(env: string | undefined): boolean {
	return (env ?? "")
		.split(",")
		.map((s) => s.trim())
		.includes("data");
}

/** True with the flag `encrypted`: the system of the mock host is encrypted, so a disk it erases is too. */
export function mockEncryptedFlag(env: string | undefined): boolean {
	return (env ?? "")
		.split(",")
		.map((s) => s.trim())
		.includes("encrypted");
}

/** The file systems of the mock host: all three, or ext4 only with the flag `ext4only` (a host where exfatprogs and dosfstools are missing). */
export function mockDriveFormats(
	env: string | undefined,
): ("ext4" | "exfat" | "vfat")[] {
	const flags = (env ?? "").split(",").map((s) => s.trim());
	return flags.includes("ext4only") ? ["ext4"] : ["ext4", "exfat", "vfat"];
}

/** The drives of the mock host; a fresh copy every call. */
export function mockDrives(opts: {
	usb: boolean;
	at: number;
	secondBox?: boolean;
}): DriveList {
	const drives = opts.secondBox
		? [SECOND_NVME]
		: [NVME, SATA_DATA, SATA_SPARE, ...(opts.usb ? [USB_STICK] : [])];
	return { drives: structuredClone(drives), at: opts.at };
}

// ---- the operations (D2) -----------------------------------------------------------------------------------------------------
//
// The mock host's drives are not frozen: mount, unmount, eject, format and partition change them, so the click dummy and the e2e
// specs can walk through the flows. The rules are the real helper's, simplified: only a removable drive is mounted, only a
// changeable one (nothing mounted, nothing in use, not the system's) is formatted or partitioned, and a refusal carries the
// reason the page showed. Nothing here touches a real device.

const MEDIA_ROOT = "/media/neo";
/** What stays locked whatever is mounted: the mock's system disk and the disk that holds the machines. */
const BASE_LOCK: Readonly<Record<string, string>> = {
	[NVME.id]: "Holds the system",
	[SATA_DATA.id]: "Holds the disks of the machines",
	[SECOND_NVME.id]: "Holds the system",
};
// The mock's old disk is a SATA one: the real helper asks none of its firmware and says why.
const MOCK_ERASE_NOTE =
	"Neod does not use a SATA drive's own secure erase: cut off, it leaves the drive locked.";
const MOCK_ERASE_METHODS: SystemMoveErasePlan["methods"] = [
	"blkdiscard-secure",
	"blkdiscard-zero",
	"zero-fill",
];
const MOUNTABLE_FS = new Set([
	"ext4",
	"ext3",
	"ext2",
	"exfat",
	"vfat",
	"xfs",
	"btrfs",
]);

export interface MockDriveHostOptions {
	usb: boolean;
	/** A blank USB disk as well (`NEO_MOCK_DRIVES=data`). */
	blankDisk?: boolean;
	/** How long each step of a mock data disk job takes (default 300 ms). */
	dataStepMs?: number;
	/** What is wrong with the data disks now (`NEO_MOCK_DATA_DISKS`). */
	dataTroubles?: () => MockDataDiskTroubles;
	/** The system is encrypted (`NEO_MOCK_DRIVES=encrypted`). */
	encrypted?: boolean;
	/** A system move in the mock host (`NEO_MOCK_SYSTEM_MOVE`): a second internal disk and a record. Default: none. */
	systemMove?: MockSystemMoveMode;
	/** The clock the keep period is counted from (default: the real one). */
	now?: () => number;
	/** How long each step of the mock erase takes (default 400 ms), so the page can show its progress. */
	eraseStepMs?: number;
	/** The second box's drives instead of this box's. A system move is this box's alone. */
	secondBox?: boolean | undefined;
	/** Which file systems the mock host can make (default: all three; `ext4` only for the "tools missing" case). */
	formats?: ("ext4" | "exfat" | "vfat")[];
	/** Where the mock makes a mount's folder (the file browser's tree); default: no folder is made. */
	mediaRoot?: string;
	/** Makes (`mkdirSync`) and removes (`rmSync`) the folder; injected so this file stays free of `node:fs`. */
	makeFolder?: (path: string) => void;
	removeFolder?: (path: string) => void;
}

export interface MockDriveHost {
	/** The data disks on these drives (`datadisk.*`). */
	data: MockDataDisks;
	list(at: number): DriveList;
	mount(args: { partition: string; driveId: string; expect: string }): {
		mountPoint: string;
	};
	unmount(args: { partition: string; driveId: string; expect: string }): {
		ok: true;
	};
	eject(args: { driveId: string; expect: string }): { poweredOff: boolean };
	format(args: {
		target: string;
		driveId: string;
		expect: string;
		fs: "ext4" | "exfat" | "vfat";
		label: string;
	}): { ok: true };
	erasePlan(args: SystemMoveEraseArgs): SystemMoveErasePlan;
	eraseOld(
		args: SystemMoveEraseArgs,
		ctx?: {
			signal?: AbortSignal;
			onProgress?: (p: SystemMoveEraseProgress) => void;
		},
	): Promise<SystemMoveEraseResult>;
	partition(args: {
		driveId: string;
		expect: string;
		table: "gpt";
		parts: {
			sizeBytes: number | "rest";
			fs: "ext4" | "exfat" | "vfat";
			label: string;
		}[];
	}): {
		partitions: {
			path: string;
			sizeBytes: number;
			fs: "ext4" | "exfat" | "vfat";
			label: string;
		}[];
	};
}

const mountName = (label: string | null, uuid: string | null, path: string) =>
	(label ?? uuid ?? path.replace(/^\/dev\//, ""))
		.replace(/[^A-Za-z0-9._-]+/g, "_")
		.replace(/^[._-]+/, "")
		.slice(0, 32) || "drive";

export function createMockDriveHost(opts: MockDriveHostOptions): MockDriveHost {
	const moveMode = opts.secondBox ? "none" : (opts.systemMove ?? "none");
	const clock = opts.now ?? Date.now;
	const keepUntil = clock() - DAY_MS;
	// the old system disk of the two `target-` modes; after a stopped erase it has lost its table and its partitions
	const oldKept =
		moveMode === "target-kept-due"
			? OLD_SYSTEM_DISK
			: moveMode === "target-erase-stopped"
				? ERASE_STOPPED_DISK
				: null;
	const drives: Drive[] = structuredClone(
		opts.secondBox
			? [SECOND_NVME]
			: [
					NVME,
					SATA_DATA,
					SATA_SPARE,
					...(opts.usb ? [USB_STICK] : []),
					...(opts.blankDisk ? [USB_BLANK] : []),
					...(moveMode === "source-preparing" ? [NEW_SYSTEM_DISK] : []),
					...(oldKept ? [oldKept] : []),
				],
	);
	const baseLock: Record<string, string> = { ...BASE_LOCK };
	if (moveMode === "source-preparing")
		baseLock[NEW_SYSTEM_DISK.id] = "Being prepared as the new system disk";
	if (oldKept)
		baseLock[OLD_SYSTEM_DISK.id] =
			`The old system disk: the way back until ${dateOf(keepUntil)}`;
	let move: SystemMoveInfo | null =
		moveMode === "source-preparing"
			? {
					role: "source",
					state: "copied",
					mode: "encrypted",
					keepUntil: null,
					oldDriveId: NVME.id,
					newDriveId: NEW_SYSTEM_DISK.id,
					canErase: false,
					broken: false,
					method: null,
				}
			: oldKept
				? {
						role: "target",
						state: "kept",
						mode: "encrypted",
						keepUntil,
						oldDriveId: OLD_SYSTEM_DISK.id,
						newDriveId: NVME.id,
						canErase: true,
						broken: false,
						method: null,
					}
				: null;
	const root = opts.mediaRoot ?? MEDIA_ROOT;
	let uuidSeq = 0;
	const newUuid = (): string => {
		uuidSeq += 1;
		return `mock-0000-${uuidSeq.toString(16).padStart(4, "0")}`;
	};

	/** What the page would show for the drive now: its uses and its lock follow its mounts. */
	const refresh = (d: Drive): void => {
		const mounted = d.partitions.some((p) => p.mountpoints.length > 0);
		for (const p of d.partitions) {
			const keep = p.use.filter((u) => u !== "mounted");
			p.use = p.mountpoints.length > 0 ? [...keep, "mounted"] : keep;
		}
		const base = d.use.filter((u) => u !== "mounted");
		d.use = mounted ? [...base, "mounted"] : base;
		const first = d.partitions.flatMap((p) => p.mountpoints)[0];
		const lock =
			baseLock[d.id] ?? (first ? `A partition is mounted at ${first}` : null);
		d.changeable = lock === null;
		d.lockedReason = lock;
	};

	const find = (driveId: string, expect: string): Drive => {
		const d = drives.find((x) => x.id === driveId);
		if (!d)
			throw new NeoError(
				"NOT_FOUND",
				"That drive is not there any more. Look at the list again.",
			);
		// Like the real helper: the medium must be the one the page showed.
		if (driveLayoutDigest(d) !== expect)
			throw new NeoError("CONFLICT", DRIVE_CHANGED_MESSAGE);
		return d;
	};
	const partOf = (d: Drive, path: string): DrivePartition => {
		const p = d.partitions.find((x) => x.path === path);
		if (!p)
			throw new NeoError("INVALID", "That partition is not on that drive");
		return p;
	};
	const neoMount = (m: string) => m.startsWith(`${root}/`);
	/** Removable and nothing locks it but neo's own mounts. */
	const requireHandleable = (d: Drive): void => {
		if (!d.removable)
			throw new NeoError(
				"CONFLICT",
				"Only a removable drive can be mounted here",
			);
		if (
			baseLock[d.id] ||
			d.partitions.some((p) => p.mountpoints.some((m) => !neoMount(m)))
		)
			throw new NeoError(
				"CONFLICT",
				d.lockedReason ?? "This drive cannot be changed",
			);
	};
	const requireChangeable = (d: Drive): void => {
		if (!d.changeable)
			throw new NeoError(
				"CONFLICT",
				d.lockedReason ?? "This drive cannot be changed",
			);
	};
	const unmountPart = (p: DrivePartition): void => {
		for (const m of p.mountpoints) opts.removeFolder?.(m);
		p.mountpoints = [];
		p.usedBytes = null;
	};
	const requireFs = (fs: string): void => {
		if (!(opts.formats ?? ["ext4", "exfat", "vfat"]).includes(fs as "ext4"))
			throw new NeoError(
				"UNAVAILABLE",
				fs === "exfat"
					? "exFAT is not installed on this host (package exfatprogs)"
					: "FAT32 is not installed on this host (package dosfstools)",
			);
	};

	/** The refusals of the real helper, in the same words: the record, the date, the identity. */
	const eraseCheck = (args: SystemMoveEraseArgs): Drive => {
		if (move === null)
			throw new NeoError("CONFLICT", "No system move is recorded on this host");
		if (move.role !== "target")
			throw new NeoError(
				"CONFLICT",
				"This host still runs from the old system disk",
			);
		if (move.state === "erased")
			throw new NeoError("CONFLICT", "The old system disk was erased already");
		if (move.state !== "kept" || !move.canErase)
			throw new NeoError(
				"CONFLICT",
				"The move is not finished: the old disk is the way back",
			);
		const d = drives.find((x) => x.id === args.driveId);
		if (!d)
			throw new NeoError(
				"NOT_FOUND",
				"That drive is not there any more. Look at the list again.",
			);
		if (
			d.id !== move.oldDriveId ||
			d.serial !== args.serial ||
			(d.tableId ?? "") !== args.tableId
		)
			throw new NeoError(
				"CONFLICT",
				"That is not the old system disk of the move",
			);
		return d;
	};

	for (const d of drives) refresh(d);

	const data = createMockDataDisks(
		{
			drives: () => drives,
			find,
			refresh,
			lock: (driveId, reason) => {
				const base = BASE_LOCK[driveId];
				if (reason === null) {
					if (base === undefined) delete baseLock[driveId];
					else baseLock[driveId] = base;
				} else baseLock[driveId] = reason;
			},
		},
		{
			stepMs: opts.dataStepMs ?? 300,
			encrypted: opts.encrypted === true,
			...(opts.dataTroubles ? { troubles: opts.dataTroubles } : {}),
		},
	);

	return {
		data,
		list(at) {
			return {
				drives: structuredClone(drives),
				at,
				formats: opts.formats ?? ["ext4", "exfat", "vfat"],
				...(move ? { systemMove: structuredClone(move) } : {}),
			};
		},
		mount({ partition, driveId, expect }) {
			const d = find(driveId, expect);
			requireHandleable(d);
			const p = partOf(d, partition);
			if (p.mountpoints.length > 0)
				throw new NeoError("CONFLICT", "That partition is already mounted");
			if (!p.fsType)
				throw new NeoError(
					"INVALID",
					"There is no file system on that partition",
				);
			if (!MOUNTABLE_FS.has(p.fsType))
				throw new NeoError(
					"INVALID",
					`neod cannot mount a ${p.fsType} file system`,
				);
			const taken = new Set(
				drives.flatMap((x) => x.partitions.flatMap((y) => y.mountpoints)),
			);
			const base = mountName(p.label, p.uuid, p.path);
			let name = base;
			for (let n = 2; taken.has(`${root}/${name}`); n += 1)
				name = `${base}-${n}`;
			const mountPoint = `${root}/${name}`;
			opts.makeFolder?.(mountPoint);
			p.mountpoints = [mountPoint];
			p.usedBytes = Math.round(p.sizeBytes * 0.18);
			refresh(d);
			return { mountPoint };
		},
		unmount({ partition, driveId, expect }) {
			const d = find(driveId, expect);
			requireHandleable(d);
			const p = partOf(d, partition);
			if (p.mountpoints.length === 0)
				throw new NeoError("INVALID", "neod did not mount that partition");
			unmountPart(p);
			refresh(d);
			return { ok: true };
		},
		eject({ driveId, expect }) {
			const d = find(driveId, expect);
			requireHandleable(d);
			for (const p of d.partitions) unmountPart(p);
			drives.splice(drives.indexOf(d), 1);
			return { poweredOff: true };
		},
		format({ target, driveId, expect, fs, label }) {
			const d = find(driveId, expect);
			requireChangeable(d);
			requireFs(fs);
			const meta = {
				fsType: fs,
				label:
					label === "" ? null : fs === "vfat" ? label.toUpperCase() : label,
				uuid: newUuid(),
				usedBytes: null,
			};
			if (target === d.path) {
				d.table = null;
				d.tableId = null;
				d.partitions = [
					{
						path: d.path,
						number: 0,
						start: 0,
						sizeBytes: d.sizeBytes,
						mountpoints: [],
						use: [],
						...meta,
					},
				];
			} else {
				Object.assign(partOf(d, target), meta);
			}
			refresh(d);
			return { ok: true };
		},
		erasePlan(args) {
			eraseCheck(args);
			return { methods: MOCK_ERASE_METHODS, note: MOCK_ERASE_NOTE };
		},
		async eraseOld(args, ctx) {
			const d = eraseCheck(args);
			const report = (step: string, bytes: number): void =>
				ctx?.onProgress?.({ step, bytes, total: d.sizeBytes });
			report(
				"Trying: a discard with zeros: remapped blocks may keep old data",
				0,
			);
			for (let i = 1; i <= 3; i += 1) {
				await new Promise((resolve) =>
					setTimeout(resolve, opts.eraseStepMs ?? 400),
				);
				if (ctx?.signal?.aborted) {
					// Like the real one: the first step has removed the partition table; the disk stays the old system disk and can be
					// erased again (the record says an erase was started).
					d.table = null;
					d.tableId = null;
					d.partitions = [];
					refresh(d);
					throw new NeoError(
						"CONFLICT",
						"The erase was stopped. Run it again.",
					);
				}
				report("Erasing", Math.floor((d.sizeBytes * i) / 4));
			}
			d.table = null;
			d.tableId = null;
			d.partitions = [];
			d.use = [];
			delete baseLock[d.id];
			refresh(d);
			move = {
				...(move as SystemMoveInfo),
				state: "erased",
				canErase: false,
				method: "blkdiscard-zero",
			};
			return {
				ok: true,
				method: "blkdiscard-zero",
				note: "Erased with a discard with zeros: remapped blocks may keep old data.",
			};
		},
		partition({ driveId, expect, parts }) {
			const d = find(driveId, expect);
			requireChangeable(d);
			for (const spec of parts) requireFs(spec.fs);
			const fit = partitionFit(d.sizeBytes, parts);
			if (!fit.ok) throw new NeoError("INVALID", fit.reason);
			const base = /\d$/.test(d.path) ? `${d.path}p` : d.path;
			let start = MIB;
			d.table = "gpt";
			d.tableId = newUuid();
			d.partitions = parts.map((spec, i) => {
				const size = fit.sizes[i] ?? 0;
				const out: DrivePartition = {
					path: `${base}${i + 1}`,
					number: i + 1,
					start,
					sizeBytes: size,
					fsType: spec.fs,
					label:
						spec.label === ""
							? null
							: spec.fs === "vfat"
								? spec.label.toUpperCase()
								: spec.label,
					uuid: newUuid(),
					mountpoints: [],
					usedBytes: null,
					use: [],
				};
				start += size;
				return out;
			});
			refresh(d);
			return {
				partitions: d.partitions.map((p, i) => ({
					path: p.path,
					sizeBytes: p.sizeBytes,
					fs: (parts[i] as { fs: "ext4" | "exfat" | "vfat" }).fs,
					label: parts[i]?.label ?? "",
				})),
			};
		},
	};
}
