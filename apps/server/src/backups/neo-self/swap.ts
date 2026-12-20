import { constants, type Stats } from "node:fs";
import {
	chmod,
	copyFile,
	type FileHandle,
	lchown,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	rmdir,
	stat,
	symlink,
	unlink,
	utimes,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	NEO_SELF_RESULT_FILE,
	NeoSelfStagedMeta,
	NeoSelfStagingId,
	type NeoSelfSwapResult,
} from "@neo/shared";
import {
	type NeoSelfPaths,
	restoredPathOf,
	SELF_MOUNTS,
	stagingBaseOf,
} from "./paths.js";

// The swap of a restore in place (milestone B2), run as root outside neo.service (by the transient unit `neo-self-restore` that
// the helper starts, or directly by `neo backups restore-self` on a fresh install): neo is stopped, its database, vault key and
// restored folders are replaced by those of a staged restore, what they replaced is kept under
// `<restored>/neo-before-<staging id>/`, neo is started and its health is checked once. When neo does not answer, every move is
// undone and the old data is back.
//
// Nothing here takes a path from a caller: the staged folder is `<staging root>/neo-self/<staging id>` (the id is validated), every
// target comes from root's neo.env, and every entry that is moved is looked at with lstat first (no link is ever followed).
//
// neo owns the folders this works in (`/var/lib/neo` with the staging and restored folders), so neo, or something that took it over,
// can put a link where root will look. What keeps root from following one:
// - Everything that can be refused is looked at (read only) before neo is stopped (`preflightSwap`, also run by the helper and by
//   the restore job), so that a refusal comes back to the neo that asked, which is still running.
// - Once neo is stopped nothing of neo runs to race, so only then are the folders neo owns made and looked at (`before`) and the
//   staged folder moved, by rename, into a folder that only root can enter, where it is checked again and used from. That folder
//   is made inside the staging folder itself, so on the same mount: on a host with encrypted state `/var/lib/neo` is a bind
//   mount, and a rename into any other folder fails with EXDEV (and a copy of the database and the vault key on the plain root
//   file system would defeat the encryption).
// - That folder is removed again before neo is started, on every path (neo could swap its name for a link once it runs), and by the
//   folder that was made, opened without following a link, not by its name (`removeSwapFolder`).
// - No `chown` goes through a path (`lchown`), and the result file is made with an exclusive, no-follow open.

export const BEFORE_PREFIX = "neo-before-";
export const PRE_RESTORE_COPY = "pre-restore.db";
const STAGED_META = "meta.json";
const KEPT_CONFIG = "restored-config";

export interface SwapDeps {
	paths: NeoSelfPaths;
	/** The user and group neo runs as: the owner a staged folder must have and every file that is put in place gets. */
	neoUid: number;
	neoGid: number;
	/** The user that must own the swap's own folder (and may own the folders neo's data lives in): root on a host. */
	rootUid: number;
	/** Runs `systemctl <args>` (a fixed program, a fixed argv); never throws for the unit's own failure. */
	systemctl(args: string[]): Promise<{ code: number }>;
	/** One look at neo's `/healthz`. */
	healthy(): Promise<boolean>;
	sleep(ms: number): Promise<void>;
	now(): number;
	log(line: string): void;
	/** A pause before neo is stopped, for the job that asked for the swap to end and be recorded. */
	settleMs: number;
	/** How long neo has to answer after the start, and how often it is asked. */
	healthWaitMs: number;
	healthEveryMs: number;
	/** Tests make a move across file systems fail the way the kernel does (`EXDEV`). */
	rename?: typeof rename;
	/** The same for the one rename that moves the staged restore into the swap's folder (it never falls back to a copy). */
	claimRename?: typeof rename;
}

export class SwapRefused extends Error {}

const errnoOf = (error: unknown): string | undefined =>
	(error as NodeJS.ErrnoException)?.code;

const look = async (path: string): Promise<Stats | null> =>
	lstat(path).catch(() => null);

/** What a staged restore holds, checked entry by entry. */
export interface Staged {
	dir: string;
	meta: NeoSelfStagedMeta | null;
	/** The ids of `SELF_MOUNTS` whose content is there. */
	present: Set<string>;
	hasRecovery: boolean;
}

/** No group or other write bit: nobody but neo (and root) can change what was checked. */
const closed = (mode: number): boolean => (mode & 0o022) === 0;

/** Looks at a staged restore the way the swap will use it; throws `SwapRefused` for anything that is not what a restore leaves. */
export async function checkStaged(
	stagingId: string,
	deps: { paths: Pick<NeoSelfPaths, "stagingRoot">; neoUid: number },
): Promise<Staged> {
	if (!NeoSelfStagingId.safeParse(stagingId).success)
		throw new SwapRefused("That is not the name of a staged restore");
	const base = stagingBaseOf(deps.paths.stagingRoot);
	const root = await plainFolder(base, "The staging folder of neod's restores");
	if (root.uid !== deps.neoUid || !closed(root.mode))
		throw new SwapRefused(
			"The staging folder of neod's restores is not neod's",
		);
	return checkStagedAt(join(base, stagingId), deps);
}

/** A folder that is there, is a folder and is not a link (the link itself is looked at, never what it points to). */
async function plainFolder(path: string, what: string): Promise<Stats> {
	const info = await look(path);
	if (!info) throw new SwapRefused(`${what} is missing`);
	if (info.isSymbolicLink() || !info.isDirectory())
		throw new SwapRefused(`${what} is not a plain folder`);
	return info;
}

/** The checks of a staged restore at `dir` itself, wherever it lies (in the staging folder, or in the swap's own folder). */
export async function checkStagedAt(
	dir: string,
	deps: { neoUid: number },
): Promise<Staged> {
	const folder = plainFolder;
	const staged = await folder(dir, "The staged restore");
	if (staged.uid !== deps.neoUid || !closed(staged.mode))
		throw new SwapRefused("The staged restore is not owned by neod");
	const tree = join(dir, "neo-self");
	const treeInfo = await folder(tree, "The restored tree");
	if (treeInfo.uid !== deps.neoUid || !closed(treeInfo.mode))
		throw new SwapRefused("The restored tree is not owned by neod");

	const file = async (path: string, what: string): Promise<void> => {
		const info = await look(path);
		if (!info?.isFile() || info.isSymbolicLink())
			throw new SwapRefused(`${what} is not in the staged restore`);
		if (info.uid !== deps.neoUid)
			throw new SwapRefused(`${what} is not owned by neod`);
	};
	const present = new Set<string>();
	let hasRecovery = false;
	for (const mount of SELF_MOUNTS) {
		const at = restoredPathOf(dir, mount);
		const info = await look(at);
		if (!info) {
			if (mount.required)
				throw new SwapRefused(
					`The backup holds no ${mount.id === "database" ? "database" : "vault key"}`,
				);
			continue;
		}
		if (info.isSymbolicLink() || !info.isDirectory())
			throw new SwapRefused(
				`${mount.id} in the staged restore is not a folder`,
			);
		if (info.uid !== deps.neoUid)
			throw new SwapRefused(
				`${mount.id} in the staged restore is not owned by neod`,
			);
		if (mount.swap === "database")
			await file(join(at, "neo.db"), "The database");
		if (mount.swap === "vault-key") {
			await file(join(at, "secret.key"), "The vault key");
			hasRecovery = (await look(join(at, "secret.key.recovery"))) !== null;
			if (hasRecovery)
				await file(join(at, "secret.key.recovery"), "The recovery blob");
		}
		present.add(mount.id);
	}
	return { dir, meta: await readMeta(dir), present, hasRecovery };
}

/** The `meta.json` the restore job left in a staged folder (a small regular file); null when it is missing or not what it should be. */
async function readMeta(dir: string): Promise<NeoSelfStagedMeta | null> {
	try {
		const path = join(dir, STAGED_META);
		const info = await look(path);
		if (!info?.isFile() || info.size >= 4096) return null;
		return NeoSelfStagedMeta.parse(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return null;
	}
}

/** A tree copied with the owners, modes and times of the original (a move across file systems); links are copied, never followed. */
async function copyTree(from: string, to: string): Promise<void> {
	const info = await lstat(from);
	if (info.isSymbolicLink()) {
		await symlink(await readlink(from), to);
		await lchown(to, info.uid, info.gid);
		return;
	}
	if (info.isDirectory()) {
		await mkdir(to, { mode: info.mode & 0o7777 });
		for (const name of await readdir(from))
			await copyTree(join(from, name), join(to, name));
		await lchown(to, info.uid, info.gid);
		await chmod(to, info.mode & 0o7777);
		await utimes(to, info.atime, info.mtime);
		return;
	}
	if (!info.isFile()) return; // devices, sockets and pipes are not neod's data
	await copyFile(from, to);
	await lchown(to, info.uid, info.gid);
	await chmod(to, info.mode & 0o7777);
	await utimes(to, info.atime, info.mtime);
}

/**
 * Gives a tree to `uid:gid` without following a link. A hard link is not a link in this sense: one that neo planted in the staged
 * tree to a file of root's would be handed to neo too. What stops that is the kernel's `fs.protected_hardlinks=1` (neo may not
 * link a file it does not own; the default on Debian) and the claim after the stop (the staged tree is neo's alone only until
 * then). A host that turned the protection off is not one this runs on.
 */
async function chownTree(
	path: string,
	uid: number,
	gid: number,
): Promise<void> {
	const info = await lstat(path);
	await lchown(path, uid, gid);
	if (info.isDirectory() && !info.isSymbolicLink())
		for (const name of await readdir(path))
			await chownTree(join(path, name), uid, gid);
}

interface Move {
	from: string;
	to: string;
	/** The place it came from is gone (the swap's own folder, removed before neo started): an undo removes it from `to`. */
	discard?: boolean;
}

/** The moves done so far, so that they can be undone in reverse order. */
class Journal {
	readonly done: Move[] = [];

	constructor(private readonly mv: typeof rename) {}

	/** Moves `from` to `to` (which must not exist): a rename, or a copy and a delete across file systems. */
	async move(from: string, to: string): Promise<void> {
		if (await look(to)) throw new SwapRefused(`${basename(to)} is in the way`);
		try {
			await this.mv(from, to);
		} catch (error) {
			if (errnoOf(error) !== "EXDEV") throw error;
			try {
				await copyTree(from, to);
			} catch (copyError) {
				await rm(to, { recursive: true, force: true }).catch(() => {});
				throw copyError;
			}
			await rm(from, { recursive: true, force: true });
		}
		this.done.push({ from, to });
	}

	/** The moves out of `dir` (which is removed now) are undone by removing what they put in place, not by moving it back. */
	discardFrom(dir: string): void {
		const inside = join(dir, "");
		for (const m of this.done)
			if (m.from === dir || m.from.startsWith(inside)) m.discard = true;
	}

	async undo(log: (line: string) => void): Promise<boolean> {
		let clean = true;
		for (const m of [...this.done].reverse()) {
			try {
				if (m.discard) {
					await rm(m.to, { recursive: true, force: true });
					continue;
				}
				// the place it came from may have been refilled by a later step that failed half way; clear it first
				if (await look(m.from))
					await rm(m.from, { recursive: true, force: true });
				const back = new Journal(this.mv);
				await back.move(m.to, m.from);
			} catch (error) {
				clean = false;
				log(`could not put ${m.from} back: ${String(error)}`);
			}
		}
		this.done.length = 0;
		return clean;
	}
}

/**
 * The folder for restored copies, as a real folder of neo's or root's: never a link (what a link leads to is not looked at, let
 * alone changed). With `make` a missing one is made (only once neo is stopped); without, a missing one is fine (the restore job
 * makes it before it calls the helper, and the swap makes it after the stop).
 */
async function checkRestoredRoot(
	deps: {
		paths: Pick<NeoSelfPaths, "restoredRoot">;
		neoUid: number;
		neoGid: number;
		rootUid: number;
	},
	make: boolean,
): Promise<void> {
	const path = deps.paths.restoredRoot;
	if (!(await look(path))) {
		if (!make) return;
		await mkdir(path, { recursive: true, mode: 0o700 });
		await lchown(path, deps.neoUid, deps.neoGid);
	}
	const info = await plainFolder(path, "The folder for restored copies");
	if (info.uid !== deps.neoUid && info.uid !== deps.rootUid)
		throw new SwapRefused("The folder for restored copies is not neod's");
}

const beforeOf = (
	deps: { paths: Pick<NeoSelfPaths, "restoredRoot"> },
	stagingId: string,
): string => join(deps.paths.restoredRoot, `${BEFORE_PREFIX}${stagingId}`);

/** The folder that keeps what a swap replaced, when there is one: neo's own real folder with nothing in it but the old database's copy. */
async function checkBeforeFree(
	dir: string,
	deps: Pick<SwapDeps, "neoUid">,
): Promise<boolean> {
	if (!(await look(dir))) return false;
	const info = await plainFolder(dir, "The folder for the replaced data");
	if (info.uid !== deps.neoUid)
		throw new SwapRefused("The folder for the replaced data is not neod's");
	for (const name of await readdir(dir))
		if (name !== PRE_RESTORE_COPY)
			throw new SwapRefused("The folder for the replaced data is in use");
	return true;
}

/**
 * Everything that can be refused, looked at without changing anything: the staged restore, the folder for restored copies and the
 * folder that keeps the replaced data. The swap runs it before neo is stopped, the helper before it starts the unit and the restore
 * job before it stops a single stack, so a refusal reaches the neo that is still running (it is not left in a result file).
 */
export async function preflightSwap(
	stagingId: string,
	deps: {
		paths: Pick<NeoSelfPaths, "stagingRoot" | "restoredRoot">;
		neoUid: number;
		rootUid: number;
	},
): Promise<Staged> {
	const staged = await checkStaged(stagingId, deps);
	const root = await plainFolder(deps.paths.stagingRoot, "The staging folder");
	if (root.uid !== deps.neoUid && root.uid !== deps.rootUid)
		throw new SwapRefused("The staging folder is not neod's");
	await checkRestoredRoot({ ...deps, neoGid: 0 }, false);
	if (await look(deps.paths.restoredRoot))
		await checkBeforeFree(beforeOf({ paths: deps.paths }, stagingId), deps);
	return staged;
}

/** The folder of root's own, inside the staging folder, that a staged restore is moved into (also named by the tests). */
export const swapFolderOf = (stagingRoot: string, stagingId: string): string =>
	join(stagingRoot, `.self-restore-${stagingId}`);

/** Which folder the swap made: its device and inode, taken right after the `mkdir`. */
interface FolderId {
	dev: bigint;
	ino: bigint;
}

const sameFolder = (a: FolderId, b: FolderId): boolean =>
	a.dev === b.dev && a.ino === b.ino;

/**
 * A path that leads to the open folder itself rather than to its name: Linux's `/proc/self/fd/<fd>`, checked to be that folder.
 * Elsewhere (a developer's machine and the tests; the swap itself runs on Linux only) the name is used, looked at once more first.
 */
async function throughHandle(
	fd: number,
	path: string,
	id: FolderId,
): Promise<string> {
	const viaFd = `/proc/self/fd/${fd}`;
	const there = await stat(viaFd, { bigint: true }).catch(() => null);
	if (there && sameFolder(there, id)) return viaFd;
	if (process.platform === "linux")
		throw new Error(
			`/proc/self/fd does not lead to ${path}; it is left as it is`,
		);
	const now = await lstat(path, { bigint: true }).catch(() => null);
	if (!now?.isDirectory() || !sameFolder(now, id))
		throw new Error(
			`${path} is not the swap's folder any more; it is left as it is`,
		);
	return path;
}

/**
 * Removes the swap's own folder although its name lies in neo's staging folder, without following a link and without going by that
 * name more than it must. `made` is the folder this swap made; "any" clears whatever is at the name before the swap makes its folder
 * (what a swap that was cut off left, or what neo put there).
 * - The name is opened once with O_DIRECTORY | O_NOFOLLOW, so a link (or a file) there is never opened. Before the swap one is
 *   unlinked itself (nothing behind it is touched); in place of the folder the swap made it is left as it is.
 * - The folder that was opened must be the one the swap made (device and inode).
 * - Its content is removed through the open handle, so a name swapped meanwhile changes nothing; below the handle all is root's
 *   (mode 0700), so nobody else can change it.
 * - Last the folder, now empty, when the name still is that folder: `rmdir` removes only an empty folder and follows no link.
 * Every caller runs this while neo is stopped as well.
 */
async function removeSwapFolder(
	path: string,
	made: FolderId | "any",
): Promise<void> {
	let handle: FileHandle;
	try {
		handle = await open(
			path,
			constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
		);
	} catch (error) {
		const code = errnoOf(error);
		if (code === "ENOENT") return;
		if (code === "ELOOP" || code === "ENOTDIR") {
			if (made === "any") return unlink(path);
			throw new Error(
				`${path} is a link or a file now, not the swap's folder; it is left as it is`,
			);
		}
		throw error;
	}
	let id: FolderId;
	try {
		const info = await handle.stat({ bigint: true });
		id = { dev: info.dev, ino: info.ino };
		if (made !== "any" && !sameFolder(id, made))
			throw new Error(
				`${path} is not the folder the swap made; it is left as it is`,
			);
		const base = await throughHandle(handle.fd, path, id);
		for (const name of await readdir(base))
			await rm(join(base, name), { recursive: true, force: true });
	} finally {
		await handle.close();
	}
	const now = await lstat(path, { bigint: true }).catch(() => null);
	if (now?.isDirectory() && sameFolder(now, id)) await rmdir(path);
}

/**
 * The folder that keeps what a swap replaced (made here, after neo has stopped); only a copy of the old database may be in it
 * already.
 */
async function prepareBefore(
	stagingId: string,
	deps: SwapDeps,
): Promise<string> {
	await checkRestoredRoot(deps, true);
	const dir = beforeOf(deps, stagingId);
	if (await checkBeforeFree(dir, deps)) return dir;
	await mkdir(dir, { mode: 0o700 });
	await lchown(dir, deps.neoUid, deps.neoGid);
	return dir;
}

/**
 * Moves the staged restore out of neo's reach. Runs once neo is stopped, so nothing of neo races it: a folder of root's (mode 0700)
 * is made inside the staging folder, on the same mount as the staged restore (a rename between mounts is EXDEV, as on a host whose
 * `/var/lib/neo` is a bind mount), and the staged restore is moved into it by one rename, which moves whatever is at the staged
 * path, a link included, and follows nothing. What is there is checked again from the new place. Returns the staged restore as it
 * lies in the swap's folder. The caller removes the swap's folder, whatever happens.
 */
async function claimStaged(
	stagingId: string,
	deps: SwapDeps,
	made: (id: FolderId) => void,
): Promise<Staged> {
	const mv = deps.claimRename ?? rename;
	const first = await checkStaged(stagingId, deps);
	const root = await plainFolder(deps.paths.stagingRoot, "The staging folder");
	if (root.uid !== deps.neoUid && root.uid !== deps.rootUid)
		throw new SwapRefused("The staging folder is not neod's");
	const own = swapFolderOf(deps.paths.stagingRoot, stagingId);
	// what an earlier swap that was cut off left, or neo put there (a link is removed itself, nothing behind it)
	await removeSwapFolder(own, "any");
	await mkdir(own, { mode: 0o700 });
	// the folder the swap made, so that only this one is removed later (whatever the name then leads to)
	const madeInfo = await lstat(own, { bigint: true });
	if (madeInfo.isDirectory()) made({ dev: madeInfo.dev, ino: madeInfo.ino });
	const info = await look(own);
	if (
		!info?.isDirectory() ||
		info.isSymbolicLink() ||
		info.uid !== deps.rootUid ||
		(info.mode & 0o077) !== 0
	)
		throw new SwapRefused("The folder for the swap is not root's alone");
	const dest = join(own, basename(first.dir));
	try {
		await mv(first.dir, dest);
	} catch (error) {
		if (errnoOf(error) === "EXDEV")
			throw new SwapRefused(
				"The staged restore could not be moved inside the staging folder (a mount point lies between them)",
			);
		throw error;
	}
	return checkStagedAt(dest, deps);
}

const sleepOf = (deps: SwapDeps) => (ms: number) => deps.sleep(ms);

async function waitHealthy(deps: SwapDeps): Promise<boolean> {
	const wait = sleepOf(deps);
	const deadline = deps.now() + deps.healthWaitMs;
	for (;;) {
		if (await deps.healthy().catch(() => false)) return true;
		if (deps.now() >= deadline) return false;
		await wait(deps.healthEveryMs);
	}
}

/** Starts neo and what stops with it (the Drop file process, the power service), as the update's script does. */
async function startNeo(deps: SwapDeps): Promise<boolean> {
	const started = await deps.systemctl(["start", "neo.service"]);
	await deps
		.systemctl([
			"start",
			"--no-block",
			"neo-drop-files.service",
			"neo-drop-public.socket",
			"neo-power.service",
		])
		.catch(() => ({ code: 1 }));
	return started.code === 0;
}

async function putResult(
	deps: SwapDeps,
	result: NeoSelfSwapResult,
): Promise<void> {
	// the folder is neo's: when it is not a plain folder any more nothing is written (there is no one to read it and no safe place)
	try {
		await checkRestoredRoot(deps, true);
		const file = join(deps.paths.restoredRoot, NEO_SELF_RESULT_FILE);
		const partial = `${file}.partial`;
		// a link or a file neo left there is removed itself (never followed); the new file is made exclusively and without following
		await unlink(partial).catch(() => {});
		const handle = await open(
			partial,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o644,
		);
		try {
			await handle.writeFile(`${JSON.stringify(result)}\n`);
			await handle.chmod(0o644);
		} finally {
			await handle.close();
		}
		// a rename replaces what is at `file` (a link included) and follows nothing
		await rename(partial, file);
	} catch (error) {
		deps.log(
			`the result of the restore could not be written: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Does the whole swap and always leaves a result file for neo: a staged restore that is refused before neo is stopped (neo keeps
 * running; the running neo looks for the file as well as a fresh one), a refusal after the stop (neo is started again) and every
 * later failure (undone first) are reported in it, never thrown.
 */
export async function swapIn(
	stagingId: string,
	deps: SwapDeps,
): Promise<NeoSelfSwapResult> {
	const mv = deps.rename ?? rename;
	const valid = NeoSelfStagingId.safeParse(stagingId).success;
	const swapDir = swapFolderOf(deps.paths.stagingRoot, stagingId);
	const journal = new Journal(mv);
	// the swap's own folder (root's, made after the stop), once it is made
	let made: FolderId | null = null;
	/**
	 * Removes the swap's own folder. Its name lies in neo's staging folder, so this runs before every start of neo (`startAgain`),
	 * never while neo runs, and goes by the folder that was made, not by its name. A move out of it is undone, after that, by
	 * removing what it put in place.
	 */
	const dropSwapDir = async (): Promise<void> => {
		if (!made) return;
		journal.discardFrom(swapDir);
		try {
			await removeSwapFolder(swapDir, made);
		} catch (error) {
			deps.log(
				`the swap's own folder was not removed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		made = null;
	};
	/** Starts neo again once the swap's folder is gone. */
	const startAgain = async (): Promise<boolean> => {
		await dropSwapDir();
		return startNeo(deps);
	};
	let first: Staged;
	try {
		if (!valid)
			throw new SwapRefused("That is not the name of a staged restore");
		// everything that can be refused is refused here, while neo still runs and nothing has been touched
		first = await preflightSwap(stagingId, deps);
	} catch (error) {
		// the run is named when the staged folder says which it was
		const meta = valid
			? await readMeta(join(stagingBaseOf(deps.paths.stagingRoot), stagingId))
			: null;
		const value: NeoSelfSwapResult = {
			v: 1,
			stagingId: valid ? stagingId : "00000000-0000",
			at: deps.now(),
			ok: false,
			healthy: true,
			message:
				`The restore was refused; nothing was changed (${error instanceof Error ? error.message : "unknown reason"})`.slice(
					0,
					500,
				),
			keptAside: null,
			meta,
		};
		await putResult(deps, value);
		return value;
	}
	let staged: Staged = first;
	let before: string | null = null;
	const result = async (
		ok: boolean,
		healthy: boolean,
		message: string,
	): Promise<NeoSelfSwapResult> => {
		const value: NeoSelfSwapResult = {
			v: 1,
			stagingId,
			at: deps.now(),
			ok,
			healthy,
			message: message.slice(0, 500),
			keptAside: before,
			meta: first.meta,
		};
		await putResult(deps, value);
		return value;
	};

	if (deps.settleMs > 0) await deps.sleep(deps.settleMs);
	deps.log(`stopping neod to restore ${stagingId}`);
	const stopped = await deps.systemctl(["stop", "neo.service"]);
	if (stopped.code !== 0) {
		await startNeo(deps);
		return result(
			false,
			false,
			"neod could not be stopped; nothing was changed",
		);
	}

	// neo is stopped, so nothing of neo races what follows: the staged restore is moved out of its reach, the folder that keeps the
	// replaced data is made
	try {
		staged = await claimStaged(stagingId, deps, (id) => {
			made = id;
		});
		before = await prepareBefore(stagingId, deps);
	} catch (error) {
		before = null;
		const healthy = (await startAgain()) && (await waitHealthy(deps));
		const why = error instanceof Error ? error.message : "unknown reason";
		return result(
			false,
			healthy,
			`The restore was refused; nothing was changed (${why})`,
		);
	}
	const kept = before;

	try {
		await applyStaged(staged, kept, deps, journal);
	} catch (error) {
		// the staged copy goes back into the swap's folder first, then the folder goes, then neo starts
		const clean = await journal.undo(deps.log);
		const healthy = (await startAgain()) && (await waitHealthy(deps));
		const why = error instanceof Error ? error.message : "the swap failed";
		return result(
			false,
			healthy,
			clean
				? `The restore did not go through (${why}); the previous data is back`
				: `The restore did not go through (${why}) and some of the previous data could not be put back; it is in ${kept}`,
		);
	}

	deps.log("starting neod with the restored data");
	const started = await startAgain();
	if (started && (await waitHealthy(deps))) {
		return result(
			true,
			true,
			"neod was restored and answers; the replaced data is kept",
		);
	}
	// neo does not come up with the restored data: put the old data back
	deps.log("neod did not answer; putting the previous data back");
	const stoppedAgain = await deps.systemctl(["stop", "neo.service"]);
	if (stoppedAgain.code !== 0) {
		// neo may still run, with the restored data: the undo removes trees by path as root, which only a stopped neo cannot race
		// (final review, RB1-4 m1). Nothing is undone and nothing is started; the owner finds both sets of data.
		deps.log("neod could not be stopped again; the undo is skipped");
		return result(
			false,
			false,
			`neod did not start with the restored data and could not be stopped again; the restored data is in place, the previous data is in ${kept}`,
		);
	}
	// the swap's folder went before the first start: what came from it is removed from its place, the old data moved back
	const clean = await journal.undo(deps.log);
	const healthy = (await startAgain()) && (await waitHealthy(deps));
	return result(
		false,
		healthy,
		clean
			? "neod did not start with the restored data; the previous data is back"
			: `neod did not start with the restored data and some of the previous data could not be put back; it is in ${kept}`,
	);
}

/**
 * Makes a missing folder, one level at a time, and refuses a link that is not root's on the way (neo can make links, root's own
 * links are the host's: `/var/run`, a data folder moved to another disk).
 */
async function makeFolder(path: string, deps: SwapDeps): Promise<void> {
	const info = await look(path);
	if (info) {
		if (info.isSymbolicLink() && info.uid !== deps.rootUid)
			throw new SwapRefused(`${path} is a link that is not root's`);
		return;
	}
	await makeFolder(dirname(path), deps);
	await mkdir(path, { mode: 0o750 });
}

/** Every move of the swap. Throws on the first failure; the caller undoes the journal. */
async function applyStaged(
	staged: Staged,
	before: string,
	deps: SwapDeps,
	journal: Journal,
): Promise<void> {
	const { paths } = deps;
	const aside = async (name: string): Promise<string> => {
		const dir = join(before, name);
		await mkdir(dir, { mode: 0o700 });
		await lchown(dir, deps.neoUid, deps.neoGid);
		return dir;
	};
	/** A file that is replaced: the old one (when there is one) goes aside, the staged one takes its name, 0600, neo's. */
	const putFile = async (
		stagedFile: string,
		target: string,
		kept: string,
	): Promise<void> => {
		if (await look(target))
			await journal.move(target, join(kept, basename(target)));
		await journal.move(stagedFile, target);
		await chmod(target, 0o600);
		await lchown(target, deps.neoUid, deps.neoGid);
	};

	for (const mount of SELF_MOUNTS) {
		if (!staged.present.has(mount.id)) continue;
		const at = restoredPathOf(staged.dir, mount);
		if (mount.swap === "database") {
			const kept = await aside("database");
			// the write-ahead files belong to the old database: they go aside with it
			for (const suffix of ["-wal", "-shm"])
				if (await look(`${paths.db}${suffix}`))
					await journal.move(
						`${paths.db}${suffix}`,
						join(kept, basename(`${paths.db}${suffix}`)),
					);
			await putFile(join(at, "neo.db"), paths.db, kept);
		} else if (mount.swap === "vault-key") {
			const kept = await aside("vault-key");
			// the recovery blob belongs to its key: with a restored key the old blob goes aside (the backup's blob comes, if it has one)
			const recovery = `${paths.secretKey}.recovery`;
			if (await look(recovery))
				await journal.move(recovery, join(kept, basename(recovery)));
			await putFile(join(at, "secret.key"), paths.secretKey, kept);
			if (staged.hasRecovery) {
				await journal.move(join(at, "secret.key.recovery"), recovery);
				await chmod(recovery, 0o600);
				await lchown(recovery, deps.neoUid, deps.neoGid);
			}
		} else if (mount.swap === "folder") {
			const target = paths[mount.from as keyof NeoSelfPaths];
			const kept = await aside(mount.id);
			const info = await look(target);
			if (info && (info.isSymbolicLink() || !info.isDirectory()))
				throw new SwapRefused(`${target} is not a plain folder`);
			if (!info) await makeFolder(target, deps);
			// the content changes, the folder itself stays (it may be a mount point, and keeps its owner and mode)
			for (const name of await readdir(target))
				await journal.move(join(target, name), join(kept, name));
			// restored files belong to neo, and to the group of the folder they come into (/srv/stacks has a group of its own)
			const group = info?.gid ?? deps.neoGid;
			for (const name of await readdir(at)) {
				await journal.move(join(at, name), join(target, name));
				await chownTree(join(target, name), deps.neoUid, group);
			}
		} else {
			// neo's configuration file is the host's own (addresses, the installer's choices): it is kept to compare, never put in place
			await journal.move(at, join(before, KEPT_CONFIG));
		}
	}
}
