import { spawn } from "node:child_process";
import {
	lstat as fsLstat,
	readdir as fsReaddir,
	readFile,
} from "node:fs/promises";
import { extname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
	countDiskNodes,
	DISK_KEEP_FRACTION,
	DISK_LOCAL_FS_TYPES,
	DISK_MAX_CHILDREN,
	DISK_MAX_DEPTH,
	DISK_MAX_NODES,
	DISK_MIN_KEEP_BYTES,
	DISK_NAS_FS_TYPES,
	DISK_PROGRESS_FOLDER_CHARS,
	DISK_SCAN_LOCAL_MAX_MS,
	type DiskNode,
	DiskScanProgress,
	DiskScanResult,
	HELPER_MAX_PROGRESS_BYTES,
	HELPER_PROGRESS_MIN_INTERVAL_MS,
	isControlChar,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import { type MountInfoEntry, parseMountinfo } from "../mountinfo.js";
import { FIXED, LIMITS, type MountProbe, probeMount } from "./limits.js";
import type { Handlers, OpContext, OpsModule } from "./ops.js";

/**
 * `disk.scan` (the Disk app): walks ONE mount point and answers a pruned size tree. It is READ-ONLY: only `lstat` and `readdir`
 * (and `stat -f` for the size of the file system); it never opens a file, does not follow a symbolic link (it looks at every
 * entry with `lstat` and never descends into one), stays on the device of the root, and enters no other mount point. Node
 * offers no way to pin a folder by descriptor, so a folder that someone with write access swaps for a link DURING the walk can
 * still be misread: each folder's `(device, inode)` is checked after it is listed and again after its entries were looked at,
 * which narrows that window to the moments between two checks and does not close it. No file content is ever read, so the
 * worst case is a few misattributed names and sizes in the tree the owner sees. Names that are not UTF-8 are walked by
 * their raw bytes and shown with the replacement character. Nothing of the request reaches a program: the child it starts is the same
 * fixed command every time, and the request goes to it on stdin as JSON the child validates again.
 *
 * What it refuses, before anything is walked: a root that is not a mount point in the helper's OWN mount table (the last
 * line for a path wins, like the kernel's stacking), `/proc`, `/sys`, `/dev` and `/run`, a file system that is not a local
 * one (`DISK_LOCAL_FS_TYPES`), and a network share (`nfs`, `nfs4`, `cifs`) the caller did not list in `allowedNas`. Listing a
 * mount point in `allowedNas` never makes another type walkable. One scan at a time (a second is UNAVAILABLE).
 *
 * The walk runs in a child process under `nice -n 19` and `ionice -c 3` (a nice value cannot be set for the threads of an
 * in-process walk, and Node cannot set an I/O class at all). A `stop` line from the client, a closed connection, the
 * time cap and the operation's timer all end it the same way: SIGTERM, and the child answers with the tree it has
 * (`complete: false`); after a grace time it is killed.
 */

const NEVER_ROOTS: ReadonlySet<string> = new Set([
	"/proc",
	"/sys",
	"/dev",
	"/run",
]);
/** Entries whose `lstat` runs at the same time inside one folder. */
const BATCH = 32;
/** Hard-linked inodes remembered for counting a file once; beyond this a file with more names counts again (a bounded heap). */
const LINK_CAP = 2_000_000;
/** The pruned tree as JSON stays below this, so it fits the helper's answer limit with room to spare. */
const MAX_TREE_BYTES = 8 * 1024 * 1024;
const SECTOR = 512;
/** A running walk reports how far it is this often. */
const PROGRESS_EVERY_MS = 500;
/** What the folder of a progress line may take once encoded as JSON: the line, the numbers and the protocol's wrapper fit in 1024. */
const FOLDER_JSON_BYTES = 600;
/**
 * The top-level folder as a progress line may carry it: control and bidi characters replaced by a space, cut at the
 * schema's length and then by encoded size (a control character is six bytes in JSON, a quote or backslash two), never in
 * the middle of a surrogate pair. Progress never decides whether a scan works, so a strange name only gets a shorter label.
 */
export function progressFolder(name: string): string {
	let folder = Array.from(name, (c) =>
		isControlChar(c.codePointAt(0) ?? 0) ? " " : c,
	)
		.join("")
		.slice(0, DISK_PROGRESS_FOLDER_CHARS);
	while (
		folder.length > 0 &&
		Buffer.byteLength(JSON.stringify(folder)) > FOLDER_JSON_BYTES
	) {
		folder = folder.slice(0, Math.floor(folder.length * 0.9));
	}
	const last = folder.charCodeAt(folder.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? folder.slice(0, -1) : folder;
}

/** The smallest `disk` a node needs to be kept: `max(64 MiB, 0.05 % of the file system)`. */
export const pruneThreshold = (fsBytes: number): number =>
	Math.max(DISK_MIN_KEEP_BYTES, DISK_KEEP_FRACTION * fsBytes);

export interface WalkStat {
	dev: number;
	ino: number;
	nlink: number;
	size: number;
	blocks: number;
	isDirectory(): boolean;
}

export interface WalkOptions {
	/** The whole mount table of the helper. */
	mounts: MountInfoEntry[];
	/** Epoch ms the walk ends at. */
	deadline: number;
	signal: AbortSignal;
	/** Size of the file system, for the pruning threshold. */
	fsBytes: number;
	now?: () => number;
	/**
	 * Injectable file system (tests); the defaults are `lstat` and `readdir`. A name that is not valid UTF-8 comes as a Buffer
	 * of its raw bytes, and the path under it is a Buffer too.
	 */
	lstat?(path: string | Buffer): Promise<WalkStat>;
	readdir?(path: string | Buffer): Promise<(string | Buffer)[]>;
	/** Test overrides of the pruning numbers; the helper operation never sets them. */
	pruneMinBytes?: number;
	maxChildren?: number;
	maxNodes?: number;
	maxBytes?: number;
	maxDepth?: number;
	/**
	 * Called with the bytes (disk use) and entries counted so far and the top-level folder the walk is in, at most once per
	 * `progressEveryMs` of `now()`. A callback that throws is ignored. Nothing else of the walk depends on it.
	 */
	onProgress?(progress: DiskScanProgress): void;
	/** Default 500. */
	progressEveryMs?: number;
}

type PathLike = string | Buffer;

/** Plain strings while every name is valid UTF-8; a Buffer of the raw bytes from the first name that is not. */
function childPath(parent: PathLike, name: PathLike): PathLike {
	if (typeof parent === "string" && typeof name === "string")
		return parent === "/" ? `/${name}` : `${parent}/${name}`;
	return Buffer.concat([
		Buffer.from(parent),
		...(parent === "/" ? [] : [Buffer.from("/")]),
		Buffer.from(name),
	]);
}

/** The name as shown: a name that is not UTF-8 gets the replacement character for its bad bytes. */
const shownName = (name: PathLike): string =>
	typeof name === "string" ? name : name.toString("utf8");

/** Names that are valid UTF-8 stay strings, the others stay raw bytes (`lstat` and `readdir` take both). */
async function readNames(path: PathLike): Promise<PathLike[]> {
	const raw = await fsReaddir(path, { encoding: "buffer" });
	return raw.map((b) => {
		const text = b.toString("utf8");
		return Buffer.from(text, "utf8").equals(b) ? text : b;
	});
}

/** What a failed `lstat` of an entry means: it was removed since the listing (not worth a word), or it cannot be looked at. */
const isGone = (error: unknown): boolean =>
	(error as { code?: string } | null)?.code === "ENOENT";

/** More folders than this in one folder are one entry with their number (when they cannot all be listed, or the list is too long). */
const GROUP_OVER = 3;
/** Different parent folders of other-device folders that are remembered (about the number of entries that can be shown). */
const GROUPS_MAX = 200;
/** Room for the mount points in the list; the folders of other devices get what is left. */
const MOUNT_ENTRIES = 80;
/** The schema's limit of one entry (`DiskScanResult`). */
const ENTRY_MAX = 4096;
/** The most turned-away parent folders that are remembered, to count their folders into a group that is shown. */
const TURNED_AWAY_MAX = 1000;
/**
 * Docker makes a mount point per container below these folders. They are not what explains a gap that the owner can act on,
 * and a hundred of them would push the real mount points out of the list, so each folder is one entry.
 */
const DOCKER_MOUNT_FOLDERS = [
	"/var/lib/docker/overlay2",
	"/var/lib/docker/containers",
	"/var/lib/docker/rootfs/overlayfs",
] as const;

/** A name from the mount table or the file system with what steers a text replaced (anyone who may write there can make one). */
const cleanName = (name: string): string =>
	Array.from(name, (c) =>
		isControlChar(c.codePointAt(0) ?? 0) ? "?" : c,
	).join("");

/**
 * An entry that fits the schema (its limit counts UTF-16 units): a long one keeps its start and its end with a "…" between,
 * and neither cut splits a surrogate pair.
 */
function fit(entry: string): string {
	if (entry.length <= ENTRY_MAX) return entry;
	const half = 2000;
	let head = entry.slice(0, half);
	const lastUnit = head.charCodeAt(head.length - 1);
	if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) head = head.slice(0, -1);
	let tail = entry.slice(-half);
	const firstUnit = tail.charCodeAt(0);
	if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff) tail = tail.slice(1);
	return `${head}…${tail}`;
}

interface Group {
	count: number;
	/** The members that were kept: all of them when `paths.length === count`. */
	paths: string[];
}

/** How deep a folder is: `/` is 0, `/a` is 1. */
const depthOf = (key: string): number =>
	key === "/" ? 0 : key.split("/").length - 1;

/**
 * The folders on other devices that are not mount points (Docker's btrfs subvolumes, mostly), by the folder they are in:
 * hundreds can be in one folder, and one entry with their number says it better than a hundred paths. A folder with more
 * than `GROUP_OVER` of them is one entry, since only that many are remembered by name. Which parent folders are remembered
 * (`GROUPS_MAX`) is the first ones found, not the first in name order.
 */
class OtherDevices {
	readonly #groups = new Map<string, Group>();
	/** Parent folders that were not remembered, with the number of folders in each (up to `TURNED_AWAY_MAX` parents). */
	readonly #turnedAway = new Map<string, number>();
	/** More parents were turned away than `TURNED_AWAY_MAX`: some folders are in no count. */
	turnedAwayUncounted = false;

	add(path: string): void {
		const clean = cleanName(path);
		const parent = posix.dirname(clean);
		let group = this.#groups.get(parent);
		if (!group) {
			if (this.#groups.size >= GROUPS_MAX) {
				const known = this.#turnedAway.get(parent);
				if (known !== undefined) this.#turnedAway.set(parent, known + 1);
				else if (this.#turnedAway.size < TURNED_AWAY_MAX)
					this.#turnedAway.set(parent, 1);
				else this.turnedAwayUncounted = true;
				return;
			}
			group = { count: 0, paths: [] };
			this.#groups.set(parent, group);
		}
		group.count += 1;
		if (group.paths.length < GROUP_OVER) group.paths.push(clean);
	}

	/**
	 * The entries, at most `room` when it can be done, and how many parents are in no entry. First every path that can be
	 * listed is listed (a folder whose members were not all kept is one entry with their number). When that is too long, a
	 * folder with more than `GROUP_OVER` members becomes one entry, and if that is not enough the deepest folders are
	 * merged into their parents, round by round up to the root: a folder that is alone near the root stays listed. Folders
	 * that were turned away count into the group of an ancestor that is shown.
	 */
	entries(room: number): { lines: string[]; unmatched: number } {
		const render = (groups: Map<string, Group>, collapse: boolean) => {
			const out: string[] = [];
			for (const key of [...groups.keys()].sort()) {
				const group = groups.get(key);
				if (!group) continue;
				const listable = group.paths.length === group.count;
				if (!listable || (collapse && group.count > GROUP_OVER))
					out.push(`${key === "/" ? "" : key}/* (${group.count} folders)`);
				else out.push(...[...group.paths].sort());
			}
			return out;
		};
		let groups = this.#groups;
		let collapse = false;
		let lines = render(groups, collapse);
		if (lines.length > room) {
			collapse = true;
			for (;;) {
				lines = render(groups, collapse);
				if (lines.length <= room) break;
				const deepest = Math.max(...[...groups.keys()].map(depthOf));
				if (deepest <= 0) break;
				const merged = new Map<string, Group>();
				for (const [key, group] of groups) {
					const up = depthOf(key) === deepest ? posix.dirname(key) : key;
					const into = merged.get(up) ?? { count: 0, paths: [] };
					into.count += group.count;
					for (const path of group.paths)
						if (into.paths.length < GROUP_OVER) into.paths.push(path);
					merged.set(up, into);
				}
				groups = merged;
			}
		}
		let unmatched = 0;
		if (this.#turnedAway.size > 0) {
			const counted = new Map<string, Group>();
			for (const [key, group] of groups)
				counted.set(key, { ...group, paths: [...group.paths] });
			let added = false;
			for (const [parent, count] of this.#turnedAway) {
				let at = parent;
				for (;;) {
					const group = collapse ? counted.get(at) : undefined;
					if (group) {
						group.count += count;
						added = true;
						break;
					}
					const up = posix.dirname(at);
					if (up === at) {
						unmatched += 1;
						break;
					}
					at = up;
				}
			}
			if (added) lines = render(counted, collapse);
		}
		return { lines, unmatched };
	}
}

/** The mount points of the table, the ones below Docker's per-container folders as one entry per folder. */
function mountEntries(mounts: string[]): { real: string[]; docker: string[] } {
	const real: string[] = [];
	const docker = new Map<string, string[]>();
	for (const mount of mounts) {
		const folder = DOCKER_MOUNT_FOLDERS.find((p) => mount.startsWith(`${p}/`));
		if (folder) docker.set(folder, [...(docker.get(folder) ?? []), mount]);
		else real.push(fit(cleanName(mount)));
	}
	const grouped = [...docker.keys()].sort().flatMap((folder) => {
		const members = docker.get(folder) ?? [];
		return members.length > GROUP_OVER
			? [`${folder}/* (${members.length} mount points)`]
			: members.sort().map((m) => fit(cleanName(m)));
	});
	return { real: real.sort(), docker: grouped };
}

/**
 * What the answer says was left out, at most `SKIPPED_MAX` entries of at most the schema's length: the mount points one
 * by one (they explain the gap best; a very long list shows the first ones and says how many more), then Docker's
 * per-container mounts as one entry per folder, then the folders of other devices. A list that is cut ends with how many
 * entries were left out.
 */
function skippedList(mounts: string[], others: OtherDevices): string[] {
	const { real, docker } = mountEntries(mounts);
	const mountRoom = Math.max(2, MOUNT_ENTRIES - docker.length);
	const shown =
		real.length > mountRoom
			? [
					...real.slice(0, mountRoom - 1),
					`and ${real.length - (mountRoom - 1)} more mount points`,
				]
			: real;
	const used = shown.length + docker.length;
	let room = Math.max(1, SKIPPED_MAX - used);
	let found = others.entries(room);
	if (found.lines.length + (found.unmatched > 0 ? 1 : 0) > room) {
		room = Math.max(1, room - 1);
		found = others.entries(room);
	}
	const lines = [...shown, ...docker, ...found.lines.map(fit)];
	const left = found.unmatched;
	const uncounted = others.turnedAwayUncounted;
	if (left > 0 || uncounted)
		lines.push(
			left > 0
				? `and ${left}${uncounted ? "+" : ""} more entries`
				: "and more entries",
		);
	if (lines.length <= SKIPPED_MAX) return lines;
	const kept = lines.slice(0, SKIPPED_MAX - 1);
	return [...kept, `and ${lines.length - kept.length} more entries`];
}

/** Kernel file systems are never disk space; the others that are skipped are listed so the gap is explained. */
const SKIPPED_MAX = 100;
const underKernelPath = (path: string): boolean => {
	for (const p of NEVER_ROOTS)
		if (path === p || path.startsWith(`${p}/`)) return true;
	return false;
};

const lastMountAt = (
	mounts: MountInfoEntry[],
	path: string,
): MountInfoEntry | null => {
	let found: MountInfoEntry | null = null;
	for (const m of mounts) if (m.mountPoint === path) found = m;
	return found;
};

const below = (root: string, path: string): boolean =>
	path !== root && (root === "/" || path.startsWith(`${root}/`));

function otherNode(count: number, disk: number, size: number): DiskNode {
	return {
		name: `${count} smaller ${count === 1 ? "item" : "items"}`,
		disk,
		size,
		dir: false,
		other: { count },
	};
}

/** Keeps the children of `node` of at least `min` bytes (and the 50 largest); the rest becomes one `other` node, recursively. */
function reprune(node: DiskNode, min: number, maxChildren: number): DiskNode {
	if (!node.children) return node;
	const kept: DiskNode[] = [];
	let count = 0;
	let disk = 0;
	let size = 0;
	for (const c of node.children) {
		if (c.other) {
			count += c.other.count;
			disk += c.disk;
			size += c.size;
		} else if (kept.length < maxChildren && c.disk >= min) {
			kept.push(reprune(c, min, maxChildren));
		} else {
			count += 1;
			disk += c.disk;
			size += c.size;
		}
	}
	const children = count > 0 ? [...kept, otherNode(count, disk, size)] : kept;
	return children.length > 0
		? { ...node, children }
		: { name: node.name, disk: node.disk, size: node.size, dir: node.dir };
}

/** Prunes harder (the threshold doubles) until the tree has at most `maxNodes` nodes and `maxBytes` of JSON. */
function shrink(
	tree: DiskNode,
	min: number,
	maxChildren: number,
	maxNodes: number,
	maxBytes: number,
): DiskNode {
	let node = tree;
	let t = Math.max(min, 1);
	for (let i = 0; i < 64; i++) {
		if (
			countDiskNodes(node) <= maxNodes &&
			Buffer.byteLength(JSON.stringify(node)) <= maxBytes
		)
			return node;
		t *= 2;
		node = reprune(node, t, maxChildren);
	}
	return node;
}

/**
 * Walks `root` and returns the pruned tree. The root must be a mount point of `opts.mounts`. Never throws for what it finds
 * (an unreadable folder is counted); a stop or the deadline ends it with `complete: false` and the tree seen so far.
 */
export async function walkTree(
	root: string,
	opts: WalkOptions,
): Promise<DiskScanResult> {
	if (NEVER_ROOTS.has(root))
		throw new NeoError("INVALID", "That folder cannot be scanned");
	const rootMount = lastMountAt(opts.mounts, root);
	if (!rootMount)
		throw new NeoError("INVALID", "That folder is not a mount point");
	const now = opts.now ?? Date.now;
	const lstat = opts.lstat ?? ((p: PathLike) => fsLstat(p));
	const readdir = opts.readdir ?? readNames;
	const minBytes = opts.pruneMinBytes ?? pruneThreshold(opts.fsBytes);
	const maxChildren = opts.maxChildren ?? DISK_MAX_CHILDREN;
	const maxDepth = opts.maxDepth ?? DISK_MAX_DEPTH;

	// Other mount points below the root are not ours to count; below `/` the kernel's own file systems are skipped by name too.
	const skip = new Set<string>();
	// A mount that only shows a folder of the root's own file system at its own place (the sandbox's ProtectHome=read-only and
	// ReadWritePaths bind /home or /etc/systemd/system onto themselves) is not another file system: same device and the same
	// folder inside it, so walking it counts nothing twice and nothing is left out.
	const selfBound = (m: MountInfoEntry): boolean => {
		if (m.dev !== rootMount.dev) return false;
		const relative =
			root === "/" ? m.mountPoint : m.mountPoint.slice(root.length);
		return m.root === posix.join(rootMount.root, relative);
	};
	for (const m of opts.mounts)
		if (below(root, m.mountPoint) && !selfBound(m)) skip.add(m.mountPoint);
	if (root === "/") for (const p of NEVER_ROOTS) skip.add(p);
	// What is left out is listed with the answer (not the kernel's own file systems): a folder that is a mount point of its
	// own, such as /home or /var/tmp in the helper's sandbox, is not in the total, and the page says so.
	const skippedMounts = [...skip].filter((p) => !underKernelPath(p));
	// A folder that is on another device without being a mount point (a btrfs subvolume that is not mounted) is not counted
	// either; the walk finds those as it goes. They are listed after the mount points, grouped by the folder they are in.
	const otherDevices = new OtherDevices();

	let rootStat: WalkStat;
	try {
		rootStat = await lstat(root);
	} catch {
		throw new NeoError("UNAVAILABLE", "The folder cannot be read");
	}
	if (!rootStat.isDirectory())
		throw new NeoError("INVALID", "That folder is not a folder");
	const rootDev = rootStat.dev;

	let files = 0;
	let dirs = 0;
	let unreadable = 0;
	let complete = true;
	const seenLinks = new Set<number>();
	const stopped = (): boolean => opts.signal.aborted || now() >= opts.deadline;

	// Progress: what was counted so far (a folder's own blocks, every file once) and the top-level folder being walked.
	const every = opts.progressEveryMs ?? PROGRESS_EVERY_MS;
	let counted = 0;
	let topFolder = "";
	let lastReport = opts.onProgress ? now() : 0;
	const report = (): void => {
		if (!opts.onProgress) return;
		const at = now();
		if (at - lastReport < every) return;
		lastReport = at;
		try {
			opts.onProgress({
				bytes: counted,
				entries: files + dirs,
				folder: progressFolder(topFolder),
			});
		} catch {
			// a reader of the progress never ends the walk
		}
	};

	async function visitDir(
		path: PathLike,
		st: WalkStat,
		depth: number,
	): Promise<DiskNode> {
		dirs += 1;
		counted += st.blocks * SECTOR;
		report();
		let disk = st.blocks * SECTOR;
		let size = st.size;
		if (stopped()) {
			complete = false;
			return { name: "", disk, size, dir: true };
		}
		// Still the folder that was found: the same device and inode, and not a link.
		const same = async (): Promise<boolean> => {
			const again = await lstat(path);
			return (
				again.dev === st.dev && again.ino === st.ino && again.isDirectory()
			);
		};
		let entries: PathLike[] = [];
		try {
			entries = await readdir(path);
			// A folder replaced by a link between the listing of its parent and now: what was read is not this folder.
			if (!(await same())) {
				unreadable += 1;
				entries = [];
			}
		} catch {
			unreadable += 1;
			entries = [];
		}
		const children: DiskNode[] = [];
		scan: for (let i = 0; i < entries.length; i += BATCH) {
			if (stopped()) {
				complete = false;
				break;
			}
			const batch = await Promise.all(
				entries.slice(i, i + BATCH).map(async (name) => {
					const p = childPath(path, name);
					// The mount table was read as text: a mount point with a stray byte has the replacement character there, which the lossy
					// text of the raw path matches too (this errs toward skipping).
					if (skip.has(typeof p === "string" ? p : p.toString("utf8")))
						return null;
					try {
						return { name: shownName(name), p, st: await lstat(p) };
					} catch (error) {
						// Removed since the listing is nothing to report; any other failure is a part of the disk we could not see.
						if (!isGone(error)) unreadable += 1;
						return null;
					}
				}),
			);
			// The entries were looked at through the path of this folder. If the folder was swapped for a link meanwhile, what
			// was seen belongs to somewhere else: drop it (the check narrows this race, it cannot close it).
			let intact = false;
			try {
				intact = await same();
			} catch {
				// unreadable below
			}
			if (!intact) {
				unreadable += 1;
				break;
			}
			for (const e of batch) {
				if (e === null) continue;
				if (e.st.dev !== rootDev) {
					otherDevices.add(
						typeof e.p === "string" ? e.p : e.p.toString("utf8"),
					);
					continue;
				}
				if (stopped()) {
					complete = false;
					break scan;
				}
				if (depth === 0)
					topFolder = root === "/" ? `/${e.name}` : `${root}/${e.name}`;
				if (e.st.isDirectory()) {
					const node = await visitDir(e.p, e.st, depth + 1);
					node.name = e.name;
					children.push(node);
					continue;
				}
				files += 1;
				let d = e.st.blocks * SECTOR;
				let s = e.st.size;
				if (e.st.nlink > 1) {
					if (seenLinks.has(e.st.ino)) {
						d = 0;
						s = 0;
					} else if (seenLinks.size < LINK_CAP) seenLinks.add(e.st.ino);
				}
				counted += d;
				children.push({ name: e.name, disk: d, size: s, dir: false });
				report();
			}
		}
		for (const c of children) {
			disk += c.disk;
			size += c.size;
		}
		const node: DiskNode = { name: "", disk, size, dir: true };
		if (depth >= maxDepth || children.length === 0) return node;
		children.sort((a, b) => b.disk - a.disk || (a.name < b.name ? -1 : 1));
		const kept: DiskNode[] = [];
		let count = 0;
		let oDisk = 0;
		let oSize = 0;
		for (const c of children) {
			if (kept.length < maxChildren && c.disk >= minBytes) kept.push(c);
			else {
				count += 1;
				oDisk += c.disk;
				oSize += c.size;
			}
		}
		if (count > 0) kept.push(otherNode(count, oDisk, oSize));
		if (kept.length > 0) node.children = kept;
		return node;
	}

	const top = await visitDir(root, rootStat, 0);
	top.name = root;
	const tree = shrink(
		top,
		minBytes,
		maxChildren,
		opts.maxNodes ?? DISK_MAX_NODES,
		opts.maxBytes ?? MAX_TREE_BYTES,
	);
	return {
		root,
		fsType: rootMount.fstype,
		device: rootMount.source,
		total: { disk: top.disk, size: top.size },
		files,
		dirs,
		unreadable,
		skipped: skippedList(skippedMounts, otherDevices),
		complete,
		tree,
	};
}

// ---- the child process ----

/** What the helper hands the child on stdin: everything the walk needs, nothing from the caller beyond the checked root. */
export const WalkerInput = z.strictObject({
	root: NormalisedAbsolutePath,
	deadline: z.number().int().nonnegative(),
	fsBytes: z.number().int().nonnegative(),
	mounts: z
		.array(
			z.strictObject({
				id: z.number().int().nonnegative(),
				root: z.string().max(4096),
				mountPoint: z.string().max(4096),
				fstype: z.string().max(64),
				source: z.string().max(4096),
				dev: z.string().max(32),
			}),
		)
		.max(5000),
});
export type WalkerInput = z.infer<typeof WalkerInput>;

/** The child's work: parse the request, walk, print one JSON text. The child re-checks that the root is one of its mounts. */
export async function runChildMain(
	text: string,
	signal: AbortSignal,
	onProgress?: (progress: DiskScanProgress) => void,
): Promise<string> {
	const input = WalkerInput.parse(JSON.parse(text));
	const result = await walkTree(input.root, {
		mounts: input.mounts,
		deadline: input.deadline,
		fsBytes: input.fsBytes,
		signal,
		onProgress,
	});
	return JSON.stringify(DiskScanResult.parse(result));
}

export interface WalkerCommand {
	file: string;
	args: string[];
}

/** `nice -n 19 ionice -c 3 node --max-old-space-size=512 disk-walk-child.js`: the same argv every time. */
export function defaultWalkerCommand(): WalkerCommand {
	const ext = extname(fileURLToPath(import.meta.url));
	const script = fileURLToPath(
		new URL(`./disk-walk-child${ext}`, import.meta.url),
	);
	return {
		file: FIXED.nice,
		args: [
			"-n",
			"19",
			FIXED.ionice,
			"-c",
			"3",
			process.execPath,
			"--max-old-space-size=512",
			script,
		],
	};
}

export interface RunWalkerOptions {
	cmd?: WalkerCommand;
	/** How long a stopped or overdue child may take to answer before it is killed. */
	graceMs?: number;
	/** The answer's size limit; progress lines are not part of it. */
	maxOutputBytes?: number;
	/** Called with each progress line of the child (at most one per `progressMinIntervalMs`); one that throws is ignored. */
	onProgress?: (progress: DiskScanProgress) => void;
	/** Default `HELPER_PROGRESS_MIN_INTERVAL_MS`. */
	progressMinIntervalMs?: number;
	now?: () => number;
}

/** A progress line of the child: `P ` and the JSON, then a line end. Anything else on stdout is the answer. */
const PROGRESS_PREFIX = 0x50;

/**
 * Runs the walk in a child. `signal` (a stop, a closed connection, the operation's timer) sends SIGTERM and the child answers
 * with what it has; the child is killed `graceMs` after that, and `graceMs` after the walk's own deadline. The environment is
 * minimal, stdin carries the request, stderr is dropped (it can name paths).
 *
 * stdout is the child's progress lines (`P {"bytes":..}` and a line end, at most `HELPER_MAX_PROGRESS_BYTES` each; the
 * ones that come faster than `progressMinIntervalMs` or that do not fit `DiskScanProgress` are dropped; there is no limit
 * on their total, since nothing keeps them and the walk has its own time limit) and then the answer, which is bounded
 * by `maxOutputBytes` as before.
 */
export function runWalker(
	input: WalkerInput,
	signal: AbortSignal,
	opts: RunWalkerOptions = {},
): Promise<string> {
	const cmd = opts.cmd ?? defaultWalkerCommand();
	const grace = opts.graceMs ?? LIMITS.diskWalkGraceMs;
	const cap = opts.maxOutputBytes ?? LIMITS.diskWalkMaxOutputBytes;
	return new Promise((resolve, reject) => {
		const child = spawn(cmd.file, cmd.args, {
			stdio: ["pipe", "pipe", "ignore"],
			env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
		});
		const chunks: Buffer[] = [];
		let size = 0;
		let failed: NeoError | null = null;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const kill = (error: NeoError) => {
			if (failed) return;
			failed = error;
			child.kill("SIGKILL");
		};
		const hard = setTimeout(
			() =>
				kill(
					new NeoError("UNAVAILABLE", "The disk walk did not finish in time"),
				),
			Math.max(0, input.deadline - Date.now()) + grace,
		);
		const stop = () => {
			child.kill("SIGTERM");
			killTimer ??= setTimeout(
				() =>
					kill(
						new NeoError("UNAVAILABLE", "The disk walk did not stop in time"),
					),
				grace,
			);
		};
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
		const clock = opts.now ?? Date.now;
		const minGap =
			opts.progressMinIntervalMs ?? HELPER_PROGRESS_MIN_INTERVAL_MS;
		let mode: "start" | "progress" | "answer" = "start";
		let pending: Buffer[] = [];
		let pendingSize = 0;
		let dropping = false;
		let lastForwarded: number | null = null;
		const forward = (text: string) => {
			if (!opts.onProgress) return;
			const at = clock();
			if (lastForwarded !== null && at - lastForwarded < minGap) return;
			let parsed: DiskScanProgress;
			try {
				const result = DiskScanProgress.safeParse(JSON.parse(text.slice(2)));
				if (!result.success) return;
				parsed = result.data;
			} catch {
				return;
			}
			lastForwarded = at;
			try {
				opts.onProgress(parsed);
			} catch {
				// whoever listens never ends the walk
			}
		};
		child.stdout.on("data", (chunk: Buffer) => {
			let rest = chunk;
			while (rest.length > 0 && !failed) {
				if (mode === "start") {
					mode = rest[0] === PROGRESS_PREFIX ? "progress" : "answer";
					continue;
				}
				if (mode === "answer") {
					size += rest.length;
					if (size > cap)
						kill(new NeoError("INVALID", "The disk walk printed too much"));
					else chunks.push(rest);
					return;
				}
				// Progress never ends a walk, and never freezes it: a line that is too long is read to its end and dropped. Only
				// the answer has a limit that fails the call. (There is no total over all the lines: nothing keeps them, and a
				// total froze the figures of a long scan with long folder names once it was reached.)
				const end = rest.indexOf(0x0a);
				const part = end === -1 ? rest : rest.subarray(0, end);
				if (!dropping) {
					pendingSize += part.length;
					if (pendingSize > HELPER_MAX_PROGRESS_BYTES) {
						dropping = true;
						pending = [];
						pendingSize = 0;
					} else pending.push(part);
				}
				if (end === -1) return;
				if (!dropping) forward(Buffer.concat(pending).toString("utf8"));
				pending = [];
				pendingSize = 0;
				dropping = false;
				mode = "start";
				rest = rest.subarray(end + 1);
			}
		});
		child.stdin.on("error", () => {});
		child.on("error", () => {
			clearTimeout(hard);
			clearTimeout(killTimer);
			reject(new NeoError("UNAVAILABLE", "The disk walk could not be started"));
		});
		child.on("close", (code) => {
			clearTimeout(hard);
			clearTimeout(killTimer);
			signal.removeEventListener("abort", stop);
			if (failed) return reject(failed);
			if (code !== 0)
				return reject(new NeoError("UNAVAILABLE", "The disk walk failed"));
			resolve(Buffer.concat(chunks).toString("utf8"));
		});
		child.stdin.end(JSON.stringify(input));
	});
}

// ---- the operation ----

export interface DiskDeps {
	/** The text of the helper's own `/proc/self/mountinfo`. */
	readMounts: () => Promise<string>;
	/** `stat -f` of a mount point, killed after 5 s (a hung share must not hold the helper). */
	probe: (path: string) => Promise<MountProbe>;
	walk: (
		input: WalkerInput,
		signal: AbortSignal,
		onProgress?: (progress: DiskScanProgress) => void,
	) => Promise<DiskScanResult>;
	now: () => number;
}

export const defaultDiskDeps = (): DiskDeps => ({
	readMounts: () => readFile(FIXED.mountinfo, "utf8"),
	probe: (path) => probeMount(path),
	walk: async (input, signal, onProgress) => {
		const text = await runWalker(input, signal, { onProgress });
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			throw new NeoError(
				"UNAVAILABLE",
				"The disk walk gave no readable answer",
			);
		}
		const parsed = DiskScanResult.safeParse(json);
		if (!parsed.success)
			throw new NeoError(
				"UNAVAILABLE",
				"The disk walk gave no readable answer",
			);
		return parsed.data;
	},
	now: Date.now,
});

export function createDiskModule(
	deps: DiskDeps,
): OpsModule & { ops: Pick<Handlers, "disk.scan"> } {
	let running = false;
	return {
		ops: {
			async "disk.scan"(args, ctx?: OpContext) {
				if (running)
					throw new NeoError("UNAVAILABLE", "A disk scan is already running");
				running = true;
				try {
					const { root, maxMs, allowedNas } = args;
					if (NEVER_ROOTS.has(root))
						throw new NeoError("INVALID", "That folder cannot be scanned");
					const mounts = parseMountinfo(await deps.readMounts());
					const entry = lastMountAt(mounts, root);
					if (!entry)
						throw new NeoError("INVALID", "That folder is not a mount point");
					const local = DISK_LOCAL_FS_TYPES.includes(entry.fstype);
					const nas =
						DISK_NAS_FS_TYPES.includes(entry.fstype) &&
						allowedNas.includes(root);
					if (!local && !nas)
						throw new NeoError(
							"FORBIDDEN",
							"That mount point cannot be scanned",
						);
					const probe = await deps.probe(root);
					// A stop that came with the request: no walk is started (a child told to stop before it has set up its handler dies by
					// the signal and would read as a failed walk).
					if (ctx?.signal.aborted)
						throw new NeoError(
							"UNAVAILABLE",
							"The scan was stopped before it began",
						);
					const limit = local ? Math.min(maxMs, DISK_SCAN_LOCAL_MAX_MS) : maxMs;
					const input: WalkerInput = {
						root,
						deadline: deps.now() + limit,
						fsBytes: probe.sizeBytes,
						mounts: mounts.filter(
							(m) => m.mountPoint === root || below(root, m.mountPoint),
						),
					};
					return await deps.walk(
						input,
						ctx?.signal ?? new AbortController().signal,
						ctx?.progress,
					);
				} finally {
					running = false;
				}
			},
		},
		unitNames: [],
	};
}

export const defaultDiskModule = (): ReturnType<typeof createDiskModule> =>
	createDiskModule(defaultDiskDeps());
