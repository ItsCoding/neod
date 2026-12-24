import {
	ANONYMOUS_VOLUME,
	type BackupItemKind,
	type BrowseEntry,
	DUMPS_TREE,
	HOST_TREE,
	type LeavingKind,
	leaveProblem,
	NEO_TREE,
	type RestorePointView,
	SERVER_MIRROR,
	STACK_BINDS,
	STACK_PROJECT,
	STACK_TREE,
} from "@neo/shared";

// The logic of the Browse tab apart from the screens: where each kind of backup starts, what a path is called, what cannot be
// picked and why, and which backups can be looked into. The server runs the same rules again (`leaveProblem` is the shared one).

/** Which rule a kind of item's backups follow when something leaves them; null for a machine, which is restored whole. */
export function leavingKindOf(kind: BackupItemKind): LeavingKind | null {
	if (kind === "stack" || kind === "host-folders" || kind === "neo")
		return kind;
	if (
		kind === "server-folders" ||
		kind === "server-project" ||
		kind === "server-container"
	)
		return "server";
	return null;
}

/** The kinds whose backups can be looked into (a machine is restored whole). */
export const canBrowse = (kind: BackupItemKind): boolean =>
	leavingKindOf(kind) !== null;

/** The folder a backup of this kind is browsed from. */
export function rootOf(kind: LeavingKind): string {
	return kind === "stack"
		? STACK_TREE
		: kind === "neo"
			? NEO_TREE
			: kind === "server"
				? SERVER_MIRROR
				: HOST_TREE;
}

/** Where a stack's backup keeps its database dumps (a second top folder next to the data); only a backup that holds some shows it. */
export const DUMPS_ROOT = DUMPS_TREE;

/** Whether a path of a stack's backup lies in the folder of the database dumps. */
export const inDumps = (path: string): boolean =>
	path === DUMPS_ROOT || path.startsWith(`${DUMPS_ROOT}/`);

/** The path of a folder one level up, never above the root. */
export function parentOf(root: string, path: string): string {
	if (path === root) return root;
	const cut = path.lastIndexOf("/");
	const up = cut <= 0 ? "/" : path.slice(0, cut);
	return up.length < root.length ? root : up;
}

export type Crumb = { label: string; path: string };

/** The way to a folder: the item first, then every folder on the way. */
export function crumbsOf(
	kind: LeavingKind,
	itemName: string,
	path: string,
	binds: BindNames = {},
): Crumb[] {
	const root = rootOf(kind);
	const out: Crumb[] = [{ label: itemName, path: root }];
	if ((kind === "stack" || kind === "server") && inDumps(path)) {
		out.push({ label: "Database dumps", path: DUMPS_ROOT });
		if (path !== DUMPS_ROOT)
			out.push({ label: path.slice(DUMPS_ROOT.length + 1), path });
		return out;
	}
	if (path === root || !path.startsWith(`${root}/`)) return out;
	let at = root;
	for (const part of path.slice(root.length + 1).split("/")) {
		at = `${at}/${part}`;
		out.push({ label: nameOf(kind, at, part, binds), path: at });
	}
	return out;
}

/** What folders of a stack's backup stand for: a bind mount's host folder (or file) by its key, an unnamed volume's place by its random name. */
export type BindNames = Readonly<Record<string, string>>;

/**
 * What an entry is called: the project folder of a stack is `_project` in the backup, its bind mounts are `_bind/<key>` (shown by
 * their host folder when the stack still binds it, else by the key).
 */
export function nameOf(
	kind: LeavingKind,
	path: string,
	name: string,
	binds: BindNames = {},
): string {
	if (path === DUMPS_ROOT && (kind === "stack" || kind === "server"))
		return "Database dumps";
	if (kind !== "stack") return name;
	// a volume without a name of its own: its folder is the random name, which the owner never reads
	if (path === `${STACK_TREE}/${name}` && ANONYMOUS_VOLUME.test(name))
		return binds[name] ?? "Unnamed volume";
	if (path === STACK_PROJECT) return "Project folder";
	if (path === STACK_BINDS) return "Bind mounts";
	if (
		path.startsWith(`${STACK_BINDS}/`) &&
		!path.slice(STACK_BINDS.length + 1).includes("/")
	)
		return binds[name] ?? name;
	return name;
}

const WILDCARD = /[*?[\]]/;

/** Why the picked paths cannot go to "Restore selection": a database dump is restored from its own sheet, not as files. */
export function restoreBlocker(
	kind: LeavingKind,
	paths: readonly string[],
): string | null {
	if ((kind === "stack" || kind === "server") && paths.some(inDumps))
		return "A database dump is restored from What is included, on the database's own line; here it can be downloaded";
	// rsync would read these characters in a name as a pattern, so such a file or folder is not picked out on its own
	if (kind === "server" && paths.some((p) => WILDCARD.test(p)))
		return "A name with * ? [ or ] cannot be restored on its own (rsync would read it as a pattern). It can be downloaded, or restore the folder it is in";
	return null;
}

/** Why this entry cannot be picked (downloaded or restored on its own), or null. */
export function pickBlocker(
	kind: LeavingKind,
	entry: Pick<BrowseEntry, "path" | "type">,
): string | null {
	if (entry.type === "symlink")
		return "A link is not downloaded or restored on its own";
	if (entry.type === "other")
		return "Special files are not downloaded or restored";
	return leaveProblem(kind, entry.path);
}

/** Folders only, for the tree. */
export const foldersOf = (entries: readonly BrowseEntry[]): BrowseEntry[] =>
	entries.filter((e) => e.type === "dir");

/** The backups that can be looked into, newest first (a machine's old folder backups and the like have no snapshot). */
export function browsablePoints(
	points: readonly RestorePointView[],
): RestorePointView[] {
	return points
		.filter((p) => p.snapshotId !== null)
		.sort((a, b) => b.at - a.at);
}

export const countWords = (n: number): string =>
	`${n} ${n === 1 ? "item" : "items"} selected`;

/** What the tab says above the lists, per kind. */
export function readOnlyNote(kind: LeavingKind): string {
	if (kind === "server")
		return "Read-only: the copy of the server's files as they were when the backup ran. A link of the server is kept here as an inert copy: a small file that holds where it pointed, or a link shown with its target. It is never followed, and a zip of a folder holds no links.";
	return kind === "neo"
		? "A backup of neod's own data, read-only. Only the desktop files and the notes' files can be downloaded or picked. The database, the key, the configuration file and the stack files (they hold secrets) are listed but not offered: restore neod as a whole for them."
		: "Read-only: nothing changes until you restore.";
}
