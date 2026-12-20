import { z } from "zod";
import { NormalisedAbsolutePath } from "./terminal.js";

// A path INSIDE a restic snapshot, never a path of this host. Kept apart from `backup-browse.ts` so that `backup-items.ts` (the
// restore request) and the browse procedures can both use it without importing each other.

/**
 * A path inside a snapshot: absolute, normalised (no `.`, `..` or empty segment, no trailing slash), at most 4096 characters and
 * printable (no NUL, no control character, no line or paragraph separator). `/` is the top of the snapshot. It ends up on the
 * command line of restic, so nothing else gets through.
 */
export const SnapshotPath = NormalisedAbsolutePath;
export type SnapshotPath = z.infer<typeof SnapshotPath>;

/** A path someone picked to download or restore: anything but the top of the snapshot. */
export const SnapshotSelectionPath = SnapshotPath.refine((p) => p !== "/", {
	message: "pick a file or folder, not the top of the backup",
});
export type SnapshotSelectionPath = z.infer<typeof SnapshotSelectionPath>;

/** At most this many paths in one download or one restore of files. */
export const MAX_SELECTION = 100;

/** `path` is `root` or below it. */
export const isInside = (path: string, root: string): boolean =>
	path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** Drops duplicates and every path that lies inside another path of the list. The order is kept. */
export function pruneSelection(paths: readonly string[]): string[] {
	const unique = [...new Set(paths)];
	return unique.filter(
		(p) => !unique.some((other) => other !== p && isInside(p, other)),
	);
}

/**
 * A selection of files and folders: at least one, at most `MAX_SELECTION`; no path twice and none inside another (the outer one
 * covers it, and restic would restore it twice).
 */
export const SnapshotSelection = z
	.array(SnapshotSelectionPath)
	.min(1)
	.max(MAX_SELECTION)
	.transform((paths) => pruneSelection(paths));
export type SnapshotSelection = z.output<typeof SnapshotSelection>;
