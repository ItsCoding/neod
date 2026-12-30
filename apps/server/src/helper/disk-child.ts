import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	mkdtemp,
	open,
	opendir,
	readFile,
	rmdir,
	stat,
	statfs,
	unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATA_DISK_FOLDER,
	DATA_DISK_MARKER,
	DATA_DISK_PEEK_NAMES,
	DATA_DISK_SUBFOLDERS,
	DATA_DISK_THINGS,
	DataDiskFolderArgs,
	DataDiskFs,
	DataDiskMarker,
	DataDiskThing,
	DataSlot,
} from "@neo/shared";
import { z } from "zod";
import { cleanText } from "./drives.js";

// The only code of the helper that reads or writes inside a data disk. The helper starts it in a transient unit of its own
// (helper/data-disks.ts) with the one request as its argument (ids, device names and slot folders only, nothing secret); what
// it may write is what that unit may write. What is on a disk is somebody else's: no link is followed, a folder or file that
// is not what neod expects is refused, and everything is checked before the first write.

const MAX_MARKER_BYTES = 4096;
/** Names of a top folder that are counted; a disk with more has "this many or more". */
const MAX_NAMES = 10_000;
/** Names of neod's own folder on a disk that are looked at; it makes a handful there. */
const MAX_NEOD_NAMES = 100;
const MOUNT = "/usr/bin/mount";
const UMOUNT = "/usr/bin/umount";
/** What is in a top folder without being the owner's. */
const NOT_THE_OWNERS = new Set([
	"lost+found",
	DATA_DISK_MARKER,
	DATA_DISK_FOLDER,
]);

const Root = z.string().min(1).max(512);
const Device = z.string().regex(/^\/dev\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const Id = z.number().int().nonnegative();
/** `major:minor` of a block device. */
const DeviceNumber = z.string().regex(/^\d{1,5}:\d{1,7}$/);
/** The host's own mount table. A unit's own shows its writable paths as mounts and the rest of the host as read only. */
const HOST_MOUNTS = "/proc/1/mountinfo";

export const DiskChildRequest = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("peek"),
		device: Device,
		fsType: DataDiskFs,
	}),
	/** What a disk that was pulled out has left open: a mount is what finishes it. Writes to that disk. */
	z.strictObject({
		action: z.literal("replay"),
		device: Device,
		fsType: DataDiskFs,
	}),
	z.strictObject({
		action: z.literal("prepare"),
		root: Root,
		/** The device the helper saw mounted at `root`: nothing is written when what is there now is another. */
		device: DeviceNumber,
		marker: DataDiskMarker,
		takeOver: z.boolean(),
	}),
	z.strictObject({
		action: z.literal("folder"),
		root: Root,
		device: DeviceNumber,
		folder: z.enum(DATA_DISK_SUBFOLDERS),
		uid: Id,
		gid: Id,
		/** A new folder below `apps`, for a part of one app's data. The names are plain ones: neither can lead anywhere. */
		app: DataDiskFolderArgs.shape.app,
	}),
	z.strictObject({
		action: z.literal("status"),
		slots: z.array(z.strictObject({ slot: DataSlot, path: Root })).max(8),
	}),
]);
export type DiskChildRequest = z.infer<typeof DiskChildRequest>;

export type DiskChildRefusal =
	| "not-mounted"
	| "neod-taken"
	| "marker-foreign"
	| "marker-link"
	| "link"
	/** The new folder of an app's data is there already. */
	| "there";

export interface DiskLook {
	ok: true;
	entries: string[];
	more: number;
	empty: boolean;
	marker: { diskId: string; slot: DataSlot; fsUuid: string } | null;
	neodTaken: boolean;
	/** Which kinds of things are in neod's own folder; null when it is not there, not neod's or has nothing in it. */
	neod: DataDiskThing[] | null;
	totalBytes: number;
	freeBytes: number;
}

export interface DiskSlotLook {
	slot: DataSlot;
	mounted: boolean;
	/** Mounted, and the device it was mounted from is gone. */
	stale: boolean;
	readOnly: boolean;
	markerDiskId: string | null;
	/** It could not be read for an error of the disk. Only there when it is so. */
	markerUnread?: true;
	/** The place and the file system that marker was written for. */
	markerFor: { slot: DataSlot; fsUuid: string } | null;
	totalBytes: number | null;
	freeBytes: number | null;
}

export type DiskChildAnswer =
	| { ok: true }
	| DiskLook
	| { ok: true; slots: DiskSlotLook[] }
	| { ok: false; refusal: DiskChildRefusal };

export interface DiskChildDeps {
	/** The uid that owns what neod made (0). */
	rootUid: number;
	/** Owner and mode of an opened folder, never of a path. */
	setOwner: (
		handle: FileHandle,
		path: string,
		uid: number,
		gid: number,
		mode: number,
	) => Promise<void>;
	mount: (args: string[]) => Promise<void>;
	umount: (path: string) => Promise<void>;
	space: (path: string) => Promise<{ total: number; free: number }>;
	/** What the host has mounted at exactly this path: whether anything, which device, read only, and whether that is gone. */
	mountState: (path: string) => Promise<{
		mounted: boolean;
		readOnly: boolean;
		stale: boolean;
		device: string | null;
	}>;
	/** The device of what this process itself reaches at the path: what it would write to. */
	statDevice: (path: string) => Promise<string>;
	/** Where the folder to look through is made (the unit's own /tmp). */
	tmp: string;
}

const lstatOrNull = (path: string) =>
	lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});

/**
 * What a read of a disk with errors ends with on Linux: EIO, also from a file system that has shut itself down, EUCLEAN for one that is
 * damaged and EBADMSG for a wrong checksum. By number, for Node has no names for the last two. EROFS is not one: it is about writes.
 */
const DISK_ERRORS: ReadonlySet<number> = new Set([5, 117, 74]);
const isDiskError = (error: unknown): boolean =>
	DISK_ERRORS.has(Math.abs((error as NodeJS.ErrnoException)?.errno ?? 0));

type MarkerRead =
	| { kind: "none" }
	/** A link, a device or a folder, or a file that is not root's: never read further, never written through. */
	| { kind: "not-a-file" }
	| { kind: "file"; marker: DataDiskMarker | null };

async function readMarker(root: string, rootUid: number): Promise<MarkerRead> {
	const path = join(root, DATA_DISK_MARKER);
	const info = await lstatOrNull(path);
	if (info === null) return { kind: "none" };
	if (!info.isFile() || info.uid !== rootUid) return { kind: "not-a-file" };
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const buffer = Buffer.alloc(MAX_MARKER_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead > MAX_MARKER_BYTES) return { kind: "file", marker: null };
		let value: unknown;
		try {
			value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
		} catch {
			return { kind: "file", marker: null };
		}
		const parsed = DataDiskMarker.safeParse(value);
		return { kind: "file", marker: parsed.success ? parsed.data : null };
	} finally {
		await handle.close();
	}
}

/** Whether something called `neod` is there that neod did not make. */
async function folderTaken(root: string, rootUid: number): Promise<boolean> {
	const info = await lstatOrNull(join(root, DATA_DISK_FOLDER));
	return info !== null && !(info.isDirectory() && info.uid === rootUid);
}

/** The names of a folder, at most `max` of them. */
async function names(root: string, max = MAX_NAMES): Promise<string[]> {
	const out: string[] = [];
	for await (const entry of await opendir(root)) {
		out.push(entry.name);
		if (out.length >= max) break;
	}
	return out;
}

/**
 * What neod kept in its folder on the disk, by kind and without a name. It reads the names in that folder and one name of each folder below,
 * and follows no link. What cannot be read counts as something: the owner may be about to erase it.
 */
async function neodThings(
	root: string,
	rootUid: number,
): Promise<DataDiskThing[] | null> {
	const neod = join(root, DATA_DISK_FOLDER);
	if ((await lstatOrNull(neod)) === null || (await folderTaken(root, rootUid)))
		return null;
	const holds = async (path: string): Promise<boolean> => {
		if (!(await lstat(path)).isDirectory()) return true;
		const folder = await openFolder(path);
		try {
			return (await names(`/proc/self/fd/${folder.fd}`, 1)).length > 0;
		} finally {
			await folder.close();
		}
	};
	const held = await openFolder(neod);
	try {
		const inside = `/proc/self/fd/${held.fd}`;
		const there = await names(inside, MAX_NEOD_NAMES);
		if (there.length === 0) return null;
		const found = new Set<DataDiskThing>();
		for (const name of there) {
			const kind = DataDiskThing.safeParse(name).data ?? "other";
			if (
				!found.has(kind) &&
				(await holds(join(inside, name)).catch(() => true))
			)
				found.add(kind);
		}
		// what was not looked at any more may hold something too
		if (there.length >= MAX_NEOD_NAMES) found.add("other");
		return DATA_DISK_THINGS.filter((kind) => found.has(kind));
	} finally {
		await held.close();
	}
}

async function look(root: string, deps: DiskChildDeps): Promise<DiskLook> {
	const theirs = (await names(root))
		.filter((n) => !NOT_THE_OWNERS.has(n))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const shown = theirs
		.slice(0, DATA_DISK_PEEK_NAMES)
		.map((n) => cleanText(n, 255) ?? "?");
	const marker = await readMarker(root, deps.rootUid);
	const space = await deps.space(root);
	return {
		ok: true,
		entries: shown,
		more: theirs.length - shown.length,
		empty: theirs.length === 0,
		marker:
			marker.kind === "file" && marker.marker !== null
				? {
						diskId: marker.marker.diskId,
						slot: marker.marker.slot,
						fsUuid: marker.marker.fsUuid,
					}
				: null,
		neodTaken:
			marker.kind === "not-a-file" || (await folderTaken(root, deps.rootUid)),
		neod: await neodThings(root, deps.rootUid),
		totalBytes: space.total,
		freeBytes: space.free,
	};
}

async function peek(
	device: string,
	fsType: DataDiskFs,
	deps: DiskChildDeps,
): Promise<DiskLook> {
	const at = await mkdtemp(join(deps.tmp, "peek-"));
	// Looking must not change a byte of the disk. The loop device mount makes for `ro,loop` is read only itself: on the disk's
	// own device the kernel would still finish deleting files that were open, also on a read only mount.
	const options = [
		"ro",
		"loop",
		"nosuid",
		"nodev",
		"noexec",
		// An ext4 superblock can ask for a kernel panic on an error: the option on the command line wins.
		...(fsType === "xfs"
			? ["norecovery", "nouuid"]
			: ["noload", "errors=remount-ro"]),
	].join(",");
	await deps.mount(["-t", fsType, "-o", options, "--", device, at]);
	try {
		return await look(at, deps);
	} finally {
		await deps.umount(at);
		await rmdir(at).catch(() => {});
	}
}

/** Mounted where only this unit sees it, and let go again at once. */
async function replay(
	device: string,
	fsType: DataDiskFs,
	deps: DiskChildDeps,
): Promise<DiskChildAnswer> {
	const at = await mkdtemp(join(deps.tmp, "replay-"));
	await deps.mount([
		"-t",
		fsType,
		"-o",
		// An ext4 disk that turns out to be damaged is not written further.
		`nosuid,nodev,noexec,${fsType === "ext4" ? "errors=remount-ro" : "nouuid"}`,
		"--",
		device,
		at,
	]);
	await deps.umount(at);
	await rmdir(at).catch(() => {});
	return { ok: true };
}

/** A folder opened so that no link is followed; the caller owns the handle. */
export const openFolder = (path: string): Promise<FileHandle> =>
	open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);

/** Makes the folder unless it is there, and gives it its owner and mode through the opened folder. */
async function ownFolder(
	path: string,
	shownAs: string,
	uid: number,
	gid: number,
	mode: number,
	deps: DiskChildDeps,
): Promise<void> {
	await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EEXIST") throw error;
	});
	const handle = await openFolder(path);
	try {
		await deps.setOwner(handle, shownAs, uid, gid, mode);
	} finally {
		await handle.close();
	}
}

/** Whether the disk the helper means is what is at the folder, in the host's table and under the child's own feet. */
async function isThere(
	path: string,
	device: string,
	deps: DiskChildDeps,
): Promise<boolean> {
	const state = await deps.mountState(path);
	return (
		state.mounted &&
		state.device === device &&
		(await deps.statDevice(path)) === device
	);
}

async function prepare(
	request: Extract<DiskChildRequest, { action: "prepare" }>,
	deps: DiskChildDeps,
): Promise<DiskChildAnswer> {
	const { root } = request;
	const { rootUid } = deps;
	const refuse = (refusal: DiskChildRefusal): DiskChildAnswer => ({
		ok: false,
		refusal,
	});
	if (!(await isThere(root, request.device, deps)))
		return refuse("not-mounted");
	// Everything is checked before the first write.
	const marker = await readMarker(root, rootUid);
	if (marker.kind === "not-a-file") return refuse("marker-link");
	if (
		marker.kind === "file" &&
		marker.marker?.diskId !== request.marker.diskId &&
		!request.takeOver
	)
		return refuse("marker-foreign");
	if (await folderTaken(root, rootUid)) return refuse("neod-taken");
	const path = join(root, DATA_DISK_MARKER);
	if (marker.kind === "file") await unlink(path);
	const handle = await open(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o600,
	);
	try {
		await handle.writeFile(`${JSON.stringify(request.marker)}\n`, "utf8");
		await handle.chmod(0o644);
		await handle.sync();
	} finally {
		await handle.close();
	}
	const folder = join(root, DATA_DISK_FOLDER);
	await ownFolder(folder, folder, rootUid, rootUid, 0o755, deps);
	return { ok: true };
}

/**
 * `machines` is as libvirt makes the folder of a pool: QEMU passes through it, nobody but root sees what is in it. In `apps` only root
 * makes, renames and removes: each app's data has a folder there that Docker mounts by its path.
 */
const FOLDER_MODE = { apps: 0o750, drop: 0o700, machines: 0o711 } as const;
/** The folder of one app: neod passes through it, and nobody lists it. */
const APP_MODE = 0o710;
/** The data of an app as Docker makes the folder of a new volume: the app may run as any user. The folder above it is what is closed. */
const DATA_MODE = 0o755;

async function subfolder(
	request: Extract<DiskChildRequest, { action: "folder" }>,
	deps: DiskChildDeps,
): Promise<DiskChildAnswer> {
	if (!(await isThere(request.root, request.device, deps)))
		return { ok: false, refusal: "not-mounted" };
	const neod = join(request.root, DATA_DISK_FOLDER);
	const info = await lstatOrNull(neod);
	if (info === null || !info.isDirectory() || info.uid !== deps.rootUid)
		return { ok: false, refusal: "neod-taken" };
	// Held open, and reached through the handle: nobody can put another folder in its place while this works in it.
	const held = await openFolder(neod);
	try {
		const inside = `/proc/self/fd/${held.fd}/${request.folder}`;
		const there = await lstatOrNull(inside);
		if (there !== null && !there.isDirectory())
			return { ok: false, refusal: "link" };
		await ownFolder(
			inside,
			join(neod, request.folder),
			request.uid,
			request.gid,
			FOLDER_MODE[request.folder],
			deps,
		);
		return request.app === undefined
			? { ok: true }
			: await appData(inside, request, request.app, deps);
	} finally {
		await held.close();
	}
}

/** `apps/<stack>/<data>`: the first is made or is root's own already, the second is always new. */
async function appData(
	apps: string,
	request: Extract<DiskChildRequest, { action: "folder" }>,
	app: { stack: string; data: string },
	deps: DiskChildDeps,
): Promise<DiskChildAnswer> {
	const shown = join(request.root, DATA_DISK_FOLDER, request.folder, app.stack);
	const heldApps = await openFolder(apps);
	try {
		const own = `/proc/self/fd/${heldApps.fd}/${app.stack}`;
		const there = await lstatOrNull(own);
		if (there !== null && !(there.isDirectory() && there.uid === deps.rootUid))
			return { ok: false, refusal: "link" };
		await ownFolder(own, shown, request.uid, request.gid, APP_MODE, deps);
		const heldOwn = await openFolder(own);
		try {
			const data = `/proc/self/fd/${heldOwn.fd}/${app.data}`;
			await mkdir(data, { mode: 0o700 });
			const made = await openFolder(data);
			try {
				await deps.setOwner(
					made,
					join(shown, app.data),
					deps.rootUid,
					deps.rootUid,
					DATA_MODE,
				);
			} finally {
				await made.close();
			}
			await heldOwn.sync();
			return { ok: true };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				return { ok: false, refusal: "there" };
			throw error;
		} finally {
			await heldOwn.close();
		}
	} finally {
		await heldApps.close();
	}
}

async function status(
	request: Extract<DiskChildRequest, { action: "status" }>,
	deps: DiskChildDeps,
): Promise<DiskChildAnswer> {
	const slots: DiskSlotLook[] = [];
	for (const { slot, path } of request.slots) {
		const state = await deps.mountState(path);
		let markerDiskId: string | null = null;
		let markerFor: DiskSlotLook["markerFor"] = null;
		let unread = false;
		let space: { total: number; free: number } | null = null;
		// A disk with errors answers some of this and not the rest: what cannot be read stays null.
		if (state.mounted) {
			const marker = await readMarker(path, deps.rootUid).catch((error) => {
				unread = isDiskError(error);
				return null;
			});
			if (marker?.kind === "file" && marker.marker) {
				markerDiskId = marker.marker.diskId;
				markerFor = { slot: marker.marker.slot, fsUuid: marker.marker.fsUuid };
			}
			space = await deps.space(path).catch(() => null);
		}
		slots.push({
			slot,
			mounted: state.mounted,
			stale: state.stale,
			readOnly: state.readOnly,
			markerDiskId,
			...(unread ? { markerUnread: true as const } : {}),
			markerFor,
			totalBytes: space?.total ?? null,
			freeBytes: space?.free ?? null,
		});
	}
	return { ok: true, slots };
}

export async function runDiskChild(
	request: DiskChildRequest,
	deps: DiskChildDeps,
): Promise<DiskChildAnswer> {
	switch (request.action) {
		case "peek":
			return peek(request.device, request.fsType, deps);
		case "replay":
			return replay(request.device, request.fsType, deps);
		case "prepare":
			return prepare(request, deps);
		case "folder":
			return subfolder(request, deps);
		case "status":
			return status(request, deps);
	}
}

// ---- the program ------------------------------------------------------------------------------------------------------------

const program = (file: string, args: string[]): Promise<void> =>
	new Promise((resolve, reject) => {
		// The unit has the shorter limit; a replay gets ten minutes there.
		execFile(file, args, { timeout: 10 * 60_000 }, (error) =>
			error ? reject(error) : resolve(),
		);
	});

/** `st_dev` as `major:minor`, as the kernel packs the two numbers. */
export function deviceNumber(dev: bigint): string {
	const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
	const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
	return `${major}:${minor}`;
}

/**
 * What is mounted at a path, from the text of a mount table: the last line wins. Read only is either the mount's option
 * or the file system's own (`errors=remount-ro` sets the second). The paths asked here are the slots', with nothing to unescape.
 */
export function mountStateAt(
	table: string,
	path: string,
): { mounted: boolean; readOnly: boolean; device: string | null } {
	let found: ReturnType<typeof mountStateAt> = {
		mounted: false,
		readOnly: false,
		device: null,
	};
	for (const line of table.split("\n")) {
		const fields = line.split(" ");
		if (fields[4] !== path) continue;
		const after = fields.indexOf("-");
		const options = [fields[5], after > 0 ? fields[after + 3] : undefined];
		found = {
			mounted: true,
			device: fields[2] ?? null,
			readOnly: options.some((o) => o?.split(",").includes("ro")),
		};
	}
	return found;
}

export const realDiskChildDeps = (
	read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): DiskChildDeps => ({
	rootUid: 0,
	setOwner: async (handle, _path, uid, gid, mode) => {
		await handle.chown(uid, gid);
		// After the owner: a change of owner clears the set-group-id bit.
		await handle.chmod(mode);
	},
	mount: (args) => program(MOUNT, args),
	umount: (path) => program(UMOUNT, ["--", path]),
	space: async (path) => {
		const info = await statfs(path);
		return {
			total: info.blocks * info.bsize,
			free: info.bavail * info.bsize,
		};
	},
	mountState: async (path) => {
		const state = mountStateAt(await read(HOST_MOUNTS), path);
		// Only a block device can be gone: a network or memory file system has major 0 and no entry here either.
		const stale =
			state.device !== null &&
			!state.device.startsWith("0:") &&
			(await lstatOrNull(`/sys/dev/block/${state.device}`)) === null;
		return { ...state, stale };
	},
	statDevice: async (path) =>
		deviceNumber((await stat(path, { bigint: true })).dev),
	tmp: tmpdir(),
});

async function main(): Promise<void> {
	const request = DiskChildRequest.parse(JSON.parse(process.argv[2] ?? ""));
	process.stdout.write(
		JSON.stringify(await runDiskChild(request, realDiskChildDeps())),
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	main().catch(() => process.exit(2));
