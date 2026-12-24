/**
 * The addresses of the Files app. Kept apart from the page so the page table (and every app that links into Files) can
 * build them without loading the file browser.
 */

/**
 * A link into Files: the folder (`path`) and, optionally, the `instance` token of the Files window it is meant for. Without
 * an instance the link opens a new Files window; with one it comes to that window (or opens it again, from a saved layout).
 */
export function filesHref(
	path: string | undefined,
	instance: string | undefined,
): string {
	const query = new URLSearchParams();
	if (path !== undefined) query.set("path", path);
	if (instance !== undefined) query.set("instance", instance);
	const text = query.toString();
	return text ? `/files?${text}` : "/files";
}

/**
 * What a Files window shows: which window it is, the folder, the open file, the folder of the second pane when the window is
 * split and, for a machine's files, the machine and the session; for a saved server's, the server (and the session when they
 * were opened from one of its terminals).
 */
export interface FilesView {
	/** Tells the windows of Files apart (it is part of the window's key); the phone has one Files and ignores it. */
	instance?: string;
	path?: string;
	file?: string;
	/** The folder of the second pane: present means the window is split. */
	split?: string;
	/** The machine whose files these are, by name. */
	target?: string;
	/** A disk of that machine: its page instead of its files. Never with a path, a file, a split or a session. */
	disk?: string;
	/** The terminal session the files were opened from. */
	session?: string;
	/** The saved server whose files these are. */
	server?: string;
	/** The group of Docker volumes shown (`stack:x`, `unused`, …). */
	volumes?: string;
	/** The volume looked into; `path` is the folder in it. */
	volume?: string;
}

/** The router reads a query value as JSON where it can: a name that would be read as something else is written as JSON. */
const asText = (name: string) => {
	try {
		JSON.parse(name);
		return JSON.stringify(name);
	} catch {
		return name;
	}
};

/** The address a Files window keeps for what it shows (its `instance` first, so a reload finds the same window). */
export function filesAddress(shown: FilesView): string {
	const query = new URLSearchParams();
	if (shown.instance !== undefined) query.set("instance", shown.instance);
	// a machine may be called `2026`: unmarked it would be read as a number and dropped, which shows this server's files
	if (shown.target !== undefined) query.set("target", asText(shown.target));
	if (shown.disk !== undefined) query.set("disk", asText(shown.disk));
	if (shown.server !== undefined) query.set("server", shown.server);
	if (shown.volumes !== undefined) query.set("volumes", shown.volumes);
	if (shown.volume !== undefined) query.set("volume", asText(shown.volume));
	if (shown.path !== undefined) query.set("path", shown.path);
	if (shown.file !== undefined) query.set("file", shown.file);
	if (shown.split !== undefined) query.set("split", shown.split);
	if (shown.session !== undefined) query.set("session", shown.session);
	const text = query.toString();
	return text ? `/files?${text}` : "/files";
}

/**
 * A link to the files of a machine, as the Terminal's Files button of a machine session makes it: the machine, the folder the
 * session is in and the session (which is how the server finds the machine and whether this device controls it).
 */
export function filesRemoteHref(
	target: string,
	path: string | undefined,
	session?: string,
): string {
	return filesAddress({ target, path, session });
}

/** "Files" at the top of a tree, "Files: <folder>" in one; a machine's files say which machine. */
export const filesTitle = (search: {
	path?: string;
	target?: string;
	disk?: string;
}) => {
	if (search.target && search.disk)
		return `Files: ${search.target} ${search.disk}`;
	const folder = search.path?.split("/").filter(Boolean).pop();
	const where = search.target ? ` on ${search.target}` : "";
	return folder ? `Files${where}: ${folder}` : `Files${where}`;
};
