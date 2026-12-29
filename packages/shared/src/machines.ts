import { z } from "zod";
import { Color } from "./colors.js";
import {
	DATA_DISK_FOLDER,
	DATA_SLOTS,
	DataSlot,
	dataDiskPath,
} from "./data-disks.js";
import { FirstStart, FirstStartInput } from "./first-start.js";
import { BoxId, ResourceName } from "./ids.js";
import {
	CONTROL_MESSAGE,
	DisplayName,
	EpochMs,
	noControl,
} from "./terminal.js";

const count = z.number().int().nonnegative();

/** The name of a machine that exists: lowercase letters, digits and dashes (a subset of `ResourceName`). */
export const ExistingMachineName = z
	.string()
	.min(2)
	.max(40)
	.regex(/^[a-z0-9][a-z0-9-]*$/)
	// The terminal target `host` is this computer; a machine of that name would be listed beside it and open sessions on it.
	.refine((value) => value !== "host", { message: "'host' is reserved" });

/**
 * What neo creates. `neo-backup-<id>-<target>.qcow2` is the name of a backup's scratch volume, so a NEW machine may not
 * start like that; a machine made before the rule keeps working under its name (`ExistingMachineName`).
 */
export const MachineName = ExistingMachineName.refine(
	(value) => !value.startsWith("neo-backup-"),
	{ message: "'neo-backup-' is reserved for backup scratch volumes" },
)
	// The id of a saved server is a terminal target too, and would win over a machine of that name.
	.refine((value) => !/^srv-[0-9a-f]{8}$/.test(value), {
		message: "'srv-' with 8 of 0-9 and a-f is reserved for saved servers",
	});
export type MachineName = z.infer<typeof MachineName>;

/** Any existing libvirt domain, also ones made with plain virsh. Never starts with `-`. */
export const DomainName = z
	.string()
	.min(1)
	.max(200)
	.refine(noControl, CONTROL_MESSAGE)
	.refine((value) => !value.includes("/"), { message: "must not contain '/'" })
	.refine((value) => !value.startsWith("-"), {
		message: "must not start with '-'",
	})
	.refine((value) => value !== "." && value !== "..", {
		message: "must not be '.' or '..'",
	});
export type DomainName = z.infer<typeof DomainName>;

export const MachineUuid = z.uuid();
export type MachineUuid = z.infer<typeof MachineUuid>;

export const MachineState = z.enum([
	"running",
	"paused",
	"stopped",
	"stopping",
	"crashed",
	"suspended",
]);
export type MachineState = z.infer<typeof MachineState>;

export const PausedReason = z.enum(["user", "ioerror", "other"]);
export type PausedReason = z.infer<typeof PausedReason>;

export const PowerAction = z.enum([
	"start",
	"shutdown",
	"forceOff",
	"reboot",
	"pause",
	"resume",
]);
export type PowerAction = z.infer<typeof PowerAction>;

export const OffReason = z.enum(["failed", "crashed"]);
export type OffReason = z.infer<typeof OffReason>;

export const MachineOp = z.enum([
	...PowerAction.options,
	"create",
	"delete",
	"hardware",
	"disk",
	"cdrom",
	"snapshot",
	"revert",
	"export",
	"rename",
	"backup",
	"restore",
	"move",
]);
export type MachineOp = z.infer<typeof MachineOp>;

export const Preset = z.enum(["linux", "windows11", "other"]);
export type Preset = z.infer<typeof Preset>;

export const OsFamily = z.enum(["linux", "windows", "other"]);
export type OsFamily = z.infer<typeof OsFamily>;

export const Firmware = z.enum(["bios", "uefi", "uefi-secure"]);
export type Firmware = z.infer<typeof Firmware>;

export const DiskBus = z.enum(["virtio", "sata", "nvme"]);
export type DiskBus = z.infer<typeof DiskBus>;

export const Keymap = z.enum([
	"en-us",
	"en-gb",
	"de",
	"de-ch",
	"fr",
	"es",
	"it",
]);
export type Keymap = z.infer<typeof Keymap>;

export const VideoModel = z.enum(["virtio", "vga"]);
export type VideoModel = z.infer<typeof VideoModel>;

export const BootDevice = z.enum(["cdrom", "disk", "network"]);
export type BootDevice = z.infer<typeof BootDevice>;

/** Lowercase colon-separated, first octet even (unicast). */
export const MacAddress = z
	.string()
	.regex(/^[0-9a-f][02468ace]:([0-9a-f]{2}:){4}[0-9a-f]{2}$/);
export type MacAddress = z.infer<typeof MacAddress>;

export const NetworkSource = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("bridge"), bridge: z.string() }),
	/** The libvirt network `default`. */
	z.object({ kind: z.literal("nat") }),
	/** Read only: a foreign VM on something neo does not manage. */
	z.object({ kind: z.literal("other"), description: z.string() }),
]);
export type NetworkSource = z.infer<typeof NetworkSource>;

/** The network of an interface as a person reads it (the machine page and the Assistant's `machine_get`). */
export function networkName(source: NetworkSource): string {
	if (source.kind === "bridge") return `Bridged LAN (${source.bridge})`;
	return source.kind === "nat" ? "NAT (virbr0)" : source.description;
}

/** What neo lets a person pick: the LAN bridge `br0` or NAT. */
export const NetworkChoice = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("bridge"), bridge: z.literal("br0") }),
	z.object({ kind: z.literal("nat") }),
]);
export type NetworkChoice = z.infer<typeof NetworkChoice>;

/** A libvirt pool over a folder of the NAS: `neo-nas` is the chosen folder, `neo-nas-<8 hex>` one of its subfolders. */
export type NasPoolName = "neo-nas" | `neo-nas-${string}`;
const NAS_POOL = /^neo-nas(-[0-9a-f]{8})?$/;
export const NasPoolName = z.custom<NasPoolName>(
	(value) => typeof value === "string" && NAS_POOL.test(value),
	{ message: "not a NAS pool name" },
);

/** The libvirt pool of the machine disks on a data disk, named after the place of the disk (`neo-disk1`). */
export type DiskPoolName = `neo-${DataSlot}`;
const DISK_POOLS = DATA_SLOTS.map((slot): DiskPoolName => `neo-${slot}`);

/** A pool that holds the disks of machines: on the system disk or on a data disk. */
export type VmPoolName = "neo-vms" | DiskPoolName;
/** The pools that hold machine disks. NAS pools and the image library are never among them. */
export const VM_DISK_POOLS: readonly VmPoolName[] = ["neo-vms", ...DISK_POOLS];
export const isVmDiskPool = (
	pool: PoolName | string | null,
): pool is VmPoolName =>
	pool !== null && (VM_DISK_POOLS as readonly string[]).includes(pool);
export const VmPoolName = z.custom<VmPoolName>(
	(value) => typeof value === "string" && isVmDiskPool(value),
	{ message: "not a pool of machine disks" },
);

export const PoolName = z.union([
	z.enum(["neo-vms", "neo-iso"]),
	NasPoolName,
	VmPoolName,
]);
export type PoolName = VmPoolName | "neo-iso" | NasPoolName;

export const isNasPool = (pool: string): pool is NasPoolName =>
	NAS_POOL.test(pool);

/** Where a machine's disk lies: the system disk, or a data disk by its place. */
export const MachinePlace = z.union([z.literal("system"), DataSlot]);
export type MachinePlace = z.infer<typeof MachinePlace>;

/** A place as a choice: what the owner calls it and the room there. */
export const MachinePlaceView = z.strictObject({
	place: MachinePlace,
	name: z.string(),
	/** It is connected and takes new files. */
	ready: z.boolean(),
	totalBytes: z.number().nonnegative().nullable(),
	freeBytes: z.number().nonnegative().nullable(),
});
export type MachinePlaceView = z.infer<typeof MachinePlaceView>;

export const poolOfPlace = (place: MachinePlace): VmPoolName =>
	place === "system" ? "neo-vms" : `neo-${place}`;
/** The place of a pool of machine disks; null for any other pool and for a disk in no pool. */
export const placeOfPool = (pool: string | null): MachinePlace | null =>
	pool === "neo-vms"
		? "system"
		: (DATA_SLOTS.find((slot) => `neo-${slot}` === pool) ?? null);
/** The data disk a pool lies on; null for a pool on the system disk. */
export const slotOfPool = (pool: string | null): DataSlot | null => {
	const place = placeOfPool(pool);
	return place === "system" ? null : place;
};

/** The folder of the machine disks on a data disk, inside neod's own (`DATA_DISK_SUBFOLDERS`). */
export const MACHINES_FOLDER = "machines";
export const VM_POOL_DIR = "/var/lib/libvirt/images/neo-vms";
/** The folder of a pool of machine disks. */
export const vmPoolDir = (pool: VmPoolName): string => {
	const slot = slotOfPool(pool);
	return slot
		? `${dataDiskPath(slot)}/${DATA_DISK_FOLDER}/${MACHINES_FOLDER}`
		: VM_POOL_DIR;
};

/**
 * Which pool of machine disks a path lies in, and which file of it: the one answer to "does neod keep this disk". Null for a path
 * anywhere else, also in a folder below that of a pool. The name is as it is there: `IsoName` says whether neod works with it.
 */
export function vmFileAt(
	path: string,
): { pool: VmPoolName; volume: string } | null {
	for (const pool of VM_DISK_POOLS) {
		const dir = `${vmPoolDir(pool)}/`;
		if (!path.startsWith(dir)) continue;
		const volume = path.slice(dir.length);
		return volume !== "" && !volume.includes("/") ? { pool, volume } : null;
	}
	return null;
}

/**
 * One name for a file of a pool of machine disks, for lists and maps over all of them: the bare name in `neo-vms`, `<pool>/<name>` on
 * a data disk (a volume name has no `/`). Two disks of the same name in two places are two files.
 */
export const vmVolumeRef = (pool: VmPoolName, volume: string): string =>
	pool === "neo-vms" ? volume : `${pool}/${volume}`;
export function vmVolumeOfRef(ref: string): {
	pool: VmPoolName;
	volume: string;
} {
	const at = ref.indexOf("/");
	const pool = ref.slice(0, Math.max(at, 0));
	return at > 0 && isVmDiskPool(pool)
		? { pool, volume: ref.slice(at + 1) }
		: { pool: "neo-vms", volume: ref };
}

/** A library image file name, for example `Win11_24H2_English_x64.iso`. */
export const IsoName = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/)
	.refine((value) => !value.includes(".."), {
		message: "must not contain '..'",
	});
export type IsoName = z.infer<typeof IsoName>;

export const ImageRef = z.object({
	pool: z.union([z.literal("neo-iso"), NasPoolName]),
	volume: IsoName,
});
export type ImageRef = z.infer<typeof ImageRef>;

export const SnapshotName = ResourceName;
export type SnapshotName = z.infer<typeof SnapshotName>;

/** A guest device name such as `vda`, `sdb` or `nvme0n1`. */
export const DiskTarget = z.string().regex(/^(vd|sd|nvme)[a-z0-9]{1,4}$/);
export type DiskTarget = z.infer<typeof DiskTarget>;

/** Any drive name, including IDE and SATA CD drives (`sda`, `hdc`). */
export const DriveTarget = z.string().regex(/^[a-z][a-z0-9]{1,7}$/);
export type DriveTarget = z.infer<typeof DriveTarget>;

const OpId = z.uuid();

export const Machine = z.object({
	id: MachineUuid,
	name: DomainName,
	title: z.string().nullable(),
	managed: z.boolean(),
	preset: Preset.nullable(),
	os: z.object({ family: OsFamily, label: z.string() }),
	state: MachineState,
	pausedReason: PausedReason.nullable(),
	/** Why libvirt says it is off, where nobody turned it off: a start that failed, or a crash. Absent for anything else. */
	offReason: OffReason.optional(),
	busy: z.object({ op: MachineOp, since: EpochMs }).nullable(),
	vcpus: count,
	memoryMiB: count,
	maxMemoryMiB: count,
	diskCapacityBytes: count,
	/** The part of `diskCapacityBytes` that lies on data disks; absent when there is none. */
	dataDiskBytes: count.optional(),
	diskAllocationBytes: count,
	ip: z.string().nullable(),
	ipSource: z.enum(["agent", "lease", "arp"]).nullable(),
	autostart: z.boolean(),
	firmware: Firmware,
	tpm: z.boolean(),
	startedAt: EpochMs.nullable(),
	/** When a stopped machine last stopped, when known ("Ran 2 d ago"); null while it runs. */
	stoppedAt: EpochMs.nullable(),
	cpuPercent: z.number().nullable(),
	memoryUsedMiB: z.number().nullable(),
	/** The box the machine lives on ("local" is this server). */
	box: BoxId.default("local"),
	/** The box it lives on is away: every field is what was known last, and every action is refused. */
	offline: z.boolean().default(false),
	/** The colour the owner gave this machine; null: none, it is shown like its box. neod's own list sets it, a driver does not. */
	color: Color.nullable().optional(),
});
export type Machine = z.infer<typeof Machine>;

/** Input of `machines.colour.set`: the machine by its UUID (a rename or a move keeps it); null: like its box again. */
export const MachineColorSetInput = z.strictObject({
	id: MachineUuid,
	color: Color.nullable(),
});
export type MachineColorSetInput = z.infer<typeof MachineColorSetInput>;

export const Disk = z.object({
	target: z.string(),
	bus: z.string(),
	pool: PoolName.nullable(),
	volume: z.string().nullable(),
	path: z.string(),
	format: z.string(),
	capacityBytes: count,
	allocationBytes: count,
	readonly: z.boolean(),
});
export type Disk = z.infer<typeof Disk>;

export const Cdrom = z.object({
	target: z.string(),
	bus: z.string(),
	image: ImageRef.nullable(),
	path: z.string().nullable(),
});
export type Cdrom = z.infer<typeof Cdrom>;

export const Nic = z.object({
	mac: MacAddress,
	model: z.string(),
	source: NetworkSource,
	hostDevice: z.string().nullable(),
});
export type Nic = z.infer<typeof Nic>;

export const HardwareField = z.enum([
	"vcpus",
	"maxMemory",
	"bootOrder",
	"network",
	"keymap",
	"video",
	"secureBoot",
	"clipboard",
]);
export type HardwareField = z.infer<typeof HardwareField>;

const SnapshotAllowance = z.object({
	allowed: z.boolean(),
	reason: z.string().nullable(),
});

export const SnapshotSupport = z.object({
	strategy: z.enum(["internal", "external", "none"]),
	offline: SnapshotAllowance,
	live: SnapshotAllowance.extend({
		/** What a live snapshot saves by default: the RAM (always for internal snapshots; the default for external ones). */
		includesMemory: z.boolean(),
		/** External snapshots only: the owner may choose a disk-only snapshot of the running machine instead. */
		memoryOptional: z.boolean().optional(),
	}),
	warnings: z.array(z.string()),
});
export type SnapshotSupport = z.infer<typeof SnapshotSupport>;

export const MachineDetail = Machine.extend({
	/** A move keeps an original of this machine (second box). Left out otherwise, so that nothing more is asked about it. */
	keptOriginal: z.boolean().optional(),
	arch: z.enum(["x86_64", "aarch64", "other"]),
	machineType: z.string(),
	cpuModel: z.string(),
	disks: z.array(Disk),
	cdroms: z.array(Cdrom),
	nics: z.array(Nic),
	keymap: Keymap.nullable(),
	video: z.string(),
	/**
	 * The saved setting "share the clipboard with the console" (the `qemu-vdagent` channel). While `clipboard` is in
	 * `pendingRestart`, the running machine still has the other state.
	 */
	clipboard: z.boolean(),
	bootOrder: z.array(BootDevice),
	pendingRestart: z.array(HardwareField),
	/**
	 * Whether memory the guest frees goes back to the host: `now` for the machine as it runs, `next` for the saved definition, which counts
	 * from the next full stop and start (a machine that is off has the same in both). `resumes`: it is off with its memory saved, so its
	 * next start goes on with `now`. `why`: a part of a sentence, why neod leaves the definition as it is. Left out by a box of an older
	 * release.
	 */
	freedMemory: z
		.object({
			now: z.boolean(),
			next: z.boolean(),
			resumes: z.literal(true).optional(),
			why: z.string().max(300).optional(),
		})
		.optional(),
	snapshots: SnapshotSupport,
	/** How many snapshots the machine has (the badge on the Snapshots tab). */
	snapshotCount: count,
	/** How far the first start is that neod set up; left out when it set none up. */
	firstStart: FirstStart.optional(),
});
export type MachineDetail = z.infer<typeof MachineDetail>;

export const Snapshot = z.object({
	name: SnapshotName,
	description: z.string(),
	createdAt: EpochMs,
	state: z.enum(["running", "paused", "shutoff", "disk-snapshot"]),
	includesMemory: z.boolean(),
	kind: z.enum(["internal", "external"]),
	parent: SnapshotName.nullable(),
	current: z.boolean(),
	/**
	 * Disk space this snapshot takes. External: the overlay files plus the memory file. Internal: unknown (the disk
	 * delta is inside the image), so null. The drivers report null; `MachineService.snapshots()` fills it in.
	 */
	sizeBytes: z.number().int().min(0).nullable(),
	/** The saved RAM: the memory file (external) or the VM state inside the image (internal); null when none or unknown. */
	memoryBytes: z.number().int().min(0).nullable(),
});
export type Snapshot = z.infer<typeof Snapshot>;

// Inputs.

export const MachineRefInput = z.object({ name: DomainName });
export type MachineRefInput = z.infer<typeof MachineRefInput>;

export const PowerInput = z.object({
	name: DomainName,
	action: PowerAction,
	opId: OpId,
});
export type PowerInput = z.infer<typeof PowerInput>;

export const RenameInput = z.object({
	name: DomainName,
	title: DisplayName.nullable(),
});
export type RenameInput = z.infer<typeof RenameInput>;

export const DeleteMachineInput = z.object({
	name: DomainName,
	deleteDisks: z.boolean(),
	opId: OpId,
});
export type DeleteMachineInput = z.infer<typeof DeleteMachineInput>;

const MemoryMiB = z
	.number()
	.int()
	.min(256)
	.max(1_048_576)
	.refine((value) => value % 256 === 0, {
		message: "must be a multiple of 256",
	});

const Vcpus = z.number().int().min(1).max(64);

export const CreateMachineInput = z.object({
	opId: OpId,
	name: MachineName,
	preset: Preset,
	source: z.discriminatedUnion("kind", [
		// `from`: the box whose library (or NAS) holds the image, when that is not the box the machine is made on
		z.object({
			kind: z.literal("iso"),
			image: ImageRef,
			from: BoxId.optional(),
		}),
		z.object({ kind: z.literal("blank") }),
		z.object({
			kind: z.literal("import"),
			image: ImageRef,
			from: BoxId.optional(),
		}),
		z.object({ kind: z.literal("clone"), from: DomainName }),
	]),
	vcpus: Vcpus,
	memoryMiB: MemoryMiB,
	diskGiB: z.number().int().min(1).max(4096),
	diskBus: DiskBus,
	network: NetworkChoice,
	mac: MacAddress.optional(),
	startAfter: z.boolean(),
	/** The box the machine is made on; absent means this server. */
	box: BoxId.optional(),
	/** Where the machine's disks lie on this server; absent means the system disk. */
	place: MachinePlace.optional(),
	/** The user a new Linux system from a disk image gets at its first start (cloud-init in the image reads it). */
	firstStart: FirstStartInput.optional(),
	/**
	 * Whether a copy gets a name, a machine ID and SSH host keys of its own at its first start. Absent: a copy of a Linux machine of neod
	 * does (a clone, an image made from a machine), any other image does not.
	 */
	ownIdentity: z.boolean().optional(),
});
export type CreateMachineInput = z.infer<typeof CreateMachineInput>;

export const HardwarePatch = z
	.object({
		vcpus: Vcpus,
		memoryMiB: MemoryMiB,
		maxMemoryMiB: MemoryMiB,
		autostart: z.boolean(),
		bootOrder: z
			.array(BootDevice)
			.min(1)
			.max(3)
			.refine((list) => new Set(list).size === list.length, {
				message: "must not repeat a device",
			}),
		keymap: Keymap,
		video: VideoModel,
		network: z.object({ mac: MacAddress, source: NetworkChoice }),
		secureBoot: z.object({
			enabled: z.boolean(),
			resetNvram: z.literal(true),
		}),
		clipboard: z.boolean(),
	})
	.partial()
	.refine(
		(patch) => Object.values(patch).some((value) => value !== undefined),
		{ message: "at least one field is required" },
	);
export type HardwarePatch = z.infer<typeof HardwarePatch>;

export const HardwareInput = z.object({
	name: DomainName,
	patch: HardwarePatch,
	opId: OpId,
});
export type HardwareInput = z.infer<typeof HardwareInput>;

export const HardwareResult = z.object({
	appliedLive: z.array(z.string()),
	pendingRestart: z.array(HardwareField),
});
export type HardwareResult = z.infer<typeof HardwareResult>;

export const ExpandDiskInput = z.object({
	name: DomainName,
	target: DiskTarget,
	newSizeGiB: z.number().int().min(1).max(65536),
	opId: OpId,
});
export type ExpandDiskInput = z.infer<typeof ExpandDiskInput>;

export const AddDiskInput = z.object({
	name: DomainName,
	sizeGiB: z.number().int().min(1).max(4096),
	bus: DiskBus,
	/** Where the new disk lies on this server; absent means the system disk. */
	place: MachinePlace.optional(),
	opId: OpId,
});
export type AddDiskInput = z.infer<typeof AddDiskInput>;

/** Moves one disk of a machine to another place of this server. No path: where the disk lies now is libvirt's to say. */
export const MoveDiskInput = z.strictObject({
	name: DomainName,
	target: DiskTarget,
	to: MachinePlace,
	/** The owner's word that a running machine may be shut down for this; it is started again afterwards. */
	shutDown: z.boolean().default(false),
	opId: OpId,
});
export type MoveDiskInput = z.infer<typeof MoveDiskInput>;

export const SetCdromInput = z.object({
	name: DomainName,
	target: DriveTarget.optional(),
	image: ImageRef.nullable(),
	opId: OpId,
});
export type SetCdromInput = z.infer<typeof SetCdromInput>;

/** Newlines are allowed in a snapshot description, no other control character. */
const SnapshotDescription = z
	.string()
	.max(500)
	.refine((value) => noControl(value.replaceAll("\n", "")), CONTROL_MESSAGE);

export const SnapshotCreateInput = z.object({
	name: DomainName,
	snapshot: SnapshotName,
	description: SnapshotDescription,
	memory: z.boolean(),
	opId: OpId,
});
export type SnapshotCreateInput = z.infer<typeof SnapshotCreateInput>;

export const SnapshotRevertInput = z.object({
	name: DomainName,
	snapshot: SnapshotName,
	safetySnapshot: SnapshotName.optional(),
	opId: OpId,
});
export type SnapshotRevertInput = z.infer<typeof SnapshotRevertInput>;

export const SnapshotDeleteInput = z.object({
	name: DomainName,
	snapshot: SnapshotName,
	opId: OpId,
});
export type SnapshotDeleteInput = z.infer<typeof SnapshotDeleteInput>;

export const ExportFormat = z.enum(["vhdx", "vmdk", "raw", "qcow2-compressed"]);
export type ExportFormat = z.infer<typeof ExportFormat>;

export const ExportInput = z.object({
	name: DomainName,
	target: DriveTarget,
	format: ExportFormat,
	destination: z.enum(["exports", "nas"]),
	opId: OpId,
});
export type ExportInput = z.infer<typeof ExportInput>;

/** A file an export made, named like `dev-box-vda-20261030-1432.vhdx`. */
export const ExportFileName = z
	.string()
	.regex(/^[a-z0-9][a-z0-9._-]{0,200}$/)
	.refine((name) => !name.includes(".."), "must not contain '..'");
export type ExportFileName = z.infer<typeof ExportFileName>;

export const ExportFileInput = z.object({ file: ExportFileName });
export type ExportFileInput = z.infer<typeof ExportFileInput>;

export const ExportFile = z.object({
	file: ExportFileName,
	sizeBytes: z.number().int().nonnegative(),
	createdAt: EpochMs,
});
export type ExportFile = z.infer<typeof ExportFile>;

/** The VM account neo's terminal key is installed for (2b.6). Like `NEO_LOGIN_USER`: a plain Unix account name. */
export const VmUser = z.string().regex(/^[a-z_][a-z0-9_.-]{0,31}$/);
export type VmUser = z.infer<typeof VmUser>;

export const TerminalEnrollInput = z.object({
	name: ExistingMachineName,
	user: VmUser,
	password: z.string().min(1).max(1024),
});
export type TerminalEnrollInput = z.infer<typeof TerminalEnrollInput>;

/**
 * Install tmux in an enrolled machine (2c.7). The password is the enrolled account's `sudo` password; it is typed into
 * the machine's sudo prompt once, over the pinned ssh connection, and not kept.
 */
export const TerminalInstallTmuxInput = z.object({
	name: ExistingMachineName,
	password: z.string().min(1).max(1024),
});
export type TerminalInstallTmuxInput = z.infer<typeof TerminalInstallTmuxInput>;

/** Whether a machine's terminal access is set up (`tmux` is null when it is not known yet). */
export const TerminalAccess = z.object({
	enrolled: z.boolean(),
	user: VmUser.nullable(),
	tmux: z.boolean().nullable(),
});
export type TerminalAccess = z.infer<typeof TerminalAccess>;

export const MachineLogsInput = z.object({
	name: DomainName,
	source: z.enum(["events", "agent", "qemu"]),
	lines: z.number().int().min(1).max(2000),
});
export type MachineLogsInput = z.infer<typeof MachineLogsInput>;

// Outputs.

export const HostCapacity = z.object({
	arch: z.enum(["x86_64", "aarch64"]),
	accel: z.enum(["kvm", "tcg"]),
	threads: count,
	memoryMiB: count,
	assignedVcpus: count,
	assignedMemoryMiB: count,
	pool: z.object({
		capacityBytes: count,
		allocationBytes: count,
		availableBytes: count,
	}),
	provisionedBytes: count,
	reservePercent: count,
	reserveBytes: count,
	overcommitted: z.boolean(),
	belowReserve: z.boolean(),
	bridges: z.array(z.string()),
	natAvailable: z.boolean(),
	presets: z.array(Preset),
});
export type HostCapacity = z.infer<typeof HostCapacity>;

export const VmStatsRange = z.enum(["1h", "6h", "24h", "7d"]);
export type VmStatsRange = z.infer<typeof VmStatsRange>;

export const VmStatsInput = z.object({
	name: DomainName,
	range: VmStatsRange,
});
export type VmStatsInput = z.infer<typeof VmStatsInput>;

export const VmStatsPoint = z.object({
	at: EpochMs,
	cpuPercent: z.number().nullable(),
	memoryUsedMiB: z.number().nullable(),
	diskReadBps: z.number(),
	diskWriteBps: z.number(),
	netRxBps: z.number(),
	netTxBps: z.number(),
});
export type VmStatsPoint = z.infer<typeof VmStatsPoint>;

export const VmStatsLiveEvent = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("snapshot"), points: z.array(VmStatsPoint) }),
	z.object({ kind: z.literal("point"), point: VmStatsPoint }),
]);
export type VmStatsLiveEvent = z.infer<typeof VmStatsLiveEvent>;

export const MachineLogLine = z.object({
	at: EpochMs,
	level: z.enum(["info", "warn", "error"]),
	source: z.enum(["neo", "libvirt", "agent", "qemu"]),
	message: z.string(),
});
export type MachineLogLine = z.infer<typeof MachineLogLine>;

export const MachinesEvent = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("snapshot"), machines: z.array(Machine) }),
	z.object({ kind: z.literal("upsert"), machine: Machine }),
	z.object({ kind: z.literal("remove"), name: DomainName }),
]);
export type MachinesEvent = z.infer<typeof MachinesEvent>;

/** 32 random bytes as base64url, no padding. */
export const ConsoleTicket = z.object({
	ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	expiresAt: EpochMs,
	url: z.string(),
});
export type ConsoleTicket = z.infer<typeof ConsoleTicket>;

/** WebSocket close codes of `GET /ws/console/<name>`. */
export const CONSOLE_CLOSE = {
	UNAUTHENTICATED: 4401,
	FORBIDDEN: 4403,
	NO_MACHINE: 4404,
	NOT_RUNNING: 4409,
	ENDED: 4410,
	BUSY: 4429,
} as const;

/** Disk > VM reserve: how much of the VM pool stays free (2a.21). Stored under the settings key `storage`. */
export const StorageSettings = z.object({
	reservePercent: z.number().int().min(5).max(50),
});
export type StorageSettings = z.infer<typeof StorageSettings>;
export const DEFAULT_STORAGE_SETTINGS: StorageSettings = { reservePercent: 10 };
