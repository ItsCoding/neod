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
	type ICloudAccountConfig,
	type ICloudDestination,
	type ICloudDisk,
	type ICloudErrorCode,
	ICloudFolder,
	type ICloudPart,
	type ICloudTarget,
	icloudReserve,
	MOUNT_ROOT,
} from "@neo/shared";
import { FilesFailure, type FilesService } from "../../files/service.js";
import { findMount } from "../../mountinfo.js";
import { onShare } from "../../storage/browse.js";
import type { HomeTargets } from "../../storage/home-targets.js";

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

/**
 * Two folders that are the same or lie in one another. Compared without regard to case: an SMB or NFS share (and a Mac's disk behind
 * it) can be case-insensitive, and then `Pictures` and `pictures/iCloud` are one tree. On a case-sensitive file system this refuses
 * two folders that differ only in case, which is the safe side for a check whose answer is "keep them apart". Every share path is
 * compared this way, on both sides of the check (iCloud, Takeout, the backup repository).
 */
export const overlaps = (a: string, b: string): boolean => {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

/**
 * Every folder of the account that another feature must keep out of: the legacy folder, and each folder for Drive or Photos that is
 * on `/srv/icloud` or a share. A folder in the login user's home folder is left out on purpose: it lies below `/home`, where no
 * other folder of neod is (Takeout's are `/srv/takeout` and the shares), so nothing can overlap it, and a job process cannot look
 * into the home folder to name it.
 */
export function icloudFolders(
	roots: ICloudRoots,
	settings: Pick<ICloudAccountConfig, "legacy" | "drive" | "photos"> | null,
): string[] {
	if (!settings) return [];
	const out: string[] = [];
	if (settings.legacy) out.push(destinationPath(roots, settings.legacy));
	for (const target of [settings.drive, settings.photos])
		if (target?.place === "share")
			out.push(join(roots.shares, target.share ?? "", target.folder));
	return out;
}

/** The same as `digest` of the worker's `archive.py`: who the archive belongs to, without saying the address. */
export const accountDigest = (email: string): string =>
	createHash("sha256").update(email).digest("hex").slice(0, 20);

const MARKER = ".neo-account";
/** The marker of a folder that holds one part (Drive or Photos): the legacy one is still read. */
const PART_MARKER = join(".neo", "account");
const CONTENT = ["Photos", "Hidden", "Shared Albums", "Drive", ".neo"];
const isLegacyLevel = (name: string) => name === "Drive" || name === "Photos";
const LEGACY_FOLDER_TEXT =
	"That folder holds the single-folder archive of this account (it has Drive or Photos folders of its own). Choose an empty folder.";
const SYSTEM = new Set(["lost+found", "#recycle", "@eaDir", ".Trash-1000"]);
const SHARE_TYPES = new Set(["nfs", "nfs4", "cifs", "smb3"]);
const MS = 8000;

/**
 * The login user's home folder, through the file service (the helper that runs as the login user): neo.service is shut out of
 * /home (`ProtectHome=yes`) and stays so. Only the server has it; a job process (which never looks into the home folder) has none.
 */
export interface HomeAccess {
	targets: Pick<HomeTargets, "home" | "prepare" | "check">;
	/** `count` sizes a folder for a move; the real service has it. */
	files: Pick<FilesService, "list" | "statfs"> &
		Partial<Pick<FilesService, "count">>;
	/** The mock host: where the file helper's folders really are (its answers are paths of a folder tree of its own). */
	hostPath?: (path: string) => string;
}

export interface PathDeps {
	roots: ICloudRoots;
	home?: HomeAccess;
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

/**
 * The archive folder, ready to be written: there, writable, and either empty or this account's archive. `part`: the folder holds
 * only Drive or only Photos (marker in its own `.neo`, nothing of the legacy layout is expected); absent: the one legacy folder.
 */
export async function checkArchive(
	deps: PathDeps,
	destination: ICloudDestination,
	account: { email: string; initialised: boolean },
	part?: ICloudPart,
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
		const read = (name: string) =>
			readFile(join(real, name), "utf8").catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				},
			);
		let marker: string | null;
		if (part === undefined) marker = await read(MARKER);
		else {
			marker = await read(PART_MARKER);
			if (marker === null) {
				marker = await read(MARKER);
				// the folder of a legacy account (also a disconnected one) holds `Drive/` and `Photos/` of its own: a new account would
				// write beside them and copy everything twice
				if (marker !== null && (await readdir(real)).some(isLegacyLevel))
					throw new ICloudError("archive_not_empty", LEGACY_FOLDER_TEXT);
			}
		}
		if (marker !== null) {
			if (marker.trim() !== JSON.stringify(accountDigest(account.email)))
				throw new ICloudError("archive_account");
		} else if (account.initialised) {
			throw new ICloudError("archive_missing");
		} else {
			for (const entry of await readdir(real, { withFileTypes: true })) {
				if (SYSTEM.has(entry.name)) continue;
				const unused =
					(part === undefined ? CONTENT : [".neo"]).includes(entry.name) &&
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

// ---- the folders of Drive and of Photos ----

const noHome = () =>
	new ICloudError(
		"storage_unavailable",
		"The home folder is not available on this host.",
	);

/** A refusal or failure of the file helper, in words for the owner (they carry no secret). */
function homeFailure(error: unknown): never {
	if (error instanceof ICloudError) throw error;
	if (error instanceof FilesFailure && error.filesCode === "INVALID")
		throw new ICloudError("filesystem", error.message);
	if (error instanceof FilesFailure && error.filesCode === "NOT_FOUND")
		throw new ICloudError("filesystem", "That folder does not exist.");
	throw new ICloudError("storage_unavailable");
}

/** The folder of a target: what the file helper calls it, and where Docker mounts it from (the same, except on the mock host). */
export async function targetPlace(
	deps: PathDeps,
	target: ICloudTarget,
): Promise<{ path: string; host: string }> {
	if (target.place === "share") {
		const path = join(deps.roots.shares, target.share ?? "", target.folder);
		return { path, host: path };
	}
	if (!deps.home) throw noHome();
	const base = (await deps.home.targets.home().catch(homeFailure)).path;
	const path = join(base, target.folder);
	return { path, host: deps.home.hostPath?.(path) ?? path };
}

/** The folder neo's job unit may write below: the share's mount; none for the home folder (which neo never writes). */
export const targetRoot = (
	deps: PathDeps,
	target: ICloudTarget,
): string | null =>
	target.place === "share" ? join(deps.roots.shares, target.share ?? "") : null;

export interface TargetCheck {
	/** Where Docker mounts it from. */
	path: string;
	/** The writable root of a job unit (a share's mount); null for the home folder. */
	root: string | null;
	/** The folder's identity, so that it cannot be swapped for another one in between; null where neo cannot look (the home folder). */
	ino: number | null;
	dev: number | null;
	/** The disk of a folder in the home folder (it shares one with neo, perhaps); null for a share. */
	disk: ICloudDisk | null;
	reserveBytes: number;
}

async function homeDisk(
	deps: PathDeps,
	path: string,
	dev: string,
	total: number,
	free: number,
): Promise<ICloudDisk> {
	let withNeo = false;
	for (const other of deps.systemPaths ?? SYSTEM_PATHS)
		if (String((await stat(other).catch(() => null))?.dev) === dev)
			withNeo = true;
	void path;
	return {
		freeBytes: free,
		totalBytes: total,
		reserveBytes: icloudReserve(total, withNeo),
		withNeo,
	};
}

/**
 * The folder of one part, ready to be written. A folder on a share is looked at as the legacy folder is. A folder in the home folder
 * goes through `HomeTargets` only (no link on the way, no dot folder, never the home folder itself); `make` makes what is missing,
 * as the login user. Whether it is empty or holds this account's archive is looked at through the file helper too; the worker looks
 * again inside the container.
 */
export async function checkTarget(
	deps: PathDeps,
	target: ICloudTarget,
	account: { email: string; initialised: boolean },
	part: ICloudPart,
	make = false,
): Promise<TargetCheck> {
	if (target.place === "share") {
		const found = await checkArchive(
			deps,
			{ share: target.share, folder: target.folder },
			account,
			part,
		);
		return {
			path: found.path,
			root: targetRoot(deps, target),
			ino: found.ino,
			dev: found.dev,
			disk: null,
			reserveBytes: icloudReserve(0, false),
		};
	}
	const home = deps.home;
	if (!home) throw noHome();
	const place = await targetPlace(deps, target);
	try {
		if (make) await home.targets.prepare(target.folder);
		else if (!(await home.targets.check(place.path)).exists)
			throw new ICloudError("filesystem", "That folder does not exist.");
		const names = (await home.files.list(place.path)).entries;
		const has = (name: string) => names.some((e) => e.name === name);
		const own =
			has(".neo") &&
			(await home.files.list(join(place.path, ".neo"))).entries.some(
				(e) => e.name === "account",
			);
		// a legacy folder with `Drive/` or `Photos/` of its own is not a place for a new account (see `checkArchive`)
		if (!own && has(MARKER) && names.some((e) => isLegacyLevel(e.name)))
			throw new ICloudError("archive_not_empty", LEGACY_FOLDER_TEXT);
		const marked = own || has(MARKER);
		if (!marked && account.initialised)
			throw new ICloudError("archive_missing");
		if (!marked) {
			for (const entry of names) {
				if (SYSTEM.has(entry.name)) continue;
				const emptyMeta =
					entry.name === ".neo" &&
					(await home.files.list(join(place.path, ".neo"))).entries.length ===
						0;
				if (!emptyMeta) throw new ICloudError("archive_not_empty");
			}
		}
		const fs = await home.files.statfs(place.path);
		const disk = await homeDisk(
			deps,
			place.path,
			fs.dev,
			fs.totalBytes,
			fs.freeBytes,
		);
		return {
			path: place.host,
			root: null,
			ino: null,
			dev: null,
			disk,
			reserveBytes: disk.reserveBytes,
		};
	} catch (error) {
		return homeFailure(error);
	}
}

/** The disk of a folder in the home folder (it may share one with neod itself); null for a share, whose reserve is small. */
export async function diskOfTarget(
	deps: PathDeps,
	target: ICloudTarget,
): Promise<ICloudDisk | null> {
	if (target.place !== "home" || !deps.home) return null;
	try {
		const place = await targetPlace(deps, target);
		const fs = await deps.home.files.statfs(place.path);
		return await homeDisk(
			deps,
			place.path,
			fs.dev,
			fs.totalBytes,
			fs.freeBytes,
		);
	} catch {
		return null;
	}
}
