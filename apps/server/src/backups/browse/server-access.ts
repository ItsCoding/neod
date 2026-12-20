import { leaveProblem, SERVER_MIRROR } from "@neo/shared";
import {
	MANIFEST_FILE,
	type ServerManifest,
	STAGE_MOUNT,
} from "../servers/manifest.js";

// What of a server item's snapshot may be shown or taken away (B8). The shared rule (`leaveProblem("server", ...)`) says which shape a
// path must have; the backup's own manifest says which server folders it holds. Both are applied on the server whenever a listing,
// a link, a download, a list of changes or a restore of picked files is asked for: the snapshot is data, and a snapshot that holds
// more than its manifest names (neo's SSH key folder, another item's files, a forged tree) is not a way to read it.

/** The folders of the server that the manifest names. */
const rootsOf = (manifest: ServerManifest): string[] =>
	manifest.roots.map((r) => r.path);

const MIRROR_PREFIX = `${SERVER_MIRROR}/`;

/** The path of the staged manifest inside a snapshot. */
export const MANIFEST_SNAPSHOT_PATH = `${STAGE_MOUNT}/${MANIFEST_FILE}`;

/**
 * Why a folder of the snapshot may not be listed, or null: the top, the staged folder and the mirror, the folders on the way to a
 * root and what is below a root.
 */
export function serverListProblem(
	manifest: ServerManifest,
	path: string,
): string | null {
	if (path === "/" || path === STAGE_MOUNT || path === SERVER_MIRROR)
		return null;
	if (!path.startsWith(MIRROR_PREFIX))
		return "That is not a part of this server's backup";
	if (leaveProblem("server", path)) return "That is not a path of this backup";
	const server = path.slice(SERVER_MIRROR.length);
	return rootsOf(manifest).some(
		(r) =>
			server === r || server.startsWith(`${r}/`) || r.startsWith(`${server}/`),
	)
		? null
		: "That folder is not one the backup holds";
}

/** Why a file or folder may not be downloaded, compared or restored on its own, or null: below a root, or one database dump. */
export function serverTakeProblem(
	manifest: ServerManifest,
	path: string,
): string | null {
	const shape = leaveProblem("server", path);
	if (shape) return shape;
	if (!path.startsWith(MIRROR_PREFIX)) return null; // a dump
	const server = path.slice(SERVER_MIRROR.length);
	return rootsOf(manifest).some(
		(r) => server === r || server.startsWith(`${r}/`),
	)
		? null
		: "That is not a folder this backup holds";
}

/** The target of a link as the server had it: rsync's `--munge-links` put this in front of every target in the mirror. */
export const MUNGED_PREFIX = "/rsyncd-munged/";
export const unmunge = (target: string): string =>
	target.startsWith(MUNGED_PREFIX)
		? target.slice(MUNGED_PREFIX.length)
		: target;
