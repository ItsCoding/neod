import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
	statfs,
} from "node:fs/promises";
import { join } from "node:path";
import {
	ICLOUD_ERROR_TEXT,
	ICLOUD_LOCAL_ROOT,
	type ICloudDestination,
	type ICloudDisk,
	type ICloudErrorCode,
	ICloudFolder,
	icloudReserve,
	MOUNT_ROOT,
} from "@neo/shared";
import { findMount } from "../../mountinfo.js";
import { onShare } from "../../storage/browse.js";

// Where the archive is. The server checks a folder when it is chosen and the job checks it again before every run; the
// worker checks once more inside the container (marker, the folder's identity, the share's file system).

export interface ICloudRoots {
	/** Archives on this host (`/srv/icloud`, made by the installer for neo). */
	local: string;
	/** Where neo mounts NAS shares (`/mnt/neo`). */
	shares: string;
}

export const DEFAULT_ROOTS: ICloudRoots = {
	local: ICLOUD_LOCAL_ROOT,
	shares: MOUNT_ROOT,
};

export class ICloudError extends Error {
	constructor(
		readonly code: ICloudErrorCode,
		message: string = ICLOUD_ERROR_TEXT[code],
	) {
		super(message);
	}
}

export const rootOf = (roots: ICloudRoots, d: { share: string | null }) =>
	d.share === null ? roots.local : join(roots.shares, d.share);

export const destinationPath = (roots: ICloudRoots, d: ICloudDestination) =>
	join(rootOf(roots, d), d.folder);

export const overlaps = (a: string, b: string): boolean =>
	a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** The same as `digest` of the worker's `archive.py`: who the archive belongs to, without saying the address. */
export const accountDigest = (email: string): string =>
	createHash("sha256").update(email).digest("hex").slice(0, 20);

const MARKER = ".neo-account";
const CONTENT = ["Photos", "Hidden", "Shared Albums", "Drive", ".neo"];
const SYSTEM = new Set(["lost+found", "#recycle", "@eaDir", ".Trash-1000"]);
const SHARE_TYPES = new Set(["nfs", "nfs4", "cifs", "smb3"]);
const MS = 8000;

export interface PathDeps {
	roots: ICloudRoots;
	mountinfo?: () => Promise<string>;
	/**
	 * Set where the caller only looks: neo.service sees the file system read-only (`ProtectSystem=strict`), so EROFS says
	 * nothing there. Linux reports it only after the permissions passed; the job, which can write, checks again.
	 */
	sandboxed?: boolean;
	access?: typeof access;
	/** Folders of neo itself: an archive on the same disk as one of them may not fill it. */
	systemPaths?: readonly string[];
	/** Tests: a disk of a size they choose. */
	statfs?: (
		path: string,
	) => Promise<{ blocks: number; bsize: number; bavail: number }>;
}

const SYSTEM_PATHS = ["/", "/var/lib/neo", "/var/lib/docker"];

/** Free and total space of the disk of a folder on this host, and what a run keeps free there. */
export async function diskOf(
	deps: PathDeps,
	path: string,
): Promise<ICloudDisk> {
	const [space, here] = await Promise.all([
		(deps.statfs ?? statfs)(path),
		stat(path),
	]);
	let withNeo = false;
	for (const other of deps.systemPaths ?? SYSTEM_PATHS)
		if ((await stat(other).catch(() => null))?.dev === here.dev) withNeo = true;
	const totalBytes = space.blocks * space.bsize;
	return {
		freeBytes: space.bavail * space.bsize,
		totalBytes,
		reserveBytes: icloudReserve(totalBytes, withNeo),
		withNeo,
	};
}

const read = (deps: PathDeps) =>
	deps.mountinfo?.() ?? readFile("/proc/self/mountinfo", "utf8");

/** The share must be mounted: its empty mount point on the system disk is never written. */
async function shareUp(deps: PathDeps, share: string): Promise<void> {
	const mount = findMount(await read(deps), join(deps.roots.shares, share));
	if (!mount || !SHARE_TYPES.has(mount.fstype))
		throw new ICloudError("storage_unavailable");
}

/** The real folder of a root or below it: a link anywhere on the way is refused. */
async function realFolder(deps: PathDeps, share: string | null, path: string) {
	const name = share ?? "local";
	if (share !== null) await shareUp(deps, share);
	let real: string;
	try {
		const root = share === null ? deps.roots.local : deps.roots.shares;
		const base = await onShare(name, realpath(root), MS);
		real = await onShare(name, realpath(path), MS);
		if (real !== base + path.slice(root.length))
			throw new ICloudError(
				"filesystem",
				"The folder must not be, or go through, a symbolic link.",
			);
		if (!(await onShare(name, stat(real), MS)).isDirectory())
			throw new ICloudError("filesystem", "That is not a folder.");
	} catch (error) {
		if (error instanceof ICloudError) throw error;
		if ((error as { code?: string }).code === "NOT_FOUND")
			throw new ICloudError("filesystem", "That folder does not exist.");
		throw new ICloudError("storage_unavailable");
	}
	return real;
}

export interface ArchiveCheck {
	path: string;
	ino: number;
	dev: number;
}

/** The archive folder, ready to be written: there, writable, and either empty or this account's archive. */
export async function checkArchive(
	deps: PathDeps,
	destination: ICloudDestination,
	account: { email: string; initialised: boolean },
): Promise<ArchiveCheck> {
	const path = destinationPath(deps.roots, destination);
	const real = await realFolder(deps, destination.share, path);
	try {
		await (deps.access ?? access)(
			real,
			constants.W_OK | constants.R_OK | constants.X_OK,
		).catch((error: NodeJS.ErrnoException) => {
			if (!(deps.sandboxed && error.code === "EROFS")) throw error;
		});
		const marker = await readFile(join(real, MARKER), "utf8").catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			},
		);
		if (marker !== null) {
			if (marker.trim() !== JSON.stringify(accountDigest(account.email)))
				throw new ICloudError("archive_account");
		} else if (account.initialised) {
			throw new ICloudError("archive_missing");
		} else {
			for (const entry of await readdir(real, { withFileTypes: true })) {
				if (SYSTEM.has(entry.name)) continue;
				const unused =
					CONTENT.includes(entry.name) &&
					entry.isDirectory() &&
					(await readdir(join(real, entry.name))).length === 0;
				if (!unused) throw new ICloudError("archive_not_empty");
			}
		}
	} catch (error) {
		if (error instanceof ICloudError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM" || code === "EROFS")
			throw new ICloudError(
				"filesystem",
				"neod cannot write into that folder. A NAS share must let the neo user write.",
			);
		throw new ICloudError("storage_unavailable");
	}
	const info = await stat(real);
	return { path: real, ino: info.ino, dev: info.dev };
}

/** The folders one level below `folder` (empty: the root), those that can be chosen. */
export async function listFolders(
	deps: PathDeps,
	share: string | null,
	folder: string,
): Promise<{ path: string; folders: string[]; disk: ICloudDisk | null }> {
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
		disk: share === null ? await diskOf(deps, real).catch(() => null) : null,
	};
}

/** Makes `folder` below the share or `/srv/icloud`, one plain folder at a time, never through a link. */
export async function makeFolder(
	deps: PathDeps,
	destination: ICloudDestination,
): Promise<string> {
	const { share, folder } = destination;
	let path = rootOf(deps.roots, destination);
	await realFolder(deps, share, path);
	for (const part of ICloudFolder.parse(folder).split("/")) {
		path = join(path, part);
		// a job unit runs with umask 0077, and `/srv/icloud` is read by the login user through its group
		const umask = process.umask(0o027);
		try {
			await mkdir(path, { mode: 0o750 }).finally(() => process.umask(umask));
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST")
				throw new ICloudError(
					"filesystem",
					code === "EACCES" || code === "EPERM" || code === "EROFS"
						? "neod cannot create a folder there. A NAS share must let the neo user write."
						: "The folder could not be created.",
				);
		}
		if (!(await lstat(path)).isDirectory())
			throw new ICloudError("filesystem", "That name is not a folder.");
	}
	return path;
}
