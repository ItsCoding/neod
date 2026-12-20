// Walking a folder tree for the archive and copy operations of the file helper. Node modules only (see protocol.ts: this is
// sent to machines with the rest of the helper).
//
// Rules, for a tree that anyone may be changing while it is read (a share written by NAS clients, a stack's bind mount
// written by its containers):
//  - a link is never followed, never read and never described: it is counted and left out;
//  - a socket, a FIFO or a device is counted and left out (opening a FIFO could hang the helper);
//  - a folder that is another file system (a mount point) below the starting folder is counted and left out;
//  - every step goes through an open folder: on Linux `/proc/self/fd/<fd>/<name>` is the `openat` that Node does not have, so
//    a folder that is swapped for a link while the walk is on cannot lead it elsewhere (a path is only used on a machine
//    without /proc, a developer's Mac);
//  - the walk stops before it has gone past the limits it was given.
import {
	access,
	constants as C,
	type FileHandle,
	lstat,
	mkdir,
	open,
	opendir,
	rmdir,
	unlink,
} from "node:fs/promises";
import { FsError } from "./protocol.js";

export interface TreeLimits {
	maxEntries: number;
	maxBytes: number;
	maxDepth: number;
	/** Leave out (and count) a regular file this user cannot read, instead of planning it: a zip promises its length first. A copy does not: it stops, so no copy is silently without a file. */
	skipUnreadableFiles?: boolean;
}

/** One folder or regular file below the starting folder. `segments` is its path below it, as the bytes the file system has. */
export interface PlanItem {
	segments: Buffer[];
	dir: boolean;
	size: number;
	mtimeMs: number;
	mode: number;
	dev: bigint;
}

export interface Skipped {
	links: number;
	special: number;
	mounts: number;
	/** A folder or file that could not be looked at (permission) or vanished meanwhile. */
	unreadable: number;
}

export interface Plan {
	items: PlanItem[];
	bytes: number;
	skipped: Skipped;
}

/** An open folder and the way to name things inside it. */
export interface DirRef {
	handle: FileHandle;
	/** `/proc/self/fd/<fd>` on Linux, the folder's own path elsewhere. */
	access: Buffer;
}

const useProc = process.platform === "linux";
const SLASH = Buffer.from("/");
const DIR_FLAGS = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;

export const under = (dir: DirRef, name: Buffer): Buffer =>
	Buffer.concat([dir.access, SLASH, name]);

/** Opens `dir` (a path, links followed: the caller has decided that this is the folder) as a folder to walk. */
export async function openRoot(path: string): Promise<DirRef> {
	const handle = await open(path, C.O_RDONLY | C.O_DIRECTORY);
	return {
		handle,
		access: useProc
			? Buffer.from(`/proc/self/fd/${handle.fd}`)
			: Buffer.from(path),
	};
}

/** Opens the folder `name` inside `parent` without following a link. */
export async function openChildDir(
	parent: DirRef,
	name: Buffer,
): Promise<DirRef> {
	const child = under(parent, name);
	const handle = await open(child, DIR_FLAGS);
	return {
		handle,
		access: useProc ? Buffer.from(`/proc/self/fd/${handle.fd}`) : child,
	};
}

const tooMany = (limits: TreeLimits) =>
	new FsError(
		"TOO_LARGE",
		`That holds more than ${limits.maxEntries.toLocaleString("en-US")} items; do it in parts`,
	);
const tooBig = () =>
	new FsError("TOO_LARGE", "That is larger than the size limit");

/**
 * Plans the tree below `root` for the entries named `names` (names inside `root`): every folder and regular file, in
 * order (a folder before what is in it), with the size and the permission bits. Each name may be a mount point, because
 * it was chosen; mount points below it are left out.
 */
export async function planTree(
	root: DirRef,
	names: Buffer[],
	limits: TreeLimits,
): Promise<Plan> {
	const plan: Plan = {
		items: [],
		bytes: 0,
		skipped: { links: 0, special: 0, mounts: 0, unreadable: 0 },
	};

	const add = (item: PlanItem) => {
		if (plan.items.length >= limits.maxEntries) throw tooMany(limits);
		plan.items.push(item);
		if (!item.dir) {
			plan.bytes += item.size;
			if (plan.bytes > limits.maxBytes) throw tooBig();
		}
	};

	async function walk(
		dir: DirRef,
		below: Buffer[],
		dev: bigint,
		depth: number,
	) {
		if (depth > limits.maxDepth) {
			throw new FsError("TOO_LARGE", "The folders are nested too deeply");
		}
		const names: Buffer[] = [];
		// "buffer" is accepted by Node but missing from the type: the names stay the bytes the file system has.
		const listing = await opendir(dir.access, {
			encoding: "buffer" as BufferEncoding,
		});
		try {
			for await (const entry of listing) {
				if (names.length >= limits.maxEntries) throw tooMany(limits);
				names.push(entry.name as unknown as Buffer);
			}
		} finally {
			await listing.close().catch(() => {});
		}
		names.sort(Buffer.compare);
		for (const name of names) await visit(dir, name, below, dev, depth);
	}

	async function visit(
		dir: DirRef,
		name: Buffer,
		below: Buffer[],
		dev: bigint,
		depth: number,
		chosen = false,
	) {
		// A name that was asked for and is not there is an error; something that vanished while the tree was walked is not.
		const st = await lstat(under(dir, name), { bigint: true }).catch(
			(error) => {
				if (chosen) throw error;
				return null;
			},
		);
		if (st === null) {
			plan.skipped.unreadable += 1;
			return;
		}
		const segments = [...below, name];
		if (st.isSymbolicLink()) {
			plan.skipped.links += 1;
		} else if (st.isDirectory()) {
			// A chosen folder may be a mount point; one found on the way is another file system, which is not ours to pack.
			if (!chosen && st.dev !== dev) {
				plan.skipped.mounts += 1;
				return;
			}
			add({
				segments,
				dir: true,
				size: 0,
				mtimeMs: Number(st.mtimeMs),
				mode: Number(st.mode) & 0o7777,
				dev: st.dev,
			});
			let child: DirRef;
			try {
				child = await openChildDir(dir, name);
			} catch {
				plan.skipped.unreadable += 1;
				return;
			}
			try {
				await walk(child, segments, st.dev, depth + 1);
			} catch (error) {
				if (error instanceof FsError) throw error;
				plan.skipped.unreadable += 1;
			} finally {
				await child.handle.close().catch(() => {});
			}
		} else if (st.isFile()) {
			// A zip's length is promised before its first byte, so a file this user cannot read is left out now and counted
			// (found on a real host: it used to be planned, and the download then broke at that file).
			const readable =
				!limits.skipUnreadableFiles ||
				(await access(under(dir, name), C.R_OK).then(
					() => true,
					() => false,
				));
			if (!readable) {
				plan.skipped.unreadable += 1;
				return;
			}
			add({
				segments,
				dir: false,
				size: Number(st.size),
				mtimeMs: Number(st.mtimeMs),
				mode: Number(st.mode) & 0o7777,
				dev: st.dev,
			});
		} else {
			plan.skipped.special += 1;
		}
	}

	const rootDev = (await root.handle.stat({ bigint: true })).dev;
	for (const name of names) {
		await visit(root, name, [], rootDev, 1, true);
	}
	return plan;
}

/**
 * The folders of a path below a root, opened one step at a time without following a link, and kept open while the next path
 * shares them (the files of one folder come one after the other).
 */
export class DirChain {
	readonly #root: DirRef;
	#stack: { name: Buffer; ref: DirRef }[] = [];

	constructor(root: DirRef) {
		this.#root = root;
	}

	/** The folder `folders` below the root. */
	async dir(folders: Buffer[]): Promise<DirRef> {
		let keep = 0;
		while (
			keep < this.#stack.length &&
			keep < folders.length &&
			(this.#stack[keep] as { name: Buffer }).name.equals(
				folders[keep] as Buffer,
			)
		) {
			keep += 1;
		}
		await this.#drop(keep);
		for (let i = keep; i < folders.length; i++) {
			const parent =
				i === 0 ? this.#root : (this.#stack[i - 1] as { ref: DirRef }).ref;
			const name = folders[i] as Buffer;
			this.#stack.push({ name, ref: await openChildDir(parent, name) });
		}
		return folders.length === 0
			? this.#root
			: (this.#stack[folders.length - 1] as { ref: DirRef }).ref;
	}

	async #drop(keep: number) {
		while (this.#stack.length > keep) {
			const last = this.#stack.pop();
			await last?.ref.handle.close().catch(() => {});
		}
	}

	async close() {
		await this.#drop(0);
	}
}

/**
 * Opens the files of a plan one after the other, each by its path of folders from the root, every step without following a
 * link.
 */
export class PlanReader {
	readonly #chain: DirChain;

	constructor(root: DirRef) {
		this.#chain = new DirChain(root);
	}

	/** The file of `item`, opened for reading, only if it is still a regular file of the planned size on the planned device. */
	async open(item: PlanItem): Promise<FileHandle> {
		const parent = await this.#chain.dir(item.segments.slice(0, -1));
		const name = item.segments[item.segments.length - 1] as Buffer;
		const handle = await open(
			under(parent, name),
			C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK,
		);
		try {
			const st = await handle.stat({ bigint: true });
			if (
				!st.isFile() ||
				Number(st.size) !== item.size ||
				st.dev !== item.dev
			) {
				throw new FsError("INCOMPLETE", "The folder changed while it was read");
			}
		} catch (error) {
			await handle.close().catch(() => {});
			throw error;
		}
		return handle;
	}

	async close() {
		await this.#chain.close();
	}
}

/**
 * Makes a tree below a root that already exists: folders and files that must not exist yet (`mkdir` and `O_EXCL`), every
 * step without following a link. What it made is remembered, so that a failure can take it away again.
 */
export class TreeWriter {
	readonly #chain: DirChain;
	readonly #made: { segments: Buffer[]; dir: boolean }[] = [];

	constructor(root: DirRef) {
		this.#chain = new DirChain(root);
	}

	async mkdir(segments: Buffer[], mode: number): Promise<void> {
		const parent = await this.#chain.dir(segments.slice(0, -1));
		await mkdir(under(parent, segments[segments.length - 1] as Buffer), mode);
		this.#made.push({ segments, dir: true });
	}

	/**
	 * Makes the folders `folders` (below the root) that do not exist yet, each step without following a link: a link or a
	 * file where a folder should be fails (ELOOP, ENOTDIR). `exact` is set as the permission bits of every folder made (the
	 * umask does not touch it). Returns how many were made.
	 */
	async mkdirp(
		folders: Buffer[],
		mode: number,
		exact?: number,
	): Promise<number> {
		try {
			await this.#chain.dir(folders);
			return 0;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		let made = 0;
		for (let n = 1; n <= folders.length; n++) {
			const prefix = folders.slice(0, n);
			try {
				await this.#chain.dir(prefix);
				continue;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			await this.mkdir(prefix, mode);
			made += 1;
			if (exact !== undefined) await this.chmod(prefix, exact);
		}
		return made;
	}

	/** The way to name the folder that holds `segments`, which must exist (`mkdirp` first): for a file made beside another. */
	async folder(segments: Buffer[]): Promise<Buffer> {
		return (await this.#chain.dir(segments.slice(0, -1))).access;
	}

	/** A new file, open for writing. */
	async create(segments: Buffer[], mode: number): Promise<FileHandle> {
		const parent = await this.#chain.dir(segments.slice(0, -1));
		const handle = await open(
			under(parent, segments[segments.length - 1] as Buffer),
			C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,
			mode,
		);
		this.#made.push({ segments, dir: false });
		return handle;
	}

	/** Sets the permission bits of a folder made earlier (it was made writable for its content). */
	async chmod(segments: Buffer[], mode: number): Promise<void> {
		const parent = await this.#chain.dir(segments.slice(0, -1));
		// Opened as a folder without following a link, then changed through the handle: someone who can write in the
		// destination cannot swap the folder for a link between the `mkdir` and this call and have the link's target changed.
		const handle = await open(
			under(parent, segments[segments.length - 1] as Buffer),
			DIR_FLAGS,
		);
		try {
			await handle.chmod(mode);
		} finally {
			await handle.close();
		}
	}

	/** Takes away everything that was made, the last first. Folders that are not empty (something else put a file in) stay. */
	async rollback(): Promise<void> {
		for (const made of this.#made.reverse()) {
			try {
				const parent = await this.#chain.dir(made.segments.slice(0, -1));
				const path = under(
					parent,
					made.segments[made.segments.length - 1] as Buffer,
				);
				if (made.dir) await rmdir(path);
				else await unlink(path);
			} catch {
				// Gone already, or not ours to remove any more.
			}
		}
		this.#made.length = 0;
	}

	async close() {
		await this.#chain.close();
	}
}
