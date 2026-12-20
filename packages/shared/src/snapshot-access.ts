import { BindKey, hostPathProblem } from "./backup-paths.js";
import { RemotePath } from "./backup-servers.js";
import { VolumeName } from "./docker.js";
import { isInside } from "./snapshot-paths.js";

// One rule for what may leave a backup through a download or a restore of single files, per kind of item. The server runs it when a
// link is made, when it is used, when a restore is planned and again inside the restore job; the Browse tab runs the same function to
// show what is not offered (the server never trusts that).

/** Where each kind of snapshot keeps its data, as paths inside the snapshot. */
export const HOST_TREE = "/host";
export const STACK_TREE = "/data";
export const STACK_PROJECT = `${STACK_TREE}/_project`;
export const NEO_TREE = "/neo-self";

/** Where a stack's snapshot keeps its bind mounts: `/data/_bind/<key>`, a folder or one file (`bindKey` names it). */
export const STACK_BINDS = `${STACK_TREE}/_bind`;
export const bindSnapshotPath = (key: string): string =>
	`${STACK_BINDS}/${key}`;
/** The tag of a snapshot that holds the bind mount with this key. */
export const BIND_TAG_PREFIX = "bind:";
export const bindTag = (key: string): string => `${BIND_TAG_PREFIX}${key}`;
/** The keys of the bind mounts a snapshot's tags name (only well-formed keys). */
export const bindKeysOfTags = (tags: readonly string[]): string[] =>
	tags
		.filter((t) => t.startsWith(BIND_TAG_PREFIX))
		.map((t) => t.slice(BIND_TAG_PREFIX.length))
		.filter((k) => BindKey.safeParse(k).success);

/** Where a stack's snapshot keeps the database dumps (`<service>.sql.gz`, one file each). */
export const DUMPS_TREE = "/dumps";
/** The path of a service's dump inside a stack's snapshot. */
export const dumpSnapshotPath = (service: string): string =>
	`${DUMPS_TREE}/${service}.sql.gz`;
const DUMP_FILE = /^\/dumps\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}\.sql\.gz$/;

/**
 * The only parts of a backup of neo that may leave through a download or a restore of single files: what an owner uploaded (desktop
 * wallpaper and icons) and the notes' files. Everything else holds secrets or may come to hold them: the database (password hash,
 * sealed secrets, second-factor seeds), the vault key, the configuration file and the stack files (a deploy writes the clear values of
 * a stack's secrets and the interpolated model next to its compose file, and the project's `.env`). It is a list of what is safe
 * and not a list of what is not, so that a part that neo's backup gains later stays withheld until someone judges it. The names of
 * the rest can be listed; neo is restored as a whole for them (as a copy to look at, or in place).
 */
export const NEO_SAFE_TREES: readonly string[] = [
	`${NEO_TREE}/desktop`,
	`${NEO_TREE}/notes-files`,
];

/** Where a server item's snapshot keeps the rsync mirror: `/mirror/<server path>` (see `servers/manifest.ts`). */
export const SERVER_MIRROR = "/mirror";

export type LeavingKind = "stack" | "host-folders" | "neo" | "server";

/**
 * Why the file or folder at `path` of a snapshot of this kind may not be downloaded or restored on its own, or null. `denied` is the
 * repository's own share mount (no host folder may lie in it), as for the host-folder items.
 */
export function leaveProblem(
	kind: LeavingKind,
	path: string,
	denied: readonly string[] = [],
): string | null {
	if (kind === "neo") {
		if (!isInside(path, NEO_TREE) || path === NEO_TREE)
			return "That is not a part of neod's backup";
		if (!NEO_SAFE_TREES.some((t) => isInside(path, t)))
			return "That part of neod's backup holds its secrets; restore neod as a whole to get it";
		return null;
	}
	if (kind === "server") {
		// a file or folder of the copy of the server, or one database dump; never the manifest or anything else of the staged folder.
		// Which server folders the backup holds is the manifest's say (the server checks it); this is the shape every path must have.
		if (DUMP_FILE.test(path)) return null;
		if (!path.startsWith(`${SERVER_MIRROR}/`))
			return "That is not a part of this server's backup";
		return RemotePath.safeParse(path.slice(SERVER_MIRROR.length)).success
			? null
			: "That is not a path of this server's backup";
	}
	if (kind === "host-folders") {
		if (!path.startsWith(`${HOST_TREE}/`))
			return "That is not a folder of this host";
		const problem = hostPathProblem(path.slice(HOST_TREE.length), denied);
		return problem ? `${problem}; it is not restored on its own` : null;
	}
	// a stack: a volume, the project folder, or one database dump (data like the volumes', never credentials)
	if (DUMP_FILE.test(path)) return null;
	const rest = path.startsWith(`${STACK_TREE}/`)
		? path.slice(STACK_TREE.length + 1)
		: "";
	const parts = rest.split("/");
	const root = parts[0] ?? "";
	if (
		path
			.split("/")
			.slice(1)
			.some((s) => s === "" || s === "." || s === "..")
	)
		return "That is not a part of this stack's backup";
	if (root === "_bind") {
		// a bind mount: its key names it; the folder that holds the keys is not something to take away
		return BindKey.safeParse(parts[1]).success
			? null
			: "That is not a bind mount of this stack's backup";
	}
	if (
		root === "" ||
		(root !== "_project" && !VolumeName.safeParse(root).success)
	)
		return "That is not a part of this stack's backup";
	return null;
}
