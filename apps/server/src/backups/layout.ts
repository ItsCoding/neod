import { join } from "node:path";
import {
	BACKUP_DIR_NAME,
	BackupFolder,
	MACHINE_DIR_NAME,
	MOUNT_ROOT,
	type MountName,
	NeoError,
	PARTIAL_PREFIX,
} from "@neo/shared";

// Where a backup lives on a share: `<mount root>/<mount>/<folder>/<machine dir>/<yyyymmdd-hhmmss>/`. Every part is
// built from validated pieces: the mount name and folder schemas, a machine folder made of safe characters only, and a
// UTC time. A machine's name never reaches a path as it is.

/** Letters, digits and single dashes only, so a name with spaces, quotes or unicode is safe on every file system. */
function safePart(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
}

/** `<safe name>-<uuid first 8>`: stable for a machine, and two machines with one name cannot share it. */
export function machineDirName(name: string, uuid: string): string {
	const dir = `${safePart(name) || "machine"}-${uuid.slice(0, 8).toLowerCase()}`;
	if (!MACHINE_DIR_NAME.test(dir))
		throw new NeoError(
			"INVALID",
			"That machine cannot be given a backup folder",
		);
	return dir;
}

/** `yyyymmdd-hhmmss` in UTC: a folder name has no time zone, and UTC never repeats an hour. */
export function backupDirName(ms: number): string {
	const iso = new Date(ms).toISOString();
	return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** The instant a backup folder name stands for, null when the name is not one of ours. */
export function parseBackupDirName(name: string): number | null {
	if (!BACKUP_DIR_NAME.test(name)) return null;
	const ms = Date.parse(
		`${name.slice(0, 4)}-${name.slice(4, 6)}-${name.slice(6, 8)}T${name.slice(9, 11)}:${name.slice(11, 13)}:${name.slice(13, 15)}Z`,
	);
	return Number.isNaN(ms) ? null : ms;
}

export const partialDirName = (jobId: string): string =>
	`${PARTIAL_PREFIX}${jobId}`;

/** The folder of the target below the share, validated: never the share itself, never a path that leaves it. */
export function targetFolder(folder: string): string {
	const parsed = BackupFolder.safeParse(folder);
	if (!parsed.success)
		throw new NeoError(
			"INVALID",
			"The backup folder must be a plain folder of the share",
		);
	return parsed.data;
}

/** Share-relative path of a machine's folder. */
export function machineRel(folder: string, name: string, uuid: string): string {
	return `${targetFolder(folder)}/${machineDirName(name, uuid)}`;
}

/** Share-relative path of one backup. */
export function backupRel(
	folder: string,
	name: string,
	uuid: string,
	ms: number,
): string {
	return `${machineRel(folder, name, uuid)}/${backupDirName(ms)}`;
}

/** Absolute path of a share-relative path (text only; the caller proves it with `confinedDir`). */
export function absolute(
	mount: MountName,
	rel: string,
	root: string = MOUNT_ROOT,
): string {
	return join(root, mount, rel);
}

/**
 * Splits `<folder>/<machine dir>/<yyyymmdd-hhmmss>` back into its parts; null for anything that is not that shape (a
 * path from a row that was edited by hand is never trusted).
 */
export function splitBackupRel(
	rel: string,
): { folder: string; machineDir: string; dir: string } | null {
	const parts = rel.split("/");
	if (parts.length < 3) return null;
	const dir = parts[parts.length - 1] as string;
	const machineDir = parts[parts.length - 2] as string;
	const folder = parts.slice(0, -2).join("/");
	if (!BACKUP_DIR_NAME.test(dir) || !MACHINE_DIR_NAME.test(machineDir))
		return null;
	return BackupFolder.safeParse(folder).success
		? { folder, machineDir, dir }
		: null;
}
