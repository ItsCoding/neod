import { NOTES_NAS_FOLDER } from "@neo/shared";

// Reading /proc/self/mountinfo: what is mounted where, as the reading process sees it. Pure functions over the text, so the
// neo process (does the Notes folder show up?) and the root helper (did the bind come out as intended?) judge a mount by the
// same rule.

export interface MountInfoEntry {
	/** The mount's number: what `fdinfo` of an open file names as `mnt_id`. */
	id: number;
	/** The root of the mount inside its file system (NFS always prints `/`, also for a bound folder). */
	root: string;
	mountPoint: string;
	fstype: string;
	source: string;
	/** `major:minor` of the file system's device (two mounts of the same device have the same value). */
	dev: string;
}

const OCTAL_ESCAPE = /\\([0-7]{3})/g;
const unescapeMountinfo = (v: string): string =>
	v.replace(OCTAL_ESCAPE, (_m, oct: string) =>
		String.fromCharCode(Number.parseInt(oct, 8)),
	);

/** Every well-formed line of a mountinfo text, in the order the kernel lists them (a later line stacks on an earlier one). */
export function parseMountinfo(text: string): MountInfoEntry[] {
	const entries: MountInfoEntry[] = [];
	for (const line of text.split("\n")) {
		const parts = line.split(" ");
		const dash = parts.indexOf("-");
		if (dash < 6 || parts.length < dash + 3) continue;
		entries.push({
			id: Number(parts[0]),
			root: unescapeMountinfo(parts[3] as string),
			mountPoint: unescapeMountinfo(parts[4] as string),
			fstype: parts[dash + 1] as string,
			source: unescapeMountinfo(parts[dash + 2] as string),
			dev: parts[2] as string,
		});
	}
	return entries;
}

/** The mount at `path` in a mountinfo text (the last one wins, like in the kernel's stacking), or null. */
export function findMount(text: string, path: string): MountInfoEntry | null {
	let found: MountInfoEntry | null = null;
	for (const entry of parseMountinfo(text))
		if (entry.mountPoint === path) found = entry;
	return found;
}

export const trimSlash = (p: string): string => p.replace(/\/+$/, "");

/**
 * Whether a mount is the neo-notes folder of the NFS export `shareSource` (`server:/export`), as the kernel prints it.
 * NFS prints `/` as the root of every mount (`nfs_show_path`) and the path of the mount's own root directory as the source
 * (`nfs_show_devname`): a bind of `<share>/neo-notes` reads root `/` and source `server:/export/neo-notes`. The source must
 * be exactly that (no prefix match: `server:/export/neo-notes-evil` and `server:/export/neo-notes/sub` are other folders).
 */
export function isShareFolder(
	bound: MountInfoEntry | null,
	shareSource: string,
	/** The folder of the export that was bound; Memory's is `<box>/memory`. */
	folder: string = NOTES_NAS_FOLDER,
): boolean {
	if (bound === null) return false;
	if (!bound.fstype.startsWith("nfs")) return false;
	return (
		bound.root === "/" &&
		trimSlash(bound.source) === `${trimSlash(shareSource)}/${folder}`
	);
}
