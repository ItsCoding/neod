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
	ICloudFolder,
	MOUNT_ROOT,
	TAKEOUT_ERROR_TEXT,
	TAKEOUT_LOCAL_ROOT,
	type TakeoutErrorCode,
	type TakeoutFolderList,
	type TakeoutLocation,
} from "@neo/shared";
import { findMount } from "../../mountinfo.js";
import { onShare } from "../../storage/browse.js";
import { diskOf, overlaps, type PathDeps } from "../icloud/paths.js";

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

export const rootOf = (roots: TakeoutRoots, d: { share: string | null }) =>
	d.share === null ? roots.local : join(roots.shares, d.share);

export const locationPath = (roots: TakeoutRoots, d: TakeoutLocation) =>
	join(rootOf(roots, d), d.folder);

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
	path: string;
	ino: number;
	dev: number;
}

/** The Takeout folder, ready to be read: there, a real folder (no link on the way), readable. Its content is the survey's to judge. */
export async function checkSource(
	deps: TakeoutDeps,
	loc: TakeoutLocation,
): Promise<FolderCheck> {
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

/** The folders one level below `folder` (empty: the root), those that can be chosen. */
export async function listFolders(
	deps: TakeoutDeps,
	share: string | null,
	folder: string,
): Promise<TakeoutFolderList> {
	const path = join(rootOf(deps.roots, { share }), folder);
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
	let path = rootOf(deps.roots, loc);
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
