import {
	BackupTarget,
	DEFAULT_DOCKER_BACKUP_FOLDER,
	DEFAULT_DOCKER_SCHEDULE,
	DEFAULT_RETENTION,
	DockerBackupSchedule,
	RetentionPolicy,
	type StorageLayout,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import { defaultBackupFolder } from "../../storage/defaults.js";

// What neo remembers about Docker backups, in the `setting` table (key `backups.docker`). The repository password is not
// here: it is the sealed secret `backups/docker/password`.

export const PASSWORD_SECRET = "backups/docker/password";
export const BACKUP_SETTINGS_KEY = "backups.docker";

export const StoredDockerBackup = z.strictObject({
	enabled: z.boolean(),
	target: BackupTarget.nullable(),
	schedule: DockerBackupSchedule,
	retention: RetentionPolicy,
	/** The repository at `target` was made (or adopted) with the current password. */
	initialised: z.boolean(),
	/** When the schedule was last turned on or changed: a time of day before it waits for the next one (as for VMs). */
	savedAt: z.number().int().nullable(),
	/** The last `backup.maintain` run (epoch ms). */
	lastMaintained: z.number().int().nullable(),
});
export type StoredDockerBackup = z.infer<typeof StoredDockerBackup>;

export const DEFAULT_DOCKER_BACKUP: StoredDockerBackup = {
	enabled: false,
	target: null,
	schedule: { ...DEFAULT_DOCKER_SCHEDULE },
	retention: { ...DEFAULT_RETENTION },
	initialised: false,
	savedAt: null,
	lastMaintained: null,
};

/**
 * The folder offered when the owner picks a share and has not typed one: the box's folder on neod's share when the share is that
 * one (see the storage layout), else the folder from before the storage rule.
 */
export const defaultTarget = (
	mount: string,
	layout?: StorageLayout,
): BackupTarget => ({
	mount,
	folder: layout
		? defaultBackupFolder(layout, "docker", mount)
		: DEFAULT_DOCKER_BACKUP_FOLDER,
});

export function readDockerBackup(db: Db): StoredDockerBackup {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, BACKUP_SETTINGS_KEY))
		.get();
	const parsed = StoredDockerBackup.safeParse(row?.value);
	return parsed.success ? parsed.data : structuredClone(DEFAULT_DOCKER_BACKUP);
}

export function writeDockerBackup(
	db: Db,
	value: StoredDockerBackup,
	now: number,
): void {
	db.insert(setting)
		.values({ key: BACKUP_SETTINGS_KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}

/** Whether a stack is backed up on a schedule: its own switch, else the one of the Docker backups. */
export const stackBackupOn = (
	s: StoredDockerBackup,
	own: { enabled: boolean } | undefined,
): boolean => own?.enabled ?? (s.enabled && s.schedule.enabled);
