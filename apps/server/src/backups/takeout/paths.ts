import { constants } from "node:fs";
import {
	access,
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
} from "node:fs/promises";
import { join } from "node:path";
import {
	type ICloudDisk,
	ICloudFolder,
	MOUNT_ROOT,
	TAKEOUT_ERROR_TEXT,
	TAKEOUT_LOCAL_ROOT,
	type TakeoutErrorCode,
	type TakeoutFolderList,
	type TakeoutLocation,
	takeoutPlace,
} from "@neo/shared";
import { FilesFailure } from "../../files/service.js";
import { findMount } from "../../mountinfo.js";
import { onShare } from "../../storage/browse.js";
import {
	diskOf,
	diskOfTarget,
	overlaps,
	type PathDeps,
} from "../icloud/paths.js";

// Where the Takeout is and where its copy goes. The server checks a folder when it is chosen and the job checks it again before
// every run; the worker checks once more inside the container (marker, the folder's identity). The source is only ever read:
// nothing here opens it for writing.

export type { PathDeps };
export { diskOf, overlaps };

export interface TakeoutRoots {
	/** Folders on this host (`/srv/takeout`, made by the installer for neo). */
	local: string;
	/** Where neo mounts NAS shares (`/mnt/neo`). */
	shares: string;
}

export const DEFAULT_ROOTS: TakeoutRoots = {
	local: TAKEOUT_LOCAL_ROOT,
	shares: MOUNT_ROOT,
};

export class TakeoutError extends Error {
	constructor(
		readonly code: TakeoutErrorCode,
		message: string = TAKEOUT_ERROR_TEXT[code],
	) {
		super(message);
	}
}

/**
 * The folder a job unit may write below: the share's mount, or `/srv/takeout`; null for the home folder (neo never writes there:
 * the worker, as the login user, does).
 */
export const rootOf = (
	roots: TakeoutRoots,
	d: { place?: "home" | "share" | undefined; share: string | null },
): string | null => {
	const place = takeoutPlace(d);
	if (place === "home") return null;
	return place === "local" ? roots.local : join(roots.shares, d.share ?? "");
};

const noHome = () =>
	new TakeoutError(
		"storage_unavailable",
		"The home folder is not available on this host.",
	);

/** A refusal or failure of the file helper, in words for the owner (they carry no secret). */
function homeFailure(error: unknown): never {
	if (error instanceof TakeoutError) throw error;
	if (error instanceof FilesFailure && error.filesCode === "INVALID")
		throw new TakeoutError("internal", error.message);
	if (error instanceof FilesFailure && error.filesCode === "NOT_FOUND")
		throw new TakeoutError("internal", "That folder does not exist.");
	throw new TakeoutError("storage_unavailable");
}

/**
 * The folder of a location: `path` is what the file helper calls it, `host` where Docker mounts it from (the same, except on the
 * mock host). A folder in the home folder is named through the file helper: neo.service is shut out of `/home`.
 */
export async function locationPlace(
	deps: TakeoutDeps,
	d: TakeoutLocation,
): Promise<{ path: string; host: string }> {
	if (takeoutPlace(d) === "home") {
		if (!deps.home) throw noHome();
		const base = (await deps.home.targets.home().catch(homeFailure)).path;
		const path = join(base, d.folder);
		return { path, host: deps.home.hostPath?.(path) ?? path };
	}
	const path = join(rootOf(deps.roots, d) ?? "", d.folder);
	return { path, host: path };
}

/** The folder of a location that is not in the home folder (a share, or the legacy `/srv/takeout`). */
export const locationPath = (roots: TakeoutRoots, d: TakeoutLocation) => {
	const root = rootOf(roots, d);
	if (root === null)
		throw new Error("A folder in the home folder needs locationPlace");
	return join(root, d.folder);
};

/** The path of a location for a comparison or a check, wherever it is. */
export const pathOf = (deps: TakeoutDeps, d: TakeoutLocation) =>
	locationPlace(deps, d).then((p) => p.path);

/** The folders must not lie inside each other (the Takeout, neo's copy of it, the iCloud archive): `overlap` when two do. */
export function overlapRefused(
	paths: readonly string[],
): TakeoutErrorCode | null {
	for (let i = 0; i < paths.length; i++)
		for (let j = i + 1; j < paths.length; j++) {
			const a = paths[i];
			const b = paths[j];
			if (a !== undefined && b !== undefined && overlaps(a, b))
				return "overlap";
		}
	return null;
}

const MARKER = ".neo-takeout";
/** What an unused archive folder may already hold (made by an earlier try, empty). */
const CONTENT = ["Library", "Immich", ".neo"];
const SYSTEM = new Set(["lost+found", "#recycle", "@eaDir", ".Trash-1000"]);
const SHARE_TYPES = new Set(["nfs", "nfs4", "cifs", "smb3"]);
const MS = 8000;
const ID = /^[0-9a-f]{20}$/;

export type TakeoutDeps = Omit<PathDeps, "roots"> & { roots: TakeoutRoots };

const read = (deps: TakeoutDeps) =>
	deps.mountinfo?.() ?? readFile("/proc/self/mountinfo", "utf8");

/** The share must be mounted: its empty mount point on the system disk is never read or written. */
async function shareUp(deps: TakeoutDeps, share: string): Promise<void> {
	const mount = findMount(await read(deps), join(deps.roots.shares, share));
	if (!mount || !SHARE_TYPES.has(mount.fstype))
		throw new TakeoutError("storage_unavailable");
}

/** The real folder of a root or below it: a link anywhere on the way is refused. */
async function realFolder(
	deps: TakeoutDeps,
	share: string | null,
	path: string,
) {
	const name = share ?? "local";
	if (share !== null) await shareUp(deps, share);
	let real: string;
	try {
		const root = share === null ? deps.roots.local : deps.roots.shares;
		const base = await onShare(name, realpath(root), MS);
		real = await onShare(name, realpath(path), MS);
		if (real !== base + path.slice(root.length))
			throw new TakeoutError("source_link");
		if (!(await onShare(name, stat(real), MS)).isDirectory())
			throw new TakeoutError("internal", "That is not a folder.");
	} catch (error) {
		if (error instanceof TakeoutError) throw error;
		if ((error as { code?: string }).code === "NOT_FOUND")
			throw new TakeoutError("internal", "That folder does not exist.");
		throw new TakeoutError("storage_unavailable");
	}
	return real;
}

export interface FolderCheck {
	/** Where Docker mounts it from. */
	path: string;
	/** The folder's identity, so that it cannot be swapped in between; null where neo cannot look (the home folder). */
	ino: number | null;
	dev: number | null;
}

/**
 * A folder in the home folder, looked at through `HomeTargets` only (no link on the way, no dot folder, never the home folder
 * itself) and listed through the file helper. neo never opens it.
 */
async function homeFolder(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
): Promise<{ path: string; host: string; names: string[] }> {
	const home = deps.home;
	if (!home) throw noHome();
	const place = await locationPlace(deps, loc);
	try {
		if (!(await home.targets.check(place.path)).exists)
			throw new TakeoutError("internal", "That folder does not exist.");
		const names = (await home.files.list(place.path)).entries.map(
			(e) => e.name,
		);
		return { ...place, names };
	} catch (error) {
		return homeFailure(error);
	}
}

/**
 * The folder of a run in a job process, which cannot look into the home folder: the server did when the job was started, and the
 * path the job was given is what that look found. A folder in the home folder is taken as given (it must still end in the chosen
 * folder); the worker checks the marker and the rest inside the container. Anything else is looked at again.
 */
export async function recheck(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
	given: string,
	look: () => Promise<FolderCheck>,
	changed: string,
): Promise<FolderCheck> {
	if (takeoutPlace(loc) === "home" && !deps.home) {
		if (!given.endsWith(`/${loc.folder}`)) throw new Error(changed);
		return { path: given, ino: null, dev: null };
	}
	const found = await look();
	if (found.path !== given) throw new Error(changed);
	return found;
}

/** The Takeout folder, ready to be read: there, a real folder (no link on the way), readable. Its content is the survey's to judge. */
export async function checkSource(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
): Promise<FolderCheck> {
	if (takeoutPlace(loc) === "home") {
		const found = await homeFolder(deps, loc);
		return { path: found.host, ino: null, dev: null };
	}
	const real = await realFolder(deps, loc.share, locationPath(deps.roots, loc));
	try {
		await (deps.access ?? access)(real, constants.R_OK | constants.X_OK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM")
			throw new TakeoutError(
				"internal",
				"neod cannot read that folder. A NAS share must let the neo user read it.",
			);
		throw new TakeoutError("storage_unavailable");
	}
	const info = await stat(real);
	return { path: real, ino: info.ino, dev: info.dev };
}

/** What the archive's marker says: the id, or null when it is not a marker of ours. */
function markerId(text: string): string | null {
	try {
		const value: unknown = JSON.parse(text);
		const id =
			typeof value === "object" && value !== null && "id" in value
				? (value as { id: unknown }).id
				: null;
		return typeof id === "string" && ID.test(id) ? id : null;
	} catch {
		return null;
	}
}

/**
 * The folder of neo's copy, ready to be written: there, writable, and either empty or this copy's folder (its marker holds the
 * id the settings remember; `archiveId` null: the folder must be empty, no copy of ours is known yet).
 */
export async function checkArchive(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
	archiveId: string | null,
): Promise<FolderCheck> {
	if (takeoutPlace(loc) === "home")
		return checkHomeArchive(deps, loc, archiveId);
	const real = await realFolder(deps, loc.share, locationPath(deps.roots, loc));
	try {
		await (deps.access ?? access)(
			real,
			constants.W_OK | constants.R_OK | constants.X_OK,
		).catch((error: NodeJS.ErrnoException) => {
			// neo.service sees the file system read-only: EROFS says nothing there, the job (which can write) checks again
			if (!(deps.sandboxed && error.code === "EROFS")) throw error;
		});
		const marker = await readFile(join(real, MARKER), "utf8").catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			},
		);
		if (marker !== null) {
			if (archiveId === null || markerId(marker) !== archiveId)
				throw new TakeoutError("archive_other");
		} else if (archiveId !== null) {
			throw new TakeoutError("archive_missing");
		} else {
			for (const entry of await readdir(real, { withFileTypes: true })) {
				if (SYSTEM.has(entry.name)) continue;
				const unused =
					CONTENT.includes(entry.name) &&
					entry.isDirectory() &&
					(await readdir(join(real, entry.name))).length === 0;
				if (!unused) throw new TakeoutError("archive_not_empty");
			}
		}
	} catch (error) {
		if (error instanceof TakeoutError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM" || code === "EROFS")
			throw new TakeoutError(
				"internal",
				"neod cannot write into that folder. A NAS share must let the neo user write.",
			);
		throw new TakeoutError("storage_unavailable");
	}
	const info = await stat(real);
	return { path: real, ino: info.ino, dev: info.dev };
}

/**
 * The copy in the home folder, through the file helper: its marker is there (the worker compares its id inside the container, where
 * the folder can be read) or the folder is empty. The same answers as for a share.
 */
async function checkHomeArchive(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
	archiveId: string | null,
): Promise<FolderCheck> {
	const home = deps.home;
	if (!home) throw noHome();
	const found = await homeFolder(deps, loc);
	try {
		const marked = found.names.includes(MARKER);
		if (marked) {
			if (archiveId === null) throw new TakeoutError("archive_other");
		} else if (archiveId !== null) {
			throw new TakeoutError("archive_missing");
		} else {
			for (const name of found.names) {
				if (SYSTEM.has(name)) continue;
				const unused =
					CONTENT.includes(name) &&
					(await home.files.list(join(found.path, name))).entries.length === 0;
				if (!unused) throw new TakeoutError("archive_not_empty");
			}
		}
	} catch (error) {
		return homeFailure(error);
	}
	return { path: found.host, ino: null, dev: null };
}

/** The disk the copy is on, when neo's own disk may be the same one (this host, or the home folder); null for a share. */
export async function archiveDisk(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
	path: string,
): Promise<ICloudDisk | null> {
	const place = takeoutPlace(loc);
	if (place === "share") return null;
	if (place === "home")
		return diskOfTarget(deps as PathDeps, {
			place: "home",
			share: null,
			folder: loc.folder,
		});
	return diskOf(deps as PathDeps, path).catch(() => null);
}

/** The folders one level below `folder` (empty: the root), those that can be chosen. */
export async function listFolders(
	deps: TakeoutDeps,
	where: Pick<TakeoutLocation, "place" | "share"> | string | null,
	folder: string,
): Promise<TakeoutFolderList> {
	// a share name (or null: `/srv/takeout`) alone is what the folders of an earlier release were asked with
	if (where === null || typeof where === "string") where = { share: where };
	const { share } = where;
	if (takeoutPlace(where) === "home") {
		const home = deps.home;
		if (!home) throw noHome();
		try {
			const base = (await home.targets.home()).path;
			const path = folder === "" ? base : join(base, folder);
			if (folder !== "") await home.targets.check(path);
			const entries = (await home.files.list(path)).entries;
			return {
				path,
				folders: entries
					.filter(
						(e) => e.type === "dir" && ICloudFolder.safeParse(e.name).success,
					)
					.map((e) => e.name)
					.sort((a, b) => a.localeCompare(b))
					.slice(0, 1000),
				disk: await diskOfTarget(deps as PathDeps, {
					place: "home",
					share: null,
					folder: folder === "" ? "." : folder,
				}),
			};
		} catch (error) {
			return homeFailure(error);
		}
	}
	const path = join(rootOf(deps.roots, where) ?? "", folder);
	const real = await realFolder(deps, share, path);
	const entries = await onShare(
		share ?? "local",
		readdir(real, { withFileTypes: true }),
		MS,
	);
	const folders = entries
		.filter((e) => e.isDirectory() && ICloudFolder.safeParse(e.name).success)
		.map((e) => e.name)
		.sort((a, b) => a.localeCompare(b))
		.slice(0, 1000);
	return {
		path,
		folders,
		disk:
			share === null
				? await diskOf(deps as PathDeps, real).catch(() => null)
				: null,
	};
}

/** Makes `folder` below the share or `/srv/takeout`, one plain folder at a time, never through a link. */
export async function makeFolder(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
): Promise<string> {
	const { share, folder } = loc;
	if (takeoutPlace(loc) === "home") {
		// the login user makes it, one level at a time (the file helper refuses links and dot folders)
		if (!deps.home) throw noHome();
		try {
			await deps.home.targets.prepare(ICloudFolder.parse(folder));
		} catch (error) {
			return homeFailure(error);
		}
		return (await locationPlace(deps, loc)).host;
	}
	let path = rootOf(deps.roots, loc) ?? "";
	await realFolder(deps, share, path);
	for (const part of ICloudFolder.parse(folder).split("/")) {
		path = join(path, part);
		// a job unit runs with umask 0077, and `/srv/takeout` is read by the login user through its group
		const umask = process.umask(0o027);
		try {
			await mkdir(path, { mode: 0o750 }).finally(() => process.umask(umask));
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST")
				throw new TakeoutError(
					"internal",
					code === "EACCES" || code === "EPERM" || code === "EROFS"
						? "neod cannot create a folder there. A NAS share must let the neo user write."
						: "The folder could not be created.",
				);
		}
		if (!(await lstat(path)).isDirectory())
			throw new TakeoutError("internal", "That name is not a folder.");
	}
	return path;
}
