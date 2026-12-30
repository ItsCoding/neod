import { z } from "zod";
import { BoxId } from "./ids.js";
import {
	DiskTarget,
	DomainName,
	Firmware,
	MachineName,
	MachineUuid,
	PoolName,
	Preset,
} from "./machines.js";
import { MountName, ShareRelPath } from "./storage.js";
import { EpochMs } from "./terminal.js";

// VM backups (4.3): the layout on a share, the manifest, schedules, retention and restore. Backup files hold the guest's
// disks and, with the UEFI and TPM state (D9), its sealed keys: they are written 0600 in 0700 folders.

/** 12 characters of `[a-z0-9]`, like a job id. */
export const BackupId = z.string().regex(/^[a-z0-9]{12}$/);
export type BackupId = z.infer<typeof BackupId>;

export const DEFAULT_BACKUP_FOLDER = "neo-backups/vms";

/** A folder below a share; never the share itself (backups do not go to the root of a share). */
export const BackupFolder = ShareRelPath.refine((value) => value !== "", {
	message: "must name a folder of the share",
});

export const BackupTarget = z.strictObject({
	mount: MountName,
	folder: BackupFolder,
});
export type BackupTarget = z.infer<typeof BackupTarget>;

/** UEFI and TPM state read by the helper is at most this many bytes in all (before base64). */
export const FIRMWARE_MAX_BYTES = 8 * 1024 * 1024;
/** Base64 length of a file of `FIRMWARE_MAX_BYTES`. */
const FIRMWARE_B64_MAX = Math.ceil(FIRMWARE_MAX_BYTES / 3) * 4;

export const FirmwareFileName = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

export const Base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);

/** One file of the guest's firmware state as it travels to and from the helper. */
export const FirmwareFile = z.strictObject({
	name: FirmwareFileName,
	data: Base64.max(FIRMWARE_B64_MAX),
});
export type FirmwareFile = z.infer<typeof FirmwareFile>;

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * How the disks of a backup relate to each other. A running machine with one disk is `crash-consistent` (the guest sees
 * the copy like a power cut); `agent-frozen` (the guest was frozen for the copy) is what older backups can say, and what
 * a later snapshot route can say again, but no copy is made that way now. With several disks each is copied at its own
 * moment (one after the other), so the backup is `per-disk`: every disk is as of the time it was copied, and the set
 * never existed together.
 */
export const BackupConsistency = z.enum([
	"agent-frozen",
	"crash-consistent",
	"per-disk",
	"stopped",
]);
export type BackupConsistency = z.infer<typeof BackupConsistency>;

/**
 * A file below the backup folder: `/`-separated segments that each start with a letter or digit, so no `..`, no `.`,
 * no empty segment and no absolute path (the manifest comes from a share anyone with access can edit).
 */
const SEGMENT = "[A-Za-z0-9][A-Za-z0-9._-]{0,63}";
export const BACKUP_FILE_PATTERN = `${SEGMENT}(?:/${SEGMENT}){0,3}`;
const FileName = z
	.string()
	.max(100)
	.regex(new RegExp(`^${BACKUP_FILE_PATTERN}$`));

/** `manifest.json`: everything a restore needs to know about a backup, and nothing secret. */
export const BackupManifest = z
	.strictObject({
		/** 2: a disk may be a part of its own in the restic repository (`disks[].snapshot`); 1 is what older backups wrote. */
		v: z.union([z.literal(1), z.literal(2)]),
		machine: z.strictObject({
			uuid: MachineUuid,
			name: DomainName,
			title: z.string().max(200).nullable(),
			preset: Preset.nullable(),
			arch: z.enum(["x86_64", "aarch64", "other"]),
			firmware: Firmware,
			tpm: z.boolean(),
		}),
		createdAt: EpochMs,
		neoVersion: z.string().max(64),
		consistent: BackupConsistency,
		disks: z
			.array(
				z.strictObject({
					target: DiskTarget,
					file: FileName,
					format: z.enum(["qcow2", "raw"]),
					/** The pool the disk lived in; a restore puts it back there. */
					pool: PoolName,
					virtualSize: z.number().int().nonnegative(),
					bytes: z.number().int().nonnegative(),
					sha256: Sha256,
					/**
					 * The full id of the restic snapshot that holds this disk alone (a streamed backup), as the file `<file>` in it. Without
					 * it the disk is a file next to the manifest. Only a v2 manifest of a repository has it (see the refinement).
					 */
					snapshot: z
						.string()
						.regex(/^[0-9a-f]{64}$/)
						.optional(),
				}),
			)
			.max(32),
		/** Disks the owner left out of the backup; a restore over the machine keeps them attached and untouched. */
		excluded: z
			.array(
				z.strictObject({
					target: DiskTarget,
					/** Null for a disk outside neo's pools (a path the owner attached by hand). */
					pool: PoolName.nullable(),
					virtualSize: z.number().int().nonnegative(),
				}),
			)
			.max(32),
		domainXml: z.strictObject({
			file: z.literal("domain.xml"),
			sha256: Sha256,
		}),
		nvram: z
			.strictObject({
				file: z.enum(["nvram.qcow2", "nvram.qcow2.enc"]),
				sha256: Sha256,
			})
			.nullable(),
		tpm: z
			.strictObject({
				files: z
					.array(
						z.strictObject({
							name: FirmwareFileName,
							// Exactly where the backup puts it: `tpm/<name>` or `tpm/<name>.enc`.
							file: FileName.regex(/^tpm\/[A-Za-z0-9][A-Za-z0-9._-]*$/),
							sha256: Sha256,
						}),
					)
					.max(32),
			})
			.nullable(),
		firmwareEncrypted: z.boolean(),
		/** First 16 hex characters of the SHA-256 of neo's data key, to tell on restore whether the right key is present. */
		keyFingerprint: z
			.string()
			.regex(/^[0-9a-f]{16}$/)
			.nullable(),
	})
	.superRefine((m, ctx) => {
		m.disks.forEach((disk, index) => {
			if (disk.snapshot === undefined) return;
			if (m.v !== 2)
				ctx.addIssue({
					code: "custom",
					path: ["disks", index, "snapshot"],
					message: "only a version 2 manifest has streamed disks",
				});
			if (disk.format !== "qcow2")
				ctx.addIssue({
					code: "custom",
					path: ["disks", index, "snapshot"],
					message: "a streamed disk is a qcow2 image",
				});
		});
	});
export type BackupManifest = z.infer<typeof BackupManifest>;

// ---- schedules and retention (4.3b) ----

export const Weekday = z.enum([
	"mon",
	"tue",
	"wed",
	"thu",
	"fri",
	"sat",
	"sun",
]);
export type Weekday = z.infer<typeof Weekday>;
export const WEEKDAYS = Weekday.options;

export const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const RetentionPolicy = z.strictObject({
	daily: z.number().int().min(0).max(60),
	weekly: z.number().int().min(0).max(52),
	monthly: z.number().int().min(0).max(60),
});
export type RetentionPolicy = z.infer<typeof RetentionPolicy>;

/** D8: 7 daily, 4 weekly, 6 monthly. */
export const DEFAULT_RETENTION: RetentionPolicy = {
	daily: 7,
	weekly: 4,
	monthly: 6,
};
/** D8: VMs back up at 03:30 host time (Docker backups use 02:30 in phase 3). */
export const DEFAULT_BACKUP_TIME = "03:30";

export const BackupSchedule = z.strictObject({
	enabled: z.boolean(),
	at: ClockTime,
	/** Empty means every day. */
	days: z.array(Weekday).max(7),
	target: BackupTarget,
	encryptFirmware: z.boolean(),
	/** Disks left out (R-B6); a target the machine no longer has is ignored. */
	excludeDisks: z.array(DiskTarget).max(32),
});
export type BackupSchedule = z.infer<typeof BackupSchedule>;

/** What a machine that has not changed its own settings gets (Settings > Backups). */
export const BackupDefaults = z.strictObject({
	at: ClockTime,
	days: z.array(Weekday).max(7),
	target: BackupTarget.nullable(),
	encryptFirmware: z.boolean(),
	retention: RetentionPolicy,
});
export type BackupDefaults = z.infer<typeof BackupDefaults>;

export const DEFAULT_BACKUP_DEFAULTS: BackupDefaults = {
	at: DEFAULT_BACKUP_TIME,
	days: [],
	target: null,
	encryptFirmware: false,
	retention: DEFAULT_RETENTION,
};

/** The schedule of one machine as the UI shows it: its own, or the defaults while it has none. */
export const MachineBackupSettings = z.strictObject({
	schedule: BackupSchedule,
	retention: RetentionPolicy,
	/** True while the machine has its own row; false when the defaults show through. */
	custom: z.boolean(),
	/** False until the owner has saved a schedule with a share and folder; the form shows the defaults meanwhile. */
	targetChosen: z.boolean(),
	nextRunAt: EpochMs.nullable(),
	lastSuccessAt: EpochMs.nullable(),
});
export type MachineBackupSettings = z.infer<typeof MachineBackupSettings>;

/** Anything the scheduler backs up. Phase 3 adds `stack`. */
export const BackupSubject = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("machine"), uuid: MachineUuid }),
	z.strictObject({ kind: z.literal("stack"), stackId: z.string().max(64) }),
]);
export type BackupSubject = z.infer<typeof BackupSubject>;

// ---- rows and requests ----

export const BackupState = z.enum(["running", "succeeded", "failed"]);
export type BackupState = z.infer<typeof BackupState>;

export const VmBackup = z.strictObject({
	id: BackupId,
	machineUuid: MachineUuid,
	machineName: z.string(),
	mount: MountName,
	/** Relative to the share: `<folder>/<machine dir>/<yyyymmdd-hhmmss>`. */
	path: z.string(),
	kind: z.enum(["manual", "scheduled"]),
	state: BackupState,
	startedAt: EpochMs,
	finishedAt: EpochMs.nullable(),
	bytes: z.number().int().nonnegative().nullable(),
	jobId: z.string().nullable(),
	verifiedAt: EpochMs.nullable(),
	message: z.string().nullable(),
	consistent: BackupConsistency.nullable(),
	firmwareEncrypted: z.boolean(),
	/** The machine still exists under this uuid (a restore over it is possible). */
	/** `restic`: a snapshot of the backup repository; absent or `folder`: a plaintext folder on the share (older backups). */
	format: z.enum(["folder", "restic"]).optional(),
	machineExists: z.boolean(),
});
export type VmBackup = z.infer<typeof VmBackup>;

/** A line of the history table of any kind of subject (machines now, stacks in phase 3). */
export const BackupHistoryRow = z.strictObject({
	kind: z.enum(["machine", "stack"]),
	id: z.string(),
	subjectName: z.string(),
	createdAt: EpochMs,
	sizeBytes: z.number().int().nonnegative().nullable(),
	state: BackupState,
	consistency: z.string().nullable(),
});
export type BackupHistoryRow = z.infer<typeof BackupHistoryRow>;

export const BackupRunInput = z.strictObject({
	name: DomainName,
	/** Left out of this run; absent means the schedule's setting. */
	excludeDisks: z.array(DiskTarget).max(32).optional(),
	encryptFirmware: z.boolean().optional(),
	target: BackupTarget.optional(),
});
export type BackupRunInput = z.infer<typeof BackupRunInput>;

export const BackupIdInput = z.strictObject({ id: BackupId });
export const BackupListInput = z.strictObject({
	machine: MachineUuid.optional(),
	limit: z.number().int().min(1).max(500).default(200),
});
export type BackupListInput = z.input<typeof BackupListInput>;

export const BackupMachineInput = z.strictObject({ name: DomainName });

export const BackupScheduleSetInput = z.strictObject({
	name: DomainName,
	schedule: BackupSchedule,
	retention: RetentionPolicy,
});
export type BackupScheduleSetInput = z.infer<typeof BackupScheduleSetInput>;

export const BackupDefaultsSetInput = BackupDefaults;

const OpId = z.uuid();

/** Where the disks of a restore go when not into their manifest pool (`VM_DISK_POOLS` members only). */
const DiskPools = z.record(DiskTarget, PoolName);

export const RestoreInput = z.discriminatedUnion("mode", [
	z.strictObject({
		backupId: BackupId,
		mode: z.literal("new"),
		name: MachineName,
		/**
		 * The box the machine is made on: `local` (this server) or a box's id. Left out, it is the box the machine of the backup lives
		 * on now, and this server when that machine is gone or its box is away.
		 */
		box: BoxId.optional(),
		startAfter: z.boolean(),
		firmware: z.enum(["restore", "fresh"]).default("restore"),
		/**
		 * The new machine is a copy that runs beside the first one: it gets a name, a machine ID and SSH host keys of its own at its first
		 * start. Left out, it is the machine of the backup again, for one that is gone.
		 */
		ownIdentity: z.boolean().optional(),
		diskPool: DiskPools.optional(),
		opId: OpId,
	}),
	z.strictObject({
		backupId: BackupId,
		mode: z.literal("overwrite"),
		/** Must equal the machine's name. */
		confirmName: z.string().max(200),
		/** A machine is only replaced on the box it is on: when this is given it must be that box. */
		box: BoxId.optional(),
		safetySnapshot: z.boolean(),
		firmware: z.enum(["restore", "fresh"]).default("restore"),
		diskPool: DiskPools.optional(),
		opId: OpId,
	}),
]);
export type RestoreInput = z.input<typeof RestoreInput>;

/** Backup folder names: `<yyyymmdd-hhmmss>` in UTC. */
export const BACKUP_DIR_NAME = /^\d{8}-\d{6}$/;
/** A backup that did not finish (a crash): swept after a day. */
export const PARTIAL_PREFIX = ".partial-";
export const PARTIAL_MAX_AGE_MS = 24 * 3_600_000;

/** The check a backup must pass: the 12-character machine folder is `<safe name>-<uuid first 8>`. */
export const MACHINE_DIR_NAME = /^[a-z0-9-]{1,61}-[0-9a-f]{8}$/;

/**
 * A copy of a VM or a disk that is still a plaintext file on the NAS: a VM backup made as a folder (before the backups went
 * into the encrypted repository) or an export image in the NAS folder. Listed under Backups so the owner can delete it.
 */
export const UnencryptedCopy = z.strictObject({
	kind: z.enum(["vm-backup", "export"]),
	/** A VM backup: its id. An export: the file name. */
	id: z.string().min(1).max(220),
	title: z.string().max(300),
	/** Where it is, as the owner knows the NAS (`<share>/<folder>`). */
	where: z.string().max(400),
	at: EpochMs.nullable(),
	bytes: z.number().int().nonnegative().nullable(),
});
export type UnencryptedCopy = z.infer<typeof UnencryptedCopy>;

export const UnencryptedDeleteInput = z.strictObject({
	kind: UnencryptedCopy.shape.kind,
	id: z.string().min(1).max(220),
	/** The owner confirmed in the dialog that this copy may go (a NAS snapshot or recycle bin may still hold it). */
	confirm: z.literal(true),
});
export type UnencryptedDeleteInput = z.infer<typeof UnencryptedDeleteInput>;

/** The encrypted copies of the LUKS header on the backup share (state encryption). Listed read-only: they are made and replaced by `sudo neo-unlock passwd`. */
export const HeaderBackups = z.strictObject({
	/** `<share>/<folder>`, as the owner knows the NAS. */
	where: z.string().max(400),
	copies: z.array(
		z.strictObject({
			name: z.string().min(1).max(100),
			at: EpochMs,
			bytes: z.number().int().nonnegative(),
		}),
	),
});
export type HeaderBackups = z.infer<typeof HeaderBackups>;

/**
 * Where a new VM backup or export goes right now (state encryption, spec section 5): the repository (encrypted), the plain folder of
 * the machine's schedule (a host without a repository and without the state lock), or nowhere with the reason.
 */
export const VmDestinationView = z.strictObject({
	kind: z.enum(["repository", "folder", "refused"]),
	/** The share the repository is on (`repository`). */
	mount: z.string().max(200).optional(),
	reason: z.string().max(700).optional(),
	/** The state lock is configured: a plain folder is never written. */
	locked: z.boolean(),
	/** VM backups used to go to the plain folder and now go to the repository; null once the owner has seen the notice. */
	moved: z.strictObject({ mount: z.string().max(200), at: EpochMs }).nullable(),
});
export type VmDestinationView = z.infer<typeof VmDestinationView>;
