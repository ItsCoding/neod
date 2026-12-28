import type { HelperClient } from "@neo/host";
import type { DataSlot, MountName } from "@neo/shared";
import { readDockerBackup } from "../../backups/docker/settings.js";
import type { Db } from "../../db/open.js";

// A disk whose encryption header is damaged is lost without a copy of it. One is on this system's own disk (the helper makes it
// with the keys); this puts another on the share of the Docker backups, where the system disk's own copies are too.

/** The share the copies go to; null while there is no backup share. */
export const headerShare = (db: Db): MountName | null =>
	readDockerBackup(db).target?.mount ?? null;

/**
 * Puts the copy on the share. The disk is ready without it, so this never fails: null when it is there, else a sentence that says
 * what to do.
 */
export async function copyHeader(
	helper: HelperClient,
	share: MountName | null,
	slot: DataSlot,
): Promise<string | null> {
	const again = `run sudo neo disks header-backup ${slot}`;
	if (share === null)
		return `The copy of the disk's header is only on this system. Set up a backup share (Backups, Docker), then ${again}.`;
	try {
		await helper.call("datadisk.header", { slot, share });
		return null;
	} catch {
		return `The copy of the disk's header is not on the backup share. When the share is there, ${again}.`;
	}
}
