import { z } from "zod";
import { FirmwareFile } from "./backups.js";
import {
	DataDiskAttachArgs,
	DataDiskAttachProgress,
	DataDiskAttachResult,
	DataDiskEjectArgs,
	DataDiskEraseArgs,
	DataDiskEraseProgress,
	DataDiskEraseResult,
	DataDiskFolderArgs,
	DataDiskHeaderArgs,
	DataDiskHeaderResult,
	DataDiskPeekArgs,
	DataDiskPeekResult,
	DataDiskRestoreArgs,
	DataDiskRestoreResult,
	DataDiskSlotArgs,
	DataDiskStatus,
	DataDiskStatusArgs,
	DataDiskUnlockArgs,
	DataDiskUnlockResult,
} from "./data-disks.js";
import {
	DISK_SCAN_OP_TIMEOUT_MS,
	DiskScanArgs,
	DiskScanProgress,
	DiskScanResult,
} from "./disk.js";
import {
	DOCKER_STORE_COPY_TIMEOUT_MS,
	DockerStoreCopyProgress,
	DockerStoreLeft,
	DockerStoreMeasured,
	DockerStoreNoArgs,
	DockerStorePlaceArgs,
	DockerStoreStatus,
	DockerStoreSwitchArgs,
} from "./docker-store.js";
import { DriveHealthArgs, DriveReading } from "./drive-health.js";
import {
	DriveEjectArgs,
	DriveEjectResult,
	DriveFormatArgs,
	DriveFormatResult,
	DriveList,
	DriveMountArgs,
	DriveMountResult,
	DrivePartitionArgs,
	DrivePartitionResult,
	DrivesArgs,
	DriveUnmountArgs,
	DriveUnmountResult,
	SystemMoveEraseArgs,
	SystemMoveErasePlan,
} from "./drives.js";
import { NeoErrorCode } from "./errors.js";
import { PowerReadArgs, PowerReadResult } from "./hardware.js";
import { HostName, TimeZoneName } from "./host-settings.js";
import {
	HWCHECK_OP_TIMEOUT_MS,
	HwcheckEmptyArgs,
	HwcheckStartArgs,
	HwcheckStatusResult,
	SmartReadResult,
} from "./hwcheck.js";
import {
	JOURNAL_OP_TIMEOUT_MS,
	JournalBoots,
	JournalPage,
	JournalReadArgs,
} from "./journal.js";
import {
	DiskTarget,
	DomainName,
	IsoName,
	MachinePlace,
	MachineUuid,
	VmPoolName,
} from "./machines.js";
import { NeoSelfRestoreArgs, NeoSelfRestoreResult } from "./neo-self.js";
import {
	NeoUpdateApplyArgs,
	NeoUpdateKeptArgs,
	NeoUpdateKeptResult,
	NeoUpdateRollbackArgs,
	NeoUpdateRunResult,
	NeoUpdateStageArgs,
	NeoUpdateStageResult,
} from "./neo-update.js";
import { ServiceRestartArgs, ServiceRestartResult } from "./ops.js";
import {
	PrebootAttemptsArgs,
	PrebootAttemptsResult,
	PrebootRefreshArgs,
	PrebootRefreshResult,
	PrebootStatusArgs,
	PrebootStatusResult,
} from "./preboot.js";
import {
	ProcFilesArgs,
	ProcFilesResult,
	ProcSampleArgs,
	ProcSampleResult,
	ProcSocketsArgs,
	ProcSocketsResult,
	ProcTopArgs,
	ProcTopResult,
} from "./processes.js";
import {
	LockoutCheckArgs,
	LockoutCheckResult,
	UnlockTlsSyncArgs,
	UnlockTlsSyncResult,
} from "./statelock.js";
import { MountName, NfsMountSpec, NfsMountStatus } from "./storage.js";
import { BoxFolder } from "./storage-layout.js";
import {
	SYSTEM_MOVE_ERASE_TIMEOUT_MS,
	SystemMoveEraseProgress,
	SystemMoveEraseResult,
} from "./system-move.js";
import { EpochMs } from "./terminal.js";
import {
	APT_MAX_PACKAGES,
	APT_PACKAGE_NAME,
	AptLogResult,
	AptStarted,
	AptStatusResult,
	AptUnit,
} from "./updates.js";

/**
 * The wire protocol of neo-helper (4.1m): one unix socket, one newline-terminated JSON request per connection and one
 * newline-terminated JSON answer. The allow-list of operations is `HELPER_OPS`; there is no generic "run a command",
 * "read a file" or "write a file" operation, and none may be added without its own schema and review.
 */

/** A request is at most this many bytes, read before anything is parsed. */
export const HELPER_MAX_REQUEST_BYTES = 64 * 1024;
/** An answer is at most this many bytes (2000 log lines of 2000 characters fit with room to spare). */
export const HELPER_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export const HelperRequestId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

/** The envelope. `op` is checked against the allow-list afterwards, so an unknown one can be answered with INVALID. */
export const HelperRequest = z.object({
	v: z.literal(1),
	id: HelperRequestId,
	op: z.string().max(64),
	args: z.unknown(),
});
export type HelperRequest = z.infer<typeof HelperRequest>;

export const HelperResponse = z.discriminatedUnion("ok", [
	z.object({
		v: z.literal(1),
		id: z.string().max(64),
		ok: z.literal(true),
		result: z.unknown(),
	}),
	z.object({
		v: z.literal(1),
		id: z.string().max(64),
		ok: z.literal(false),
		error: z.object({ code: NeoErrorCode, message: z.string().max(500) }),
	}),
]);
export type HelperResponse = z.infer<typeof HelperResponse>;

// ---- operations (v1) ----

export const HelperPingArgs = z.strictObject({});
export const HelperPingResult = z.object({
	version: z.string().max(64),
	/** When this helper started (epoch ms): another one after a restart. A helper of an older release does not say. */
	startedAt: EpochMs.optional(),
	/**
	 * Operations that change something and have not ended, the longest first. `stuck`: past their own time limit. The host may be
	 * restarted over such a one, and whoever offers that says so.
	 */
	atWork: z
		.array(
			z.object({
				op: z.string().max(64),
				since: EpochMs,
				stuck: z.boolean(),
			}),
		)
		.max(100)
		.optional(),
});

/** The last lines of `/var/log/libvirt/qemu/<domain>.log`. */
export const QemuLogTailArgs = z.strictObject({
	domain: DomainName,
	lines: z.number().int().min(1).max(2000),
});
export const QemuLogTailResult = z.object({
	lines: z.array(z.string().max(2000)).max(2000),
	/** More log exists before the first returned line (more lines than asked for, or the file is longer than the window read). */
	truncated: z.boolean(),
});

/** Header facts of one image in the machine pool, read by `qemu-img info` with the format taken from the magic. */
export const QemuImgInfoArgs = z.strictObject({
	pool: VmPoolName,
	volume: IsoName,
});
export const QemuImgInfo = z.object({
	format: z.enum(["qcow2", "raw"]),
	virtualSize: z.number().int().nonnegative(),
	actualSize: z.number().int().nonnegative(),
	backing: z.boolean(),
	snapshots: z
		.array(
			z.object({
				name: z.string().max(200),
				vmStateSize: z.number().int().nonnegative(),
				/** Epoch milliseconds. */
				createdAt: z.number().int().nonnegative(),
			}),
		)
		.max(1000),
});
export type QemuImgInfo = z.infer<typeof QemuImgInfo>;

// ---- NFS mounts (4.2a): the only write operations of the helper, and they write nothing but the two unit files of a share ----

export const HelperOk = z.object({ ok: z.literal(true) });

export const HostSettingsCheckArgs = z.strictObject({});
export const HostTimezoneSetArgs = z.strictObject({ zone: TimeZoneName });
export const HostNtpSetArgs = z.strictObject({ enabled: z.boolean() });
export const HostNameSetArgs = z.strictObject({ name: HostName });

/**
 * `box.terminal.set`: puts box 1's terminal key line back into `terminal.keys` (on) or keeps it aside in a file sshd does not
 * read (off). It takes no key and no address: the line is the one the installer wrote at adoption.
 */
export const BoxTerminalSetArgs = z.strictObject({ enabled: z.boolean() });
export type BoxTerminalSetArgs = z.infer<typeof BoxTerminalSetArgs>;
/** `tailscale.routes.set`: the whole list of routes to advertise (the helper's own rules decide which are allowed). */
export const TailscaleRoutesSetArgs = z
	.object({ routes: z.array(z.string().max(18)).max(20) })
	.strict();
export const MountWriteArgs = z.strictObject({ spec: NfsMountSpec });
export const MountNameArgs = z.strictObject({ name: MountName });
/** `force` detaches a busy share lazily (programs inside keep the old view until they leave it). */
export const MountStopArgs = z.strictObject({
	name: MountName,
	force: z.boolean().optional(),
});
export const MountListResult = z.array(NfsMountSpec).max(100);

/** Kill timers of the mount operations: a mount waits up to 30 s for the server, a stop up to 45 s (TimeoutSec). */
export const MOUNT_OP_TIMEOUT_MS = {
	write: 60_000,
	remove: 90_000,
	start: 60_000,
	stop: 90_000,
	status: 15_000,
	list: 15_000,
} as const;

// ---- The Notes folder on a NAS share: one bind mount, one fixed target ----

/**
 * Where the helper bind-mounts `<share>/neo-notes` for the Notes app, and the only place the neo process writes the Notes
 * files on a share. It is a ROOT-OWNED folder outside neo's own tree (`/var/lib/neo` belongs to neo, and a folder neo can
 * rename or replace by a link must never be the target of a mount made by root). The installer makes it (root:root 0755), the
 * helper checks it before every mount and writes nothing there, and `neo.service` lists exactly this path in
 * `ReadWritePaths`. (Keeping `/mnt/neo` out of `ReadWritePaths` is hygiene, not a barrier: ProtectSystem=strict makes read-only only the mounts that exist when neo starts. A share mounted later (the first automount after boot, a remount, a new share, mount.stop/mount.start) is writable inside neo's namespace. This is no guarantee, and none at all against a compromised neo, which can ask the helper to remount a share.) No hyphen in the name: the mount unit of this path is `var-lib-neonotesnas.mount` (systemd writes a
 * hyphen as an escape sequence).
 */
export const NOTES_NAS_PATH = "/var/lib/neonotesnas";
export const NOTES_NAS_UNIT = "var-lib-neonotesnas.mount";
/** The folder inside the share that is bound. */
export const NOTES_NAS_FOLDER = "neo-notes";

/** `notes.bind.start`: bind the Notes folder of this share (made if missing) onto `NOTES_NAS_PATH`; replaces another share's bind. */
export const NotesBindStartArgs = z.strictObject({ share: MountName });
/** `notes.bind.stop`: remove the bind (nothing to do when there is none). */
export const NotesBindStopArgs = z.strictObject({});

/**
 * Where the helper bind-mounts `<share>/<box>/memory` for Memory's stored conversations, built like `NOTES_NAS_PATH`
 * (root:root 0755, made by the installer, the only path neod writes them at on a share).
 */
export const MEMORY_NAS_PATH = "/var/lib/neomemorynas";
export const MEMORY_NAS_UNIT = "var-lib-neomemorynas.mount";

/** `memory.bind.start`: bind `<share>/<box>/memory` (made if missing) onto `MEMORY_NAS_PATH`; `box` is one folder name. */
export const MemoryBindStartArgs = z.strictObject({
	share: MountName,
	box: BoxFolder,
});
/** `memory.bind.stop`: remove the bind (nothing to do when there is none). */
export const MemoryBindStopArgs = z.strictObject({});

// ---- UEFI and TPM state of a machine (4.3a read, 4.3c write): the two directories libvirt keeps it in, nothing else ----

/** A request that carries firmware state may be this large (a pflash NVRAM and the TPM files, base64); others stay at 64 KiB. */
export const HELPER_FIRMWARE_REQUEST_BYTES = 16 * 1024 * 1024;

export const FirmwareReadArgs = z.strictObject({
	name: DomainName,
	uuid: MachineUuid,
});
export const FirmwareReadResult = z.object({
	/** The NVRAM file of a UEFI machine (base64), null when there is none. */
	nvram: z.string().nullable(),
	/** The regular files of the swtpm directory, null when the machine has no TPM state. */
	tpm: z.array(FirmwareFile).max(32).nullable(),
	/** Entries of the TPM directory that were not copied (symlinks, special files, odd names); names only. */
	skipped: z.array(z.string().max(120)).max(64),
});
export type FirmwareReadResult = z.infer<typeof FirmwareReadResult>;

/**
 * `commit` with `keep` leaves the files it replaces beside the new ones (`.neo-prev`, and an empty `.neo-none` for a file that was
 * not there) until `settle`; a `revert` after such a commit puts the old state back. `settle` ends it: the kept copies are removed.
 * `stage` refuses while such kept copies of an earlier restore are still there (it never replays them). `discard` removes the staged
 * files (`.neo-new`) and nothing else: the undo of a restore that has not committed. `keep` removes nothing: it copies every file of
 * the machine aside, and is asked before libvirt deletes a machine with its files for neod (not for the owner's own delete).
 * `settle`, `discard` and `keep` touch nothing a running machine uses, so they do not wait for it to stop; `stage`, `commit` (once
 * something is staged) and `revert` do. One write step runs at a time per helper.
 *
 * No step destroys a UEFI or TPM file: what it removes or replaces is first copied into neod's folder on that box (the answer's
 * `kept` names the machine's folder there), and a step that cannot do that stops before anything is lost.
 */
export const FirmwareStep = z.enum([
	"stage",
	"commit",
	"revert",
	"settle",
	"discard",
	"keep",
]);
export type FirmwareStep = z.infer<typeof FirmwareStep>;
/**
 * What the live UEFI and TPM files of a machine hold, file by file: `nvram` and `tpm/<file name>`, each the SHA-256 of the bytes.
 * The same files `vm.firmware.read` returns. A hash says nothing about the secret it was taken of, and it is never logged.
 */
export const FirmwareFingerprint = z
	.record(
		z.string().regex(/^(nvram|tpm\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/),
		z.string().regex(/^[0-9a-f]{64}$/),
	)
	.refine((value) => Object.keys(value).length <= 33, {
		message: "too many files",
	});
export type FirmwareFingerprint = z.infer<typeof FirmwareFingerprint>;
/** Part of the CONFLICT message of a `commit` or `revert` whose `expect` does not hold: the machine's state changed since. */
export const FIRMWARE_CHANGED = "has changed since neo wrote it down";
export const FirmwareWriteArgs = z.strictObject({
	name: DomainName,
	uuid: MachineUuid,
	step: FirmwareStep,
	nvram: FirmwareFile.shape.data.optional(),
	tpm: z.array(FirmwareFile).max(32).optional(),
	/** `commit` only: keep the replaced files until `settle` (see `FirmwareStep`). */
	keep: z.boolean().optional(),
	/**
	 * `commit` and `revert` only: the live files must hold exactly this, or the step is refused (CONFLICT, `FIRMWARE_CHANGED`) and
	 * nothing is changed. A commit that runs again takes the state before it from its kept files. A revert checks it only when it
	 * has a kept copy to put back (otherwise it only removes staged files); a file it is about to put back may also be gone.
	 */
	expect: FirmwareFingerprint.optional(),
	/**
	 * `revert` with `expect` only: the state before the commit. A file without a kept copy may hold this too (a revert that was
	 * cut off had put it back already); any other file, or another content, is state the guest wrote since.
	 */
	was: FirmwareFingerprint.optional(),
});

export const FirmwareWriteResult = z.object({
	ok: z.literal(true),
	/** The folder of the machine's older files, when this step set something aside (a path, never a content). */
	kept: z.string().max(200).optional(),
});
export type FirmwareWriteResult = z.infer<typeof FirmwareWriteResult>;

// ---- apt updates and the reboot (Settings > Updates): the helper only starts five fixed units and reads their state ----

/** `apt.upgrade`: `apply` runs `apt-get upgrade` (never dist-upgrade, never removals); `simulate` only prints what it would do. */
export const AptUpgradeArgs = z.strictObject({
	mode: z.enum(["apply", "simulate"]),
});
export const AptSecuritySetArgs = z.strictObject({ enabled: z.boolean() });
export const AptLogArgs = z.strictObject({ unit: AptUnit });

/**
 * `apt.upgrade.list` (auto-update): upgrade exactly these packages. Every name must be one the last check listed (the helper
 * reads that check itself); the unit's script checks the names and the simulation again.
 */
export const AptUpgradeListArgs = z
	.strictObject({
		packages: z
			.array(z.string().regex(APT_PACKAGE_NAME))
			.max(APT_MAX_PACKAGES)
			.refine((names) => new Set(names).size === names.length, {
				message: "a package is listed twice",
			}),
		/**
		 * A waiting Debian security kernel may be installed too (auto-update may reboot). No name goes with it: the root script
		 * decides from apt's data what may be new (install/apt/neo-apt-security-kernel.sh).
		 */
		securityKernel: z.boolean().optional(),
	})
	.refine((a) => a.packages.length > 0 || a.securityKernel === true, {
		message: "there is nothing to upgrade",
	});

// ---- auto-update: the host bundle (the safety copy taken before a host update) ----

/** The name of a bundle directory: a lower-case uuid, the id of the auto-update run. */
export const BundleRunId = z
	.string()
	.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const AutoUpdateBundleCreateArgs = z.strictObject({
	runId: BundleRunId,
});
export const AutoUpdateBundleResult = z.object({
	/** The directory of the bundle (root-only, under `/var/lib/neo-apt/auto-update`). */
	dir: z.string().max(500),
	/** What `dpkg-query` listed: the versions that are installed now. */
	packages: z
		.array(
			z.object({
				name: z.string().max(140),
				version: z.string().max(120),
			}),
		)
		.max(50_000),
});
export type AutoUpdateBundleResult = z.infer<typeof AutoUpdateBundleResult>;
/** The runs whose bundles stay; every other bundle directory is removed. */
export const AutoUpdateBundlePruneArgs = z.strictObject({
	keep: z.array(BundleRunId).max(100),
});
export const AutoUpdateBundlePruneResult = z.object({
	removed: z.number().int().nonnegative(),
});

export const AUTOUPDATE_OP_TIMEOUT_MS = {
	/** `tar` of /etc and the package list: seconds on a normal host. */
	bundle: 5 * 60_000,
	prune: 60_000,
} as const;

/** An apt run may take long (downloads); starting one answers at once, the timer only bounds the start itself. */
export const APT_OP_TIMEOUT_MS = {
	start: 30_000,
	status: 15_000,
	log: 15_000,
} as const;
/** Above the look at what runs (twice, with a pause) and the call itself: an error must mean that nothing follows. */
export const HOST_POWER_OP_TIMEOUT_MS = 45_000;
/** Copying, hashing and unpacking a release of a few hundred MB: far longer than a log read. */
export const NEO_UPDATE_STAGE_TIMEOUT_MS = 10 * 60_000;

/** Device, inode, size, the times of the last write and change, and names of a file: another stamp is another state of it. */
const FileStamp = z.string().regex(/^\d+(:\d+){5}$/);

const machineDisk = {
	name: DomainName,
	uuid: MachineUuid,
	target: DiskTarget,
};
export const MachineDiskLookArgs = z.strictObject(machineDisk);
export const MachineDiskLook = z.strictObject({
	/** As the definition has it. */
	path: z.string().max(4096),
	format: z.enum(["qcow2", "raw"]),
	bytes: z.number().int().nonnegative(),
	/** What the file takes on its disk: the empty parts of it take nothing. */
	allocatedBytes: z.number().int().nonnegative(),
	/** The first 64 KiB of a qcow2 file, base64: its header, which the server judges. Empty for a raw one. */
	head: z.string().max(100_000),
	stamp: FileStamp,
});
export type MachineDiskLook = z.infer<typeof MachineDiskLook>;
export const MachineDiskFetchArgs = z.strictObject({
	...machineDisk,
	place: MachinePlace,
	volume: IsoName,
});
export type MachineDiskFetchArgs = z.infer<typeof MachineDiskFetchArgs>;
export const MachineDiskFetched = z.strictObject({
	path: z.string().max(4096),
	bytes: z.number().int().nonnegative(),
	/** Of the whole source, as it was read. */
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	/** Of the source when the copy was done: a look that gives the same one says that it was not used since. */
	stamp: FileStamp,
});
export type MachineDiskFetched = z.infer<typeof MachineDiskFetched>;
export const MachineDiskFetchProgress = z.strictObject({
	writtenBytes: z.number().int().nonnegative(),
});
/** A big disk on a slow drive takes hours. */
export const MACHINE_DISK_FETCH_TIMEOUT_MS = 24 * 3_600_000;
/** What the fetch says when a file of that name is there: it is not the caller's to remove. */
export const DISK_FILE_THERE = "A file of that name is there already";

export const HELPER_OPS = {
	"helper.ping": { args: HelperPingArgs, result: HelperPingResult },
	"qemu.log.tail": { args: QemuLogTailArgs, result: QemuLogTailResult },
	"qemu-img.info": { args: QemuImgInfoArgs, result: QemuImgInfo },
	"mount.write": {
		args: MountWriteArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.write,
	},
	"mount.remove": {
		args: MountNameArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.remove,
	},
	"mount.start": {
		args: MountNameArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.start,
	},
	"mount.stop": {
		args: MountStopArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.stop,
	},
	"mount.status": {
		args: MountNameArgs,
		result: NfsMountStatus,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.status,
	},
	"mount.list": {
		args: HelperPingArgs,
		result: MountListResult,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.list,
	},
	"notes.bind.start": {
		args: NotesBindStartArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.start + MOUNT_OP_TIMEOUT_MS.write,
	},
	"notes.bind.stop": {
		args: NotesBindStopArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.stop,
	},
	"memory.bind.start": {
		args: MemoryBindStartArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.start + MOUNT_OP_TIMEOUT_MS.write,
	},
	"memory.bind.stop": {
		args: MemoryBindStopArgs,
		result: HelperOk,
		timeoutMs: MOUNT_OP_TIMEOUT_MS.stop,
	},
	"vm.firmware.read": {
		args: FirmwareReadArgs,
		result: FirmwareReadResult,
		timeoutMs: 30_000,
	},
	"vm.firmware.write": {
		args: FirmwareWriteArgs,
		result: FirmwareWriteResult,
		timeoutMs: 60_000,
		requestMaxBytes: HELPER_FIRMWARE_REQUEST_BYTES,
	},
	"apt.check": {
		args: HelperPingArgs,
		result: AptStarted,
		timeoutMs: APT_OP_TIMEOUT_MS.start,
	},
	"apt.upgrade": {
		args: AptUpgradeArgs,
		result: AptStarted,
		timeoutMs: APT_OP_TIMEOUT_MS.start,
	},
	"apt.security.set": {
		args: AptSecuritySetArgs,
		result: AptStarted,
		timeoutMs: APT_OP_TIMEOUT_MS.start,
	},
	// Auto-update of the host: upgrade a list of packages, ask needrestart, restart what it lists, and the safety bundle.
	"apt.upgrade.list": {
		args: AptUpgradeListArgs,
		result: AptStarted,
		timeoutMs: APT_OP_TIMEOUT_MS.start,
	},
	"apt.needrestart.list": {
		args: HelperPingArgs,
		result: AptStarted,
		timeoutMs: APT_OP_TIMEOUT_MS.start,
	},
	"apt.needrestart.restart": {
		args: HelperPingArgs,
		result: AptStarted,
		timeoutMs: APT_OP_TIMEOUT_MS.start,
	},
	"autoupdate.bundle.create": {
		args: AutoUpdateBundleCreateArgs,
		result: AutoUpdateBundleResult,
		timeoutMs: AUTOUPDATE_OP_TIMEOUT_MS.bundle,
	},
	"autoupdate.bundle.prune": {
		args: AutoUpdateBundlePruneArgs,
		result: AutoUpdateBundlePruneResult,
		timeoutMs: AUTOUPDATE_OP_TIMEOUT_MS.prune,
	},
	"apt.status": {
		args: HelperPingArgs,
		result: AptStatusResult,
		timeoutMs: APT_OP_TIMEOUT_MS.status,
	},
	"apt.log": {
		args: AptLogArgs,
		result: AptLogResult,
		timeoutMs: APT_OP_TIMEOUT_MS.log,
	},
	// The restart and the switch-off of the host, on the panel's server and on a box. No argument: the helper looks for itself
	// whether something of root runs that must not be cut, and refuses then.
	"system.reboot": {
		args: HelperPingArgs,
		result: HelperOk,
		timeoutMs: HOST_POWER_OP_TIMEOUT_MS,
	},
	"system.poweroff": {
		args: HelperPingArgs,
		result: HelperOk,
		timeoutMs: HOST_POWER_OP_TIMEOUT_MS,
	},
	// Restarts one of neod's own services, two seconds after the answer. The argument is the id of a row of `OPS_SERVICES`; the
	// helper knows the units, and which rows a host of its role has. Refused during an update, a restore or an apt run.
	// The system's log, without what looks like a secret (Settings > Logs). The source is an id, never a unit or a field.
	"journal.read": {
		args: JournalReadArgs,
		result: JournalPage,
		timeoutMs: JOURNAL_OP_TIMEOUT_MS,
	},
	"journal.boots": {
		args: HelperPingArgs,
		result: JournalBoots,
		timeoutMs: 15_000,
	},
	"service.restart": {
		args: ServiceRestartArgs,
		result: ServiceRestartResult,
		timeoutMs: 60_000,
	},
	// On a box (the worker role): deletes the two key files of box 1, so that box 1 cannot come in again. Refused on a panel.
	"box.release": {
		args: HelperPingArgs,
		result: HelperOk,
		timeoutMs: 15_000,
	},
	// On a box: the switch of the terminal. Moves box 1's terminal key line out of terminal.keys or back in. Refused on a panel.
	"box.terminal.set": {
		args: BoxTerminalSetArgs,
		result: HelperOk,
		timeoutMs: 15_000,
	},
	// The hardware check (second box, phase 2): starts, reads and stops the ONE fixed unit `neo-hwcheck` with its fixed script
	// (installed by stage 78). The arguments are enums, a run id and two flags; they are written to a file that the script reads
	// and checks again, and no argument reaches a shell. `smart.read` runs the same unit in its SMART mode (the helper itself has
	// no access to the drives) and stands alone, so the Disk app can use it later.
	"hwcheck.start": {
		args: HwcheckStartArgs,
		result: HelperOk,
		timeoutMs: HWCHECK_OP_TIMEOUT_MS.start,
	},
	"hwcheck.status": {
		args: HwcheckEmptyArgs,
		result: HwcheckStatusResult,
		timeoutMs: HWCHECK_OP_TIMEOUT_MS.status,
	},
	"hwcheck.cancel": {
		args: HwcheckEmptyArgs,
		result: HelperOk,
		timeoutMs: HWCHECK_OP_TIMEOUT_MS.cancel,
	},
	"smart.read": {
		args: HwcheckEmptyArgs,
		result: SmartReadResult,
		timeoutMs: HWCHECK_OP_TIMEOUT_MS.smart,
	},
	// neo's self-update (wave 2, lane UN): stage the uploaded release as root, start the installer, start a rollback.
	"neo.update.stage": {
		args: NeoUpdateStageArgs,
		result: NeoUpdateStageResult,
		timeoutMs: NEO_UPDATE_STAGE_TIMEOUT_MS,
	},
	"neo.update.apply": {
		args: NeoUpdateApplyArgs,
		result: NeoUpdateRunResult,
		timeoutMs: 30_000,
	},
	"neo.update.rollback": {
		args: NeoUpdateRollbackArgs,
		result: NeoUpdateRunResult,
		timeoutMs: 30_000,
	},
	// Read only: the signed builds this host kept after its updates (`/var/lib/neo-update/kept`), for the second box.
	"neo.update.kept": {
		args: NeoUpdateKeptArgs,
		result: NeoUpdateKeptResult,
		timeoutMs: 15_000,
	},
	// neo's own restore in place (backups, B2): checks the staged folder `neo-self/<staging id>` of the staging area (a real folder
	// owned by neo, nothing else) and starts the transient unit that stops neo, swaps the database, the vault key and the restored
	// folders in (keeping what it replaced), starts neo and checks its health. It answers at once; the unit's result is a file.
	"neo.self.restore": {
		args: NeoSelfRestoreArgs,
		result: NeoSelfRestoreResult,
		timeoutMs: 30_000,
	},
	// The busiest processes: read-only (a 400 ms sample window, then reads of /proc); never a signal or a write.
	"proc.top": {
		args: ProcTopArgs,
		result: ProcTopResult,
		timeoutMs: 10_000,
	},
	// The process overview: the counters of every process, and the command line and scope of at most 256 of them. Read-only.
	"proc.sample": {
		args: ProcSampleArgs,
		result: ProcSampleResult,
		timeoutMs: 10_000,
	},
	// The process overview: who has which files and folders of the named NAS shares open. Read-only, /proc only: nothing
	// on a share is looked at. The answer holds file names.
	"proc.files": {
		args: ProcFilesArgs,
		result: ProcFilesResult,
		timeoutMs: 10_000,
	},
	// The process overview: which process holds each of the asked TCP sockets, by their numbers. Read-only, /proc only.
	"proc.sockets": {
		args: ProcSocketsArgs,
		result: ProcSocketsResult,
		timeoutMs: 10_000,
	},
	// The unlock page's certificate: copies the panel name's certificate and key (never the wildcard) from Caddy's storage.
	"statelock.tls.sync": {
		args: UnlockTlsSyncArgs,
		result: UnlockTlsSyncResult,
		timeoutMs: 15_000,
	},
	// What would lock the owner out after the next reboot (ssh keys, sshd settings, the lock page's certificate): read-only.
	"statelock.lockout.check": {
		args: LockoutCheckArgs,
		result: LockoutCheckResult,
		timeoutMs: 20_000,
	},
	// Preboot disk encryption (docs/encrypted-state.md). Read only, no argument: the preboot config, a few numbers of the LUKS header
	// (cipher, key size, kdf, sector size, keyslot numbers; nothing else of the dump), the check results, the encryption pass, the saved
	// GRUB entry and whether the recovery key files exist. Never a key, a salt or a path of a key.
	"preboot.status": {
		args: PrebootStatusArgs,
		result: PrebootStatusResult,
		timeoutMs: 30_000,
	},
	// The unlock environment's attempts file (/run/neo-preboot/attempts, root-only tmpfs): the end of it, for the unlock log.
	"preboot.attempts": {
		args: PrebootAttemptsArgs,
		result: PrebootAttemptsResult,
		timeoutMs: 10_000,
	},
	// Rebuilds the unlock environment now: runs `neo-preboot refresh --now` in a transient unit with fixed argv. One at a time.
	"preboot.refresh": {
		args: PrebootRefreshArgs,
		result: PrebootRefreshResult,
		// longer than the unit's own limit (helper/preboot.ts)
		timeoutMs: 50 * 60_000,
	},
	// The RAPL energy counters (root only): no arguments, fixed files of /sys/class/powercap, at most one call a second.
	"power.read": {
		args: PowerReadArgs,
		result: PowerReadResult,
		timeoutMs: 5_000,
	},
	// Tailscale: the list of IPv4 routes the NUC advertises to the tailnet (`tailscale set --advertise-routes`). The helper
	// checks every route again (RFC 1918, /8 to /32, at most 20); an empty list clears them. Nothing else of Tailscale changes.
	"tailscale.routes.set": {
		args: TailscaleRoutesSetArgs,
		result: HelperOk,
		timeoutMs: 20_000,
	},
	// The Disk app: walks ONE mount point read-only (lstat and readdir, never file contents, never a link) and answers a
	// pruned size tree. A walk lasts up to 2 hours (a NAS share); a client that sends a `stop` line ends it early.
	"disk.scan": {
		args: DiskScanArgs,
		result: DiskScanResult,
		timeoutMs: DISK_SCAN_OP_TIMEOUT_MS,
		// While it walks, the operation reports how far it is (progress lines before the answer).
		progress: DiskScanProgress,
	},
	// Disk > Drives (read only): the physical drives with their partitions and what uses them, from lsblk, /proc/swaps, the
	// helper's own mount table, /proc/mdstat, pvs and the holders under /sys/block. No arguments; every program has a fixed argv.
	"disk.drives": {
		args: DrivesArgs,
		result: DriveList,
		timeoutMs: 20_000,
	},
	// The health of one drive (Disk > Drives, drive health): smartctl reads it and changes nothing, and a sleeping disk is not woken.
	// The one argument is a drive id of `disk.drives`; path, device type and options come from the helper's own read and table.
	"drive.health": {
		args: DriveHealthArgs,
		result: DriveReading,
		timeoutMs: 60_000,
	},
	// Disk > Drives, D2: mount, unmount, eject, format and partition a drive. Each one names a drive by the id of `disk.drives` and
	// a device by its `/dev` path; the helper reads the drives again as root, compares the id and applies the rule of
	// `eligibility` before it acts, and runs the programs (mount, mkfs, sfdisk ...) in transient units outside its own sandbox with
	// fixed argv. One operation per drive at a time; every call is journaled.
	"drive.mount": {
		args: DriveMountArgs,
		result: DriveMountResult,
		timeoutMs: 120_000,
	},
	"drive.unmount": {
		args: DriveUnmountArgs,
		result: DriveUnmountResult,
		timeoutMs: 120_000,
	},
	"drive.eject": {
		args: DriveEjectArgs,
		result: DriveEjectResult,
		timeoutMs: 180_000,
	},
	"drive.format": {
		args: DriveFormatArgs,
		result: DriveFormatResult,
		timeoutMs: 15 * 60_000,
	},
	"drive.partition": {
		args: DrivePartitionArgs,
		result: DrivePartitionResult,
		timeoutMs: 20 * 60_000,
	},
	// Data disks (helper/data-disks.ts): a second disk mounted at /srv/disks/diskN at every start. The helper reads the drives
	// again for each of these; `peek` mounts read only where nobody else sees it, `detach` never touches the disk.
	"datadisk.peek": {
		args: DataDiskPeekArgs,
		result: DataDiskPeekResult,
		timeoutMs: 120_000,
	},
	"datadisk.erase": {
		args: DataDiskEraseArgs,
		result: DataDiskEraseResult,
		timeoutMs: 20 * 60_000,
		progress: DataDiskEraseProgress,
	},
	// Longer than its steps together: a big xfs disk the check finds something on is checked twice, with a mount in between.
	"datadisk.attach": {
		args: DataDiskAttachArgs,
		result: DataDiskAttachResult,
		timeoutMs: 90 * 60_000,
		progress: DataDiskAttachProgress,
	},
	// Opens an encrypted disk with a key of this system, or puts a new one on it with the recovery key root has left for it.
	"datadisk.unlock": {
		args: DataDiskUnlockArgs,
		result: DataDiskUnlockResult,
		timeoutMs: 25 * 60_000,
	},
	"datadisk.start": {
		args: DataDiskSlotArgs,
		result: HelperOk,
		timeoutMs: 300_000,
	},
	"datadisk.stop": {
		args: DataDiskSlotArgs,
		result: HelperOk,
		timeoutMs: 300_000,
	},
	"datadisk.eject": {
		args: DataDiskEjectArgs,
		result: DriveEjectResult,
		timeoutMs: 300_000,
	},
	"datadisk.detach": {
		args: DataDiskSlotArgs,
		result: HelperOk,
		timeoutMs: 420_000,
	},
	"datadisk.restore": {
		args: DataDiskRestoreArgs,
		result: DataDiskRestoreResult,
		timeoutMs: 420_000,
	},
	"datadisk.folder": {
		args: DataDiskFolderArgs,
		result: HelperOk,
		timeoutMs: 60_000,
	},
	"datadisk.header": {
		args: DataDiskHeaderArgs,
		result: DataDiskHeaderResult,
		timeoutMs: 20 * 60_000,
	},
	"datadisk.status": {
		args: DataDiskStatusArgs,
		result: DataDiskStatus,
		timeoutMs: 90_000,
	},
	// Docker's store on another disk (helper/docker-store.ts). A place is all that is ever sent; the helper knows the paths, looks
	// again at each step, and copies only while nothing of Docker runs.
	"docker.store.status": {
		args: DockerStoreNoArgs,
		result: DockerStoreStatus,
		timeoutMs: 90_000,
	},
	"docker.store.measure": {
		args: DockerStorePlaceArgs,
		result: DockerStoreMeasured,
		timeoutMs: 30 * 60_000,
	},
	"docker.store.stop": {
		args: DockerStoreNoArgs,
		result: HelperOk,
		timeoutMs: 20 * 60_000,
	},
	"docker.store.copy": {
		args: DockerStorePlaceArgs,
		result: HelperOk,
		timeoutMs: DOCKER_STORE_COPY_TIMEOUT_MS,
		progress: DockerStoreCopyProgress,
	},
	"docker.store.switch": {
		args: DockerStoreSwitchArgs,
		result: HelperOk,
		timeoutMs: 10 * 60_000,
	},
	"docker.store.start": {
		args: DockerStoreNoArgs,
		result: HelperOk,
		timeoutMs: 15 * 60_000,
	},
	"docker.store.leave": {
		args: DockerStoreNoArgs,
		result: DockerStoreLeft,
		timeoutMs: 20 * 60_000,
	},
	"docker.store.discard": {
		args: DockerStoreNoArgs,
		result: HelperOk,
		timeoutMs: 60 * 60_000,
	},
	"docker.store.remove": {
		args: DockerStorePlaceArgs,
		result: HelperOk,
		timeoutMs: 60 * 60_000,
	},
	// The disk of a machine that lies in a folder neod does not keep: what its file is, and the copy to a place neod keeps. No path is
	// ever sent: the helper takes it from libvirt's own definition of that machine.
	"machine.disk.look": {
		args: MachineDiskLookArgs,
		result: MachineDiskLook,
		timeoutMs: 60_000,
	},
	"machine.disk.fetch": {
		args: MachineDiskFetchArgs,
		result: MachineDiskFetched,
		timeoutMs: MACHINE_DISK_FETCH_TIMEOUT_MS,
		progress: MachineDiskFetchProgress,
	},
	// The old system disk after a move (install/tools/system-move/): `erase-plan` says which methods would be tried (read only),
	// `erase-old` erases it. The helper reads the move record and the drives again; the arguments only name the disk. Hours long on
	// a big SATA disk: it reports bytes and the step as it goes, and can be run again after a cut.
	"system-move.erase-plan": {
		args: SystemMoveEraseArgs,
		result: SystemMoveErasePlan,
		timeoutMs: 60_000,
	},
	"system-move.erase-old": {
		args: SystemMoveEraseArgs,
		result: SystemMoveEraseResult,
		timeoutMs: SYSTEM_MOVE_ERASE_TIMEOUT_MS,
		progress: SystemMoveEraseProgress,
	},
	// Settings > Date, time & name. `check` changes nothing: it is how neod learns that the running helper knows these. A new
	// zone or name takes effect in neod with `neod.restart`, a moment after its answer. The zone must be a line of the host's
	// own list, the name one label.
	"host.settings.check": {
		args: HostSettingsCheckArgs,
		result: HelperOk,
		timeoutMs: 5_000,
	},
	// this one and the two below: above their steps together, as neod says "not changed" once the time is up
	"host.timezone.set": {
		args: HostTimezoneSetArgs,
		result: HelperOk,
		timeoutMs: 105_000,
	},
	"host.ntp.set": {
		args: HostNtpSetArgs,
		result: HelperOk,
		timeoutMs: 60_000,
	},
	"host.name.set": {
		args: HostNameSetArgs,
		result: HelperOk,
		timeoutMs: 90_000,
	},
	"host.neod.restart": {
		args: HostSettingsCheckArgs,
		result: HelperOk,
		// above its two steps together (30 s each): an answer of "failed" must mean that no restart follows
		timeoutMs: 75_000,
	},
} as const;

export type HelperOp = keyof typeof HELPER_OPS;

/** A progress line of a long operation is at most this many bytes (the answer's own limit does not apply to it). */
export const HELPER_MAX_PROGRESS_BYTES = 1024;
/** The helper sends a progress line at most this often; a client forwards at most this often. */
export const HELPER_PROGRESS_MIN_INTERVAL_MS = 250;

/** `{"v":1,"id":..,"progress":..}`: a line before the answer of an operation that reports progress. */
export const HelperProgressLine = z.object({
	v: z.literal(1),
	id: z.string().max(64),
	progress: z.unknown(),
});
export type HelperProgressLine = z.infer<typeof HelperProgressLine>;

/** What an operation reports while it runs (never, for an operation that reports nothing). */
export type HelperProgress<O extends HelperOp> = O extends HelperOp
	? (typeof HELPER_OPS)[O] extends { progress: infer S extends z.ZodType }
		? z.infer<S>
		: never
	: never;

/** The schema of an operation's progress, if it reports any. */
export const helperProgressSchema = (op: HelperOp): z.ZodType | undefined =>
	(HELPER_OPS[op] as { progress?: z.ZodType }).progress;
export type HelperArgs<O extends HelperOp> = z.input<
	(typeof HELPER_OPS)[O]["args"]
>;
export type HelperResult<O extends HelperOp> = z.infer<
	(typeof HELPER_OPS)[O]["result"]
>;

export const isHelperOp = (op: string): op is HelperOp =>
	Object.hasOwn(HELPER_OPS, op);

/** The default socket (`NEO_HELPER_SOCKET` overrides it on the server side). */
export const HELPER_SOCKET = "/run/neo-helper/helper.sock";

/** The largest request an operation accepts: its own `requestMaxBytes`, else `HELPER_MAX_REQUEST_BYTES`. */
export const helperRequestMaxBytes = (
	op: HelperOp,
	ops: Record<string, object> = HELPER_OPS,
): number =>
	(ops[op] as { requestMaxBytes?: number } | undefined)?.requestMaxBytes ??
	HELPER_MAX_REQUEST_BYTES;

/** Operations whose requests may exceed `HELPER_MAX_REQUEST_BYTES`. */
export const helperLargeOps = (): HelperOp[] =>
	(Object.keys(HELPER_OPS) as HelperOp[]).filter(
		(op) => helperRequestMaxBytes(op) > HELPER_MAX_REQUEST_BYTES,
	);

/** The kill timer of an operation that declares no `timeoutMs` of its own. */
export const HELPER_DEFAULT_TIMEOUT_MS = 30_000;
/** How much longer than the helper's own timer a client waits, so it hears the helper's answer rather than its own timeout. */
const CLIENT_MARGIN_MS = 5000;

/**
 * An operation may declare `timeoutMs` in its `HELPER_OPS` entry (mounts and block devices take longer than a log
 * read). The helper kills the request at that time; undefined means the default of `HELPER_DEFAULT_TIMEOUT_MS`.
 */
export const helperOpTimeoutMs = (
	op: HelperOp,
	ops: Record<string, object> = HELPER_OPS,
): number | undefined =>
	(ops[op] as { timeoutMs?: number } | undefined)?.timeoutMs;

/** How long a client waits for the answer to `op`. */
export const helperClientTimeoutMs = (
	op: HelperOp,
	ops: Record<string, object> = HELPER_OPS,
): number =>
	(helperOpTimeoutMs(op, ops) ?? HELPER_DEFAULT_TIMEOUT_MS) + CLIENT_MARGIN_MS;
