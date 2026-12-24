import { z } from "zod";
import { BindKey } from "./backup-paths.js";
import {
	BackupTarget,
	ClockTime,
	RetentionPolicy,
	Weekday,
} from "./backups.js";
import { VolumeName } from "./docker.js";
import { JobId } from "./jobs.js";
import { StackName } from "./stack-names.js";
import { EpochMs } from "./terminal.js";

// The Docker part of the backups contract (4.4). The target, the retention and the clock fields are 2c's own types
// (`BackupTarget`, `RetentionPolicy`, `ClockTime`, `Weekday`), so a share, a folder and a retention mean the same for
// VMs and for stacks. The names of the Docker procedures' inputs are prefixed so they never collide with the VM ones.

const Count = z.number().int().nonnegative();

export const DockerBackupTarget = BackupTarget;
export type DockerBackupTarget = BackupTarget;

export const DockerRetention = RetentionPolicy;
export type DockerRetention = RetentionPolicy;

/** Default off; 02:30 daily (VMs run at 03:30, so the two do not overlap on the NAS). Empty `days`: every day. */
export const DockerBackupSchedule = z.strictObject({
	enabled: z.boolean(),
	at: ClockTime,
	days: z.array(Weekday).max(7),
});
export type DockerBackupSchedule = z.infer<typeof DockerBackupSchedule>;

/** D8 for stacks: the same retention as the VMs. */
export const DEFAULT_DOCKER_SCHEDULE: DockerBackupSchedule = {
	enabled: false,
	at: "02:30",
	days: [],
};
/** The folder of the one restic repository for all stacks, a sibling of the VM backups' folder. */
export const DEFAULT_DOCKER_BACKUP_FOLDER = "neo-backups/docker";

export const DockerBackupSettings = z.object({
	enabled: z.boolean(),
	target: DockerBackupTarget.nullable(),
	schedule: DockerBackupSchedule,
	retention: DockerRetention,
	passwordSet: z.boolean(),
	repository: z.object({
		initialised: z.boolean(),
		path: z.string().nullable(),
		sizeBytes: Count.nullable(),
	}),
});
export type DockerBackupSettings = z.infer<typeof DockerBackupSettings>;

export const DockerBackupSettingsPatch = z
	.object({
		enabled: z.boolean().optional(),
		target: DockerBackupTarget.nullable().optional(),
		schedule: DockerBackupSchedule.partial().optional(),
		retention: DockerRetention.partial().optional(),
	})
	.refine((value) => Object.values(value).some((v) => v !== undefined), {
		message: "at least one setting is needed",
	});
export type DockerBackupSettingsPatch = z.infer<
	typeof DockerBackupSettingsPatch
>;

/**
 * Where a service of a stack has a volume: the compose service and the path inside its container. A volume Docker named itself is
 * told by this, never by its name, which is another one whenever the container is made anew.
 */
export const StackVolumePlace = z.object({
	service: z.string().min(1).max(100),
	path: z.string().min(1).max(4096),
});
export type StackVolumePlace = z.infer<typeof StackVolumePlace>;

export const StackBackupVolume = z.object({
	name: VolumeName,
	enabled: z.boolean(),
	nfs: z.boolean(),
	/** A volume without a name of its own: where it is. Its switch is kept for this place. */
	mount: StackVolumePlace.optional(),
	/** Read only: what such a volume is called on screen. */
	label: z.string().max(4400).optional(),
	/** Read only: no container of the service has a volume at that path now. */
	gone: z.boolean().optional(),
});
export type StackBackupVolume = z.infer<typeof StackBackupVolume>;

export const StackBackupConfig = z.object({
	stack: StackName,
	volumes: z.array(StackBackupVolume).max(200),
	projectDir: z.boolean(),
	stopDuringBackup: z.boolean(),
});
export type StackBackupConfig = z.infer<typeof StackBackupConfig>;

export const StackBackupInput = z.object({ config: StackBackupConfig });
export type StackBackupInput = z.infer<typeof StackBackupInput>;

export const DockerBackupRun = z.object({
	id: z.string(),
	jobId: JobId,
	stack: StackName,
	at: EpochMs,
	durationMs: Count.nullable(),
	result: z.enum(["running", "succeeded", "failed", "interrupted"]),
	snapshotId: z.string().nullable(),
	bytesAdded: Count.nullable(),
	error: z.string().nullable(),
});
export type DockerBackupRun = z.infer<typeof DockerBackupRun>;

export const RestorePoint = z.object({
	snapshotId: z.string(),
	at: EpochMs,
	stack: StackName,
	paths: z.array(z.string()),
	sizeBytes: Count.nullable(),
});
export type RestorePoint = z.infer<typeof RestorePoint>;

export const DockerBackupNowInput = z.object({
	stack: StackName,
	opId: z.uuid(),
});
export type DockerBackupNowInput = z.infer<typeof DockerBackupNowInput>;

export const DockerRestoreInput = z.object({
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
	stack: StackName,
	item: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("volume"), name: VolumeName }),
		z.object({ kind: z.literal("projectDir") }),
		/** B8: one bind mount of the stack, by its key (`bindKey`). */
		z.object({ kind: z.literal("bind"), key: BindKey }),
	]),
	target: z.enum(["in-place", "copy"]),
	confirm: z.string().max(100),
	opId: z.uuid(),
});
export type DockerRestoreInput = z.infer<typeof DockerRestoreInput>;

export const PasswordRevealInput = z.object({});
export type PasswordRevealInput = z.infer<typeof PasswordRevealInput>;

export const DockerBackupRunsInput = z.object({
	stack: StackName.optional(),
	limit: z.number().int().min(1).max(500),
});
export type DockerBackupRunsInput = z.infer<typeof DockerBackupRunsInput>;

export const DockerRestorePointsInput = z.object({ stack: StackName });
export type DockerRestorePointsInput = z.infer<typeof DockerRestorePointsInput>;
