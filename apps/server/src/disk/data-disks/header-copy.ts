import type { HelperClient } from "@neo/host";
import {
	DataDiskHeaderResult,
	type DataSlot,
	type MountName,
} from "@neo/shared";
import { readDockerBackup } from "../../backups/docker/settings.js";
import type { Db } from "../../db/open.js";
import { DATA_HEADER_FOLDER } from "../../statelock/header-backup.js";
import type { DataDiskStore } from "./store.js";

// A disk whose encryption header is damaged is lost without a copy of it. One is on this system's own disk (the helper makes it
// with the keys); this puts another on the share of the Docker backups, where the system disk's own copies are too.

/** The share the copies go to; null while there is no backup share. */
export const headerShare = (db: Db): MountName | null =>
	readDockerBackup(db).target?.mount ?? null;

/** What an operation that changes the disk's keys starts with: the copies there are open with the keys of before. */
export const NO_COPIES = { headerHere: false, headerShare: null } as const;

/**
 * Has the copies made and remembers in the disk's row which there are. The disk is ready without them, so this never fails. The
 * answer is a sentence for the owner when something is left to do, and whether the copy is on the share.
 */
export async function keepHeader(
	deps: {
		helper: HelperClient;
		store: DataDiskStore;
		headerShare: () => MountName | null;
	},
	slot: DataSlot,
): Promise<{ shared: boolean; left: string | null }> {
	const share = deps.headerShare();
	const again = `run sudo neo disks header-backup ${slot}`;
	let made: DataDiskHeaderResult;
	try {
		made = DataDiskHeaderResult.parse(
			await deps.helper.call("datadisk.header", { slot, share }),
		);
	} catch {
		return {
			shared: false,
			left: `neod could not see to the copies of the disk's header. When the disk is connected, ${again}.`,
		};
	}
	deps.store.update(slot, {
		headerHere: made.here,
		// one that was put there before is still there when the share did not answer now
		...(made.shared ? { headerShare: share } : {}),
	});
	const left = !made.here
		? `neod could not make a copy of the disk's header, so there is none on this system and no new one on the backup share. Check that the system disk has room, then ${again}.`
		: share === null
			? `The copy of the disk's header is only on this system. Set up a backup share (Backups, Docker), then ${again}.`
			: !made.shared
				? `The copy of the disk's header is not on the backup share. When the share is there, ${again}.`
				: made.olderLeft
					? `The new copy of the disk's header is on the backup share, but an older one there could not be removed. It still opens with the keys of its time: remove it from ${DATA_HEADER_FOLDER}, or ${again}.`
					: null;
	return { shared: made.shared, left };
}
