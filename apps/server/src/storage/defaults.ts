import {
	type BackupTarget,
	DEFAULT_BACKUP_FOLDER,
	DEFAULT_DOCKER_BACKUP_FOLDER,
	neoFolder,
	type StorageLayout,
} from "@neo/shared";

// Where a new backup goes when the owner has not typed a folder (docs/storage-order.md). With a neo share and a folder for this box
// the answer is `<box>/backups/vms` or `<box>/backups/docker` on the neo share; without them it is the folder from before the rule
// (`neo-backups/vms`, `neo-backups/docker`), so a host that never set a layout sees no change. A target that is stored is never
// changed by any of this.

export type BackupKind = "vms" | "docker";

const LEGACY: Record<BackupKind, string> = {
	vms: DEFAULT_BACKUP_FOLDER,
	docker: DEFAULT_DOCKER_BACKUP_FOLDER,
};

/** The share and folder a new backup of this kind starts with on neod's share, or null when there is no neo share or no folder for the box. */
export function defaultBackupTarget(
	layout: StorageLayout,
	kind: BackupKind,
	box = "local",
): BackupTarget | null {
	const found = neoFolder(layout, box, "backups", kind);
	return found ? { mount: found.share, folder: found.folder } : null;
}

/** The folder a backup of this kind starts with on a share the owner picked: the box's own folder on neod's share, else the legacy one. */
export function defaultBackupFolder(
	layout: StorageLayout,
	kind: BackupKind,
	mount: string,
	box = "local",
): string {
	const target = defaultBackupTarget(layout, kind, box);
	return target && target.mount === mount ? target.folder : LEGACY[kind];
}

/** The folders a backup repository of this kind may be in, newest rule first: the box's folder on neod's share, then the legacy one. */
export function backupFolderCandidates(
	layout: StorageLayout | null,
	kind: BackupKind,
	box = "local",
): string[] {
	const target = layout ? defaultBackupTarget(layout, kind, box) : null;
	return target ? [target.folder, LEGACY[kind]] : [LEGACY[kind]];
}
