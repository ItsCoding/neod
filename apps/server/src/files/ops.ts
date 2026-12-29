// File operations as the user of the process (docs/files-browser.md). The helper (helper-main.ts) runs this as the login
// user (systemd socket activation, no ssh) or as the neo user for shares, stacks and images; the mock host and the tests run it in the server process with a `root` that the paths are relative to.
// Node modules only: see protocol.ts. The kernel's permission check is the boundary: this code never decides who may
// touch what, it only keeps edits whole (atomic replace), honest (conflict check) and free of surprises (no clobbering
// without consent, no deleting across a mount point, no opening a FIFO).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type Stats, unlinkSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
	constants as C,
	link,
	lstat,
	mkdir,
	open,
	opendir,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rmdir,
	stat,
	statfs,
	unlink,
} from "node:fs/promises";
import os from "node:os";
import { basename, dirname, join } from "node:path/posix";
import { Readable } from "node:stream";
import { createContext, Script } from "node:vm";
import {
	type ByteRange,
	type DiskFence,
	FsError,
	type HelperRequest,
	pathsOf,
} from "./protocol.js";
import { GLOB_MAX_CHARS, globToRegExp } from "./search.js";
import {
	DirChain,
	type DirRef,
	openChildDir,
	openRoot,
	type PlanItem,
	PlanReader,
	planTree,
	TreeWriter,
	under,
} from "./tree.js";
import {
	entryStream,
	readCentralDirectory,
	type UnzipEntry,
	UnzipError,
} from "./unzip.js";
import { inTime, isIn, LOOK_MS, walk } from "./walk.js";
import { writeZip, type ZipItem, zipLayout } from "./zip.js";

export const MAX_EDIT_BYTES = 2 * 1024 * 1024;
/** How long one look at a file system that may have stopped answering takes before it is left behind. */
const STUCK_MS = LOOK_MS;
/** Where the NAS shares are mounted. */
const SHARES = "/mnt/neo";
/** What one archive may name and hold, whatever the server asks for (it asks for less). */
export const ARCHIVE_NAMES_MAX = 500;
export const ARCHIVE_ENTRIES_MAX = 200_000;
export const ARCHIVE_DEPTH_MAX = 64;
/** The bytes of one read of a file for the archive. */
const ARCHIVE_CHUNK = 128 * 1024;
export const BINARY_SNIFF_BYTES = 8192;
export const LIST_MAX_ENTRIES = 20_000;
/** The JSON of a listing stays below this, in bytes: the header line of a machine's answer may be 4 MiB (see vm-executor.ts). */
export const LIST_MAX_BYTES = 3 * 1024 * 1024;
const MAX_PATH = 4096;
const DESCRIBE_CONCURRENCY = 32;
/**
 * Zip extraction: an entry above the floor that is more than this many times its packed size is a bomb (the same values as
 * `FILES.EXTRACT_RATIO_*` in packages/shared; the helper cannot import that package). The answer lists at most this many
 * names, and a failure that leaves files behind names this many of them.
 */
const EXTRACT_RATIO_MAX = 100;
const EXTRACT_RATIO_FLOOR_BYTES = 1024 * 1024;
const EXTRACT_LIST_MAX = 500;
const EXTRACT_NAMED_MAX = 20;
const SLASH = Buffer.from("/");

/**
 * The folder of the stacks folder that holds the image projects (`IMAGE_PROJECTS.FOLDER` in packages/shared; a test keeps the two
 * equal). The helper cannot import that package.
 */
export const IMAGE_PROJECTS_FOLDER = ".images";
/**
 * `split` with the image projects' folder added for each folder that is a stacks folder (the roots helper's `--group-write`
 * folders): the projects are separate things there, like the stacks, so a link in one project cannot reach another.
 */
export const withImageProjects = (
	split: readonly string[],
	stacksFolders: readonly string[],
): string[] => [
	...split,
	...stacksFolders
		.filter((folder) => split.includes(folder))
		.map((folder) => `${folder}/${IMAGE_PROJECTS_FOLDER}`),
];

/** The limits of `tree` and `grep` (the same values as `FILES.TREE_*` and `FILES.GREP_*` in packages/shared). */
const TREE_DEPTH_MAX = 4;
const TREE_ENTRIES_MAX = 500;
const TREE_JSON_MAX = 1024 * 1024;
const GREP_MATCHES_MAX = 200;
const GREP_FILE_BYTES_MAX = 2 * 1024 * 1024;
const GREP_PATTERN_MAX = 200;
const GREP_LITERAL_MAX = 1000;
const GREP_SKIP_MAX = 100;
const GREP_LINE_CHARS = 1000;
const GREP_JSON_MAX = 2 * 1024 * 1024;
const SEARCH_BUDGET_MS = 10_000;

/** The limits of `count` (the same values as `FILES.COUNT_*` in packages/shared). */
export const COUNT_ENTRIES_MAX = 200_000;
export const COUNT_BUDGET_MS_MAX = 10_000;
/** An account file above this size is not read. */
const ACCOUNT_FILE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * An env file by its name, in any case: `.env`, `.env.<anything>` and `<anything>.env`. The one rule of the Assistant's file tools
 * too (final review M-2).
 */
export const isEnvFileName = (name: string): boolean => {
	const lower = name.toLowerCase();
	return (
		lower === ".env" || lower.startsWith(".env.") || lower.endsWith(".env")
	);
};

/** Control characters (C0, DEL, C1) and the Unicode line and paragraph separators. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** A response: the header's `result`, and the body bytes that follow it. */
export interface Reply {
	result: Record<string, unknown>;
	body?: AsyncIterable<Uint8Array> | Uint8Array;
}

/** The ops that take a request body (a file being saved or uploaded). */
export type Body = AsyncIterable<Uint8Array>;

export interface OpsOptions {
	/** Paths are relative to this directory (the mock host); the real helper has none. */
	root?: string;
	/** The home folder inside `root` (`/` by default); only with `root`. */
	home?: string;
	/** The name in "Permission denied for <user>". Defaults to the process's account. */
	user?: string;
	/** Entries per listing (tests lower it). */
	maxEntries?: number;
	/**
	 * The folders this helper serves, absolute and normalised: every path of a request must be one of them or below one.
	 * The service for the neo user's own roots (shares, stacks, images) sets it; the login user's helper serves all.
	 */
	allow?: string[];
	/**
	 * Served folders whose children are separate things (the shares below /mnt/neo, the stacks below /srv/stacks): a link
	 * must stay inside the child it is in, not just inside the served folder. Without it the served folder is the unit.
	 */
	split?: string[];
	/**
	 * Served folders where what is made is group-writable (umask 002): the stacks folder is 2775 with files 0664 for the
	 * neo-stacks group. Everywhere else the process umask stands. Only a helper process of its own sets this (it changes
	 * the umask of the process).
	 */
	groupWrite?: string[];
	/**
	 * Deletes a folder tree, never following a link and never leaving the file system. The default is GNU `rm -r
	 * --one-file-system` (it walks with openat, so a folder swapped for a symlink during the walk cannot redirect it);
	 * tests replace it.
	 */
	removeTree?: (path: string) => Promise<void>;
	/** How long one `grep` may work before it answers with what it has (10 s; tests shorten it). */
	searchBudgetMs?: number;
	/** How long one look at a file system that may have stopped answering takes (1.5 s; tests shorten it). */
	stuckMs?: number;
	/**
	 * Where `info` looks up the names of owners and groups: real paths (not below `root`), never part of a request. NSS
	 * sources such as LDAP are not asked; such an id stays a number.
	 */
	accountFiles?: { passwd: string; group: string };
	/** The device `count` takes an entry to be on; tests replace it, as they cannot mount. */
	deviceOf?: (st: { dev: bigint; ino: bigint }) => bigint;
	/** Whether a data disk is mounted at its place; tests replace it, for the same reason. */
	diskMounted?: (path: string) => Promise<boolean>;
}

/**
 * The name of the account with this id in a passwd or group file, or null: no such id, a file that cannot be read or is
 * too large, or a name that is not one.
 */
export async function accountName(
	file: string,
	id: number,
): Promise<string | null> {
	let text: string;
	try {
		const st = await stat(file);
		if (!st.isFile() || st.size > ACCOUNT_FILE_MAX_BYTES) return null;
		text = await readFile(file, "utf8");
	} catch {
		return null;
	}
	for (const line of text.split("\n")) {
		const [name = "", , number] = line.split(":");
		if (number !== String(id)) continue;
		return name === "" || CONTROL.test(name) || Buffer.byteLength(name) > 255
			? null
			: name;
	}
	return null;
}

export interface Ops {
	readonly user: string;
	run(request: HelperRequest, body: Body): Promise<Reply>;
	/** Removes temporary files that are still around: called when the process is told to stop. */
	cleanupSync(): void;
}

/** Throws unless `value` is an absolute, normalised path without NUL or control characters. */
export function checkPath(value: unknown): string {
	if (typeof value !== "string" || value === "" || value.length > MAX_PATH) {
		throw new FsError("INVALID", "That is not a valid path");
	}
	if (!value.startsWith("/") || CONTROL.test(value)) {
		throw new FsError("INVALID", "That is not a valid path");
	}
	if (value !== "/") {
		for (const segment of value.slice(1).split("/")) {
			if (segment === "" || segment === "." || segment === "..") {
				throw new FsError("INVALID", "That is not a valid path");
			}
		}
	}
	return value;
}

/** Throws unless `value` can be a file name: one segment, at most 255 bytes, no control characters. */
export function checkName(value: unknown): string {
	if (
		typeof value !== "string" ||
		value === "" ||
		value === "." ||
		value === ".." ||
		value.includes("/") ||
		CONTROL.test(value) ||
		Buffer.byteLength(value) > 255
	) {
		throw new FsError("INVALID", "That is not a valid name");
	}
	return value;
}

/**
 * Why the bytes of a whole file are not text the editor shows, or null: a NUL near the start means binary, anything but
 * UTF-8 another encoding. The one rule for every place that shows a file as text.
 */
export function textProblem(content: Buffer): "binary" | "encoding" | null {
	if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return "binary";
	try {
		new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
	} catch {
		return "encoding";
	}
	return null;
}

/**
 * The bytes a range means in a file of `total` bytes, as the first byte and the count; null when none of it is in the
 * file. The numbers come from the request and are checked here.
 */
export function partOf(
	range: ByteRange,
	total: number,
): { start: number; size: number } | null {
	const invalid = () => new FsError("INVALID", "That is not a valid range");
	const whole = (value: unknown): value is number =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	if (typeof range !== "object" || range === null) throw invalid();
	if ("last" in range) {
		if (!whole(range.last)) throw invalid();
		if (range.last === 0 || total === 0) return null;
		const start = Math.max(0, total - range.last);
		return { start, size: total - start };
	}
	const { start, end } = range;
	if (!whole(start) || (end !== null && !(whole(end) && end >= start))) {
		throw invalid();
	}
	if (start >= total) return null;
	return { start, size: Math.min(end ?? total - 1, total - 1) - start + 1 };
}

/** The text a person reads for a Node error, as a `FsError` with a stable code. */
export function mapError(error: unknown, user: string): FsError {
	if (error instanceof FsError) return error;
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	switch (code) {
		case "ENOENT":
			return new FsError("NOT_FOUND", "Not found");
		case "EACCES":
		case "EPERM":
			return new FsError("PERMISSION", `Permission denied for ${user}`);
		case "EEXIST":
			return new FsError("EXISTS", "Already exists");
		case "ENOTEMPTY":
			return new FsError("NOT_EMPTY", "The folder is not empty");
		case "ENOTDIR":
			return new FsError("NOT_DIR", "That is not a folder");
		case "EISDIR":
			return new FsError("IS_DIR", "That is a folder");
		case "ELOOP":
			return new FsError("LOOP", "Too many levels of symbolic links");
		case "ENOSPC":
		case "EDQUOT":
			return new FsError("NO_SPACE", "There is no space left on the device");
		case "EROFS":
			return new FsError("READ_ONLY", "The file system is read-only");
		case "EXDEV":
			return new FsError(
				"CROSS_DEVICE",
				"That would move the item to another file system",
			);
		case "ENAMETOOLONG":
			return new FsError("INVALID", "The name is too long");
		default:
			return new FsError(
				"IO",
				`The operation failed${typeof code === "string" ? ` (${code})` : ""}`,
			);
	}
}

const errno = (error: unknown) =>
	(error as NodeJS.ErrnoException | undefined)?.code;

async function writeAll(handle: FileHandle, data: Uint8Array): Promise<void> {
	let offset = 0;
	while (offset < data.length) {
		const { bytesWritten } = await handle.write(
			data,
			offset,
			data.length - offset,
		);
		offset += bytesWritten;
	}
}

/** The bytes of a body, exactly `size` of them; fewer is an interrupted transfer, more is ignored by the caller's size. */
async function collect(body: Body, size: number): Promise<Buffer> {
	const parts: Uint8Array[] = [];
	let got = 0;
	for await (const chunk of body) {
		parts.push(chunk);
		got += chunk.length;
		if (got > size) throw new FsError("INVALID", "More data than announced");
	}
	if (got !== size) {
		throw new FsError("INCOMPLETE", "The transfer ended before all data came");
	}
	return Buffer.concat(parts);
}

const sizeOf = (value: unknown, max: number): number => {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new FsError("INVALID", "That is not a valid size");
	}
	if (value > max) throw new FsError("TOO_LARGE", "That is too large");
	return value;
};

/** Mtime in nanoseconds and the size: what an edit started from. */
const tokenOf = (st: { mtimeNs: bigint; size: bigint }) =>
	`${st.mtimeNs}:${st.size}`;

const modeOf = (st: { mode: number | bigint }) => Number(st.mode) & 0o7777;

function typeOf(st: {
	isFile(): boolean;
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
}): "file" | "dir" | "symlink" | "other" {
	if (st.isSymbolicLink()) return "symlink";
	if (st.isDirectory()) return "dir";
	if (st.isFile()) return "file";
	return "other";
}

let gnuRm = false;
/**
 * True when `rm` takes --one-file-system (GNU coreutils). Only a success is remembered: a probe that failed once (a
 * process limit under load) is tried again. Anything else than GNU (BSD on a developer's Mac) walks the tree itself.
 */
const hasGnuRm = async (): Promise<boolean> => {
	if (gnuRm) return true;
	const found = await new Promise<boolean>((resolve) => {
		execFile("rm", ["--version"], { env: RM_ENV }, (error, stdout) =>
			resolve(!error && /GNU coreutils/.test(stdout)),
		);
	});
	if (found) gnuRm = true;
	return found;
};
const RM_ENV = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

/** `rm -r --one-file-system`: fts with openat, so a swapped symlink cannot redirect the deletion. */
function runRm(target: string): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile(
			"rm",
			["-r", "--one-file-system", "--", target],
			{ env: RM_ENV, maxBuffer: 1024 * 1024 },
			(error, _stdout, stderr) => {
				if (!error) return resolve();
				const text = String(stderr);
				if (/Permission denied/.test(text))
					return reject(Object.assign(new Error(text), { code: "EACCES" }));
				if (/Read-only file system/.test(text))
					return reject(Object.assign(new Error(text), { code: "EROFS" }));
				if (/different device/.test(text))
					return reject(
						new FsError(
							"INVALID",
							"The folder holds another file system (a mount point), so it was not deleted completely",
						),
					);
				if (/No such file/.test(text))
					return reject(Object.assign(new Error(text), { code: "ENOENT" }));
				reject(new FsError("IO", "The folder could not be deleted completely"));
			},
		);
	});
}

export function createOps(options: OpsOptions = {}): Ops {
	const base = buildOps(options);
	/** One helper per folder a request has been confined to (I-3): the folder is its only served folder. */
	const confined = new Map<string, Ops>();
	return {
		user: base.user,
		async run(request, body) {
			const { confineTo, ...rest } = request;
			if (confineTo === undefined) return base.run(request, body);
			const folder = checkPath(confineTo);
			if (
				folder === "/" ||
				(options.allow !== undefined &&
					!options.allow.some(
						(r) => folder === r || folder.startsWith(`${r}/`),
					))
			) {
				throw new FsError("INVALID", "That place is not served here");
			}
			// N-1, final I-1: the folder is named by its real path (the caller resolved it). A link at any level of it (the folder
			// or a folder above it, swapped in after that) would make the unit the link's target, so the folder's real path must be
			// the folder itself. Checked on every request, not only when the helper for the folder is made. A folder that is
			// missing is left to the operation (it answers "Not found").
			const mockRoot = options.root;
			const own = await realpath(
				mockRoot === undefined ? folder : `${mockRoot}${folder}`,
			).catch(() => null);
			const expected =
				mockRoot === undefined
					? folder
					: `${await realpath(mockRoot).catch(() => mockRoot)}${folder}`;
			if (own !== null && own !== expected) {
				throw new FsError(
					"INVALID",
					"The folder is a link, so it is not served here",
				);
			}
			let ops = confined.get(folder);
			if (ops === undefined) {
				// The same options, with this folder as the only one served and no split folders inside it.
				ops = buildOps({ ...options, allow: [folder], split: [] });
				confined.set(folder, ops);
			}
			return ops.run(rest as HelperRequest, body);
		},
		cleanupSync() {
			base.cleanupSync();
			for (const ops of confined.values()) ops.cleanupSync();
		},
	};
}

function buildOps(options: OpsOptions): Ops {
	const root = options.root;
	const user = options.user ?? os.userInfo().username;
	const uid = process.getuid?.();
	const maxEntries = options.maxEntries ?? LIST_MAX_ENTRIES;
	/** Temporary files that exist right now. */
	const pending = new Set<string>();

	const allow = options.allow;
	const split = options.split ?? [];
	const stuckMs = options.stuckMs ?? STUCK_MS;
	const walked = (path: string, avoid: readonly string[], ms?: number) =>
		walk(path, {
			disk: real,
			...(root === undefined ? {} : { root }),
			avoid,
			...(ms === undefined ? {} : { ms }),
		});
	const unanswered = () => new FsError("IO", "The NAS does not answer");
	/**
	 * Refuses what would touch an avoided folder, before anything follows a link: a path in one, a path that leads into one,
	 * and a walk of a folder that holds one.
	 */
	async function steerClear(request: HelperRequest, avoid: readonly string[]) {
		if (request.op === "home" || request.op === "resolve") return;
		// these act on a link itself, so only the folders on the way are followed
		const itself = [
			"stat",
			"info",
			"create",
			"remove",
			"rename",
			"copy",
		].includes(request.op);
		const walks = ["tree", "grep", "count", "remove", "copy", "archive"];
		// an upload over a link replaces what the link points at
		const over =
			request.op === "upload"
				? [join(checkPath(request.dir), checkName(request.name))]
				: [];
		for (const value of [...pathsOf(request), ...over]) {
			const path = checkPath(value);
			if (avoid.some((folder) => isIn(folder, path))) throw unanswered();
			if (walks.includes(request.op) && avoid.some((f) => isIn(path, f))) {
				throw new FsError(
					"IO",
					"A NAS share below this folder does not answer",
				);
			}
			const end = await walked(itself ? dirname(path) : path, avoid, stuckMs);
			if (end.type === "avoided" || end.type === "silent") throw unanswered();
		}
	}
	/**
	 * The rules of the data disks (`DiskFences`), asked before anything follows a link. Answers what a walk from the request's
	 * folder leaves out, as paths below it.
	 */
	async function heedDisks(
		request: HelperRequest,
		disks: readonly DiskFence[],
	): Promise<string[]> {
		if (request.op === "home" || request.op === "resolve") return [];
		const own = disks.flatMap((disk) => disk.own);
		const leftOut = new Set<string>();
		// these act on a link itself, so only the folders on the way are followed
		const itself = [
			"stat",
			"info",
			"create",
			"remove",
			"rename",
			"copy",
		].includes(request.op);
		const named = pathsOf(request).map(checkPath);
		const looked =
			request.op === "upload"
				? // an upload over a link replaces what the link points at
					[...named, join(checkPath(request.dir), checkName(request.name))]
				: request.op === "extract"
					? [...named, dirname(checkPath(request.path))]
					: named;
		for (const path of looked) {
			const end = await walked(
				itself ? dirname(path) : path,
				request.avoid ?? [],
				stuckMs,
			);
			const leads = itself ? join(end.real, basename(path)) : end.real;
			const from = disks.find((disk) => isIn(disk.path, path));
			const to = disks.find((disk) => isIn(disk.path, leads));
			for (const disk of [from, to]) {
				if (!disk) continue;
				if (disk.away !== null) throw new FsError("IO", disk.away);
				if (!(await diskMounted(disk.path)))
					throw new FsError("IO", "The disk is not connected");
			}
			if (from && from !== to)
				throw new FsError(
					"INVALID",
					"That link leads off the disk, so neod does not follow it",
				);
			const ends =
				request.op === "archive" && Array.isArray(request.names)
					? [
							leads,
							...request.names.map((name) => join(leads, checkName(name))),
						]
					: [leads];
			for (const at of ends) {
				if (own.some((entry) => isIn(entry, at)))
					throw new FsError(
						"PERMISSION",
						"neod keeps its own things there (the data of apps and machines, Drop's files), so Files does not open it",
					);
				const inside = own.filter((entry) => isIn(at, entry));
				if (inside.length === 0) continue;
				if (
					["remove", "rename", "copy"].includes(request.op) ||
					(request.op === "archive" && at !== leads)
				)
					throw new FsError(
						"INVALID",
						"neod keeps its own things in this folder. Choose what is inside it instead.",
					);
				for (const entry of inside)
					leftOut.add(entry.slice(at === "/" ? 1 : at.length + 1));
			}
		}
		return [...leftOut];
	}
	/** Something is mounted at the place of a data disk. The mock host mounts nothing. */
	const diskMounted =
		options.diskMounted ??
		(root === undefined
			? async (path: string) => {
					const [here, above] = await Promise.all([
						lstat(path),
						lstat(dirname(path)),
					]).catch(() => [null, null]);
					return here !== null && above !== null && here.dev !== above.dev;
				}
			: async () => true);
	/** Refuses a request that names a path outside the served folders (the path checks come first). */
	const confine = (request: HelperRequest) => {
		for (const value of pathsOf(request)) {
			const path = checkPath(value);
			if (!allow?.some((r) => path === r || path.startsWith(`${r}/`))) {
				throw new FsError("INVALID", "That place is not served here");
			}
		}
	};
	const real = (path: string) =>
		root === undefined ? path : path === "/" ? root : `${root}${path}`;

	// With `allow` set the paths are also checked after the links are resolved: a link inside a share, a stack or an
	// image folder that leads out of the served folders is refused (the served folders themselves may be reached by a link).
	const outside = () =>
		new FsError("INVALID", "That link leads outside the served folders");
	const within = (path: string, roots: string[]) =>
		roots.some((r) => path === r || path.startsWith(`${r}/`));
	/**
	 * The folder a path is confined to, as a real path: the share or stack it is in (the first name below a split
	 * folder), or the served folder itself. Built from the real path of the served folder and the name, not by resolving
	 * the share's own path: a share that is a link must not widen it. Empty when the served folder is missing.
	 */
	async function unitOf(path: string): Promise<string[]> {
		const served = (allow ?? []).find(
			(r) => path === r || path.startsWith(`${r}/`),
		);
		if (served === undefined) return [];
		const rootReal = await realpath(real(served)).catch(() => null);
		if (rootReal === null) return [];
		const holder = holderOf(path);
		if (holder === undefined || path === served) return [rootReal];
		// A split folder inside another one (the image projects below the stacks folder) is a unit holder of its own: its
		// real path is built from the served folder's real path and the names below it, never by resolving it.
		const holderReal =
			holder === served
				? rootReal
				: join(rootReal, holder.slice(served.length + 1));
		return [
			join(holderReal, path.slice(holder.length + 1).split("/")[0] ?? ""),
		];
	}
	/**
	 * The split folder that holds `path` as one of its children (the longest, when split folders lie inside each other), or
	 * undefined when `path` is not below a split folder.
	 */
	function holderOf(path: string): string | undefined {
		let found: string | undefined;
		for (const folder of split) {
			if (
				path.startsWith(`${folder}/`) &&
				(found === undefined || folder.length > found.length)
			) {
				found = folder;
			}
		}
		return found;
	}
	/** The real path of `candidate`, or of its deepest ancestor that exists; null when a served folder itself is missing. */
	async function resolveExisting(candidate: string): Promise<string | null> {
		let current = candidate;
		for (;;) {
			try {
				return await realpath(current);
			} catch (error) {
				const code = errno(error);
				if (code === "ELOOP")
					throw new FsError("LOOP", "Too many levels of symbolic links");
				if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			}
			if ((allow ?? []).some((r) => real(r) === current)) return null;
			const up = dirname(current);
			if (up === current) return null;
			current = up;
		}
	}
	/**
	 * `follow`: the path itself is looked through (read, list, write, the folder of an upload). `parent`: only the folder
	 * it is in is (create, rename, delete and stat act on a link itself, not on what it points at).
	 */
	async function mustBeInside(path: string, how: "follow" | "parent") {
		if (allow === undefined) return;
		const [unit] = await unitOf(path);
		const holder = holderOf(path);
		const isRoot = (allow ?? []).includes(path);
		const candidate =
			how === "follow" || isRoot ? real(path) : dirname(real(path));
		const resolved = await resolveExisting(candidate);
		if (resolved === null || unit === undefined) return;
		// Acting on the share or stack entry itself (create, rename, stat of /mnt/neo/<share>): the folder it is in is the holder.
		if (how === "parent" && holder !== undefined && dirname(path) === holder) {
			if (resolved !== dirname(unit)) throw outside();
			return;
		}
		// Nothing there yet (the path or its share does not exist): the operation itself says "not found".
		if (resolved === dirname(unit) && holder !== undefined) return;
		if (!within(resolved, [unit])) throw outside();
	}
	/** After an open: the file really opened is inside its folder (no race with a link swapped after the check). */
	async function openedInside(handle: FileHandle, units: string[]) {
		if (allow === undefined) return;
		let opened: string;
		try {
			opened = await readlink(`/proc/self/fd/${handle.fd}`);
		} catch {
			return; // no /proc (a developer's Mac): the check before the open stands
		}
		opened = opened.replace(/ \(deleted\)$/, "");
		if (!within(opened, units)) throw outside();
	}
	/** Runs the real-path checks of every path a request names. */
	async function confineReal(request: HelperRequest) {
		if (allow === undefined) return;
		switch (request.op) {
			case "list":
			case "read":
			case "download":
			case "write":
			case "tree":
			case "grep":
			case "count":
			case "statfs":
				return mustBeInside(checkPath(request.path), "follow");
			case "stat":
			case "info":
			case "create":
			case "remove":
				return mustBeInside(checkPath(request.path), "parent");
			case "rename":
				await mustBeInside(checkPath(request.from), "parent");
				return mustBeInside(checkPath(request.to), "parent");
			case "upload": {
				const dir = checkPath(request.dir);
				await mustBeInside(dir, "follow");
				// an upload over a link replaces what the link points at
				return mustBeInside(join(dir, checkName(request.name)), "follow");
			}
			case "copy":
				await mustBeInside(checkPath(request.from), "parent");
				return mustBeInside(checkPath(request.to), "parent");
			case "extract": {
				// The zip is read through links; what is written goes into the folder it is in.
				const zip = checkPath(request.path);
				await mustBeInside(zip, "follow");
				return mustBeInside(dirname(zip), "follow");
			}
			case "archive":
				// The entries named are looked at, never followed (a link is left out), so the folder they are in is what is checked.
				return mustBeInside(checkPath(request.dir), "follow");
		}
	}
	const fail = (error: unknown): never => {
		throw mapError(error, user);
	};

	/** `known` is the entry's `lstat`, for a caller that has made it already. */
	async function describe(
		name: string,
		full: string,
		units: string[],
		known?: Stats,
		avoid: readonly string[] = [],
	) {
		const st = known ?? (await lstat(full));
		let target: { target: string; kind: string } | null = null;
		if (st.isSymbolicLink()) {
			const text = await readlink(full).catch(() => "");
			let kind = "broken";
			// A link into an avoided folder is not followed, and one whose target gives no answer is left behind: both are
			// taken for a folder, which says what is wrong when it is opened.
			const away =
				avoid.length > 0 && (await walked(virtual(full), avoid, stuckMs)).type;
			const look = async () => {
				const through = await stat(full);
				const found = through.isDirectory()
					? "dir"
					: through.isFile()
						? "file"
						: "other";
				if (allow === undefined || found === "other") return found;
				// A link that leads out of the served folders is not followed or described any further.
				const there = await realpath(full).catch(() => null);
				return there === null || !within(there, units) ? "other" : found;
			};
			if (away === "avoided" || away === "silent") kind = "dir";
			else
				try {
					kind = await inTime(look(), stuckMs, () => "dir");
				} catch {
					// A link that points at nothing, or at something this user may not look at.
				}
			target = { target: text, kind };
		}
		return {
			name,
			type: typeOf(st),
			size: st.size,
			mtime: Math.max(0, Math.floor(st.mtimeMs)),
			mode: modeOf(st),
			link: target,
		};
	}

	/** The path a place on disk stands for (`real` backwards). */
	const virtual = (full: string) =>
		root === undefined ? full : full.slice(root.length) || "/";
	/** A folder that is known by its name alone, because nothing of it may be asked. */
	const unseen = (name: string) => ({
		name,
		type: "dir" as const,
		size: 0,
		mtime: 0,
		mode: 0o755,
		link: null,
	});

	async function list(
		path: string,
		avoid: readonly string[] = [],
	): Promise<Reply> {
		const dirPath = real(path);
		const units = await unitOf(path);
		// The entries of a split folder (the shares) are each their own unit.
		const unitFor = async (name: string) =>
			allow !== undefined && split.includes(path) && units[0] !== undefined
				? [join(units[0], name)]
				: units;
		const names: string[] = [];
		let truncated = false;
		const dir = await opendir(dirPath);
		try {
			for await (const entry of dir) {
				if (names.length >= maxEntries) {
					truncated = true;
					break;
				}
				names.push(entry.name);
			}
		} finally {
			await dir.close().catch(() => {});
		}
		const entries: Awaited<ReturnType<typeof describe>>[] = [];
		let bytes = 0;
		for (let i = 0; i < names.length; i += DESCRIBE_CONCURRENCY) {
			const batch = await Promise.all(
				names
					.slice(i, i + DESCRIBE_CONCURRENCY)
					// An entry that vanished between the listing and the look is simply not there.
					.map(async (name) => {
						const child = join(path, name);
						if (avoid.some((folder) => isIn(folder, child)))
							return unseen(name);
						const entry = describe(
							name,
							join(dirPath, name),
							await unitFor(name),
							undefined,
							avoid,
						).catch(() => null);
						// the folder of the shares: one that stopped answering just now must not hold the listing
						return path === SHARES
							? inTime(entry, stuckMs, () => unseen(name))
							: entry;
					}),
			);
			for (const entry of batch) {
				if (!entry) continue;
				// The listing travels in one header line (4 MiB at most from a machine): names with control characters and long link
				// targets make entries big, so a folder is cut off by size as well as by count.
				bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
				if (bytes > LIST_MAX_BYTES) {
					truncated = true;
					break;
				}
				entries.push(entry);
			}
			if (bytes > LIST_MAX_BYTES) break;
		}
		return { result: { path, entries, truncated } };
	}

	/** `resolve`: where each path leads. Each is given its own time, so one that hangs does not hold the others. */
	async function resolvePaths(
		paths: readonly string[],
		avoid: readonly string[],
	): Promise<Reply> {
		return {
			result: {
				entries: await Promise.all(
					paths.map((path) => walked(checkPath(path), avoid, stuckMs)),
				),
			},
		};
	}

	async function statPath(
		path: string,
		avoid: readonly string[] = [],
	): Promise<Reply> {
		const entry = await describe(
			path === "/" ? "/" : basename(path),
			real(path),
			await unitOf(path),
			undefined,
			avoid,
		);
		return { result: { ...entry } };
	}

	/** Opens a file to read it. O_NONBLOCK so that a FIFO cannot hang the call; only a regular file is accepted. */
	async function openRegular(path: string, noFollow = false) {
		// Look first: opening a device node (a tape, a tty) can have effects of its own, even with O_NONBLOCK.
		const before = await (noFollow ? lstat : stat)(real(path));
		if (noFollow && before.isSymbolicLink())
			throw new FsError("INVALID", "That is a link");
		if (before.isDirectory()) throw new FsError("IS_DIR", "That is a folder");
		if (!before.isFile())
			throw new FsError("INVALID", "That is not a regular file");
		const handle = await open(
			real(path),
			C.O_RDONLY | C.O_NONBLOCK | (noFollow ? C.O_NOFOLLOW : 0),
		);
		try {
			await openedInside(handle, await unitOf(path));
			const st = await handle.stat({ bigint: true });
			if (st.isDirectory()) throw new FsError("IS_DIR", "That is a folder");
			if (!st.isFile()) {
				throw new FsError("INVALID", "That is not a regular file");
			}
			return { handle, st };
		} catch (error) {
			await handle.close().catch(() => {});
			throw error;
		}
	}

	async function read(path: string, noFollow = false): Promise<Reply> {
		const { handle, st } = await openRegular(path, noFollow);
		try {
			const size = Number(st.size);
			if (size > MAX_EDIT_BYTES) {
				return { result: { kind: "toolarge", size } };
			}
			const content = Buffer.alloc(size);
			let got = 0;
			while (got < size) {
				const { bytesRead } = await handle.read(content, got, size - got, got);
				if (bytesRead === 0) break;
				got += bytesRead;
			}
			// The file shrank since the stat: the token and the size are stale, so nothing of it is handed out.
			if (got < size) {
				throw new FsError("INCOMPLETE", "The file changed while it was read");
			}
			const text = content.subarray(0, got);
			const problem = textProblem(text);
			if (problem !== null) return { result: { kind: problem, size } };
			return {
				result: {
					kind: "text",
					token: tokenOf(st),
					size,
					mtime: Math.max(0, Number(st.mtimeMs)),
					mode: modeOf(st),
				},
				body: text,
			};
		} finally {
			await handle.close().catch(() => {});
		}
	}

	/** Creates the temporary file next to `target` in its folder: O_EXCL and O_NOFOLLOW, so it is always a new file. */
	async function openTemp(
		target: string,
		prefix: string,
		mode: number,
		units: string[],
	) {
		const tmp = join(
			dirname(target),
			`${prefix}${randomBytes(6).toString("hex")}.part`,
		);
		// Listed before the file exists: a stop signal that lands between the creation and the continuation of this
		// function must still find it (cleanupSync ignores a name that is not there). When `open` fails the name is only
		// taken off the list, never unlinked: it may be a file of someone else (EEXIST).
		pending.add(tmp);
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await open(
				tmp,
				C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,
				mode,
			);
		} catch (error) {
			pending.delete(tmp);
			throw error;
		}
		if (allow !== undefined) {
			try {
				await openedInside(handle, units);
			} catch (error) {
				await handle.close().catch(() => {});
				await dropTemp(tmp);
				throw error;
			}
		}
		return { handle, tmp };
	}

	const dropTemp = async (tmp: string) => {
		await unlink(tmp).catch(() => {});
		pending.delete(tmp);
	};

	async function syncDirectory(dir: string) {
		try {
			const handle = await open(dir, C.O_RDONLY | C.O_DIRECTORY);
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
		} catch {
			// Not every file system can sync a folder; the file itself was synced.
		}
	}

	async function write(
		request: Extract<HelperRequest, { op: "write" }>,
		body: Body,
	): Promise<Reply> {
		const path = checkPath(request.path);
		if (path === "/") throw new FsError("IS_DIR", "That is a folder");
		const size = sizeOf(request.size, MAX_EDIT_BYTES);
		const content = await collect(body, size);
		try {
			new TextDecoder("utf-8", { fatal: true }).decode(content);
		} catch {
			throw new FsError("INVALID", "The text is not valid UTF-8");
		}
		const force = request.force === true;
		const units = await unitOf(path);

		// Writing through a link: the link stays a link and its target changes, as an editor would do. The check
		// of permissions is the kernel's, on the resolved file and its folder.
		let target = real(path);
		const own = await lstat(target).catch((error) => {
			if (errno(error) === "ENOENT") return null;
			throw error;
		});
		if (own?.isSymbolicLink()) {
			target = await realpath(target).catch((error) => {
				if (errno(error) === "ENOENT") {
					throw new FsError("NOT_FOUND", "The link points at nothing");
				}
				throw error;
			});
		}
		const before = await stat(target, { bigint: true }).catch((error) => {
			if (errno(error) === "ENOENT") return null;
			throw error;
		});
		if (before === null && !force) {
			return { result: { status: "conflict", reason: "deleted", token: null } };
		}
		if (before) {
			if (before.isDirectory()) throw new FsError("IS_DIR", "That is a folder");
			if (!before.isFile()) {
				throw new FsError("INVALID", "That is not a regular file");
			}
			if (!force && tokenOf(before) !== request.token) {
				return {
					result: {
						status: "conflict",
						reason: "modified",
						token: tokenOf(before),
					},
				};
			}
		}

		// Replace the file whole: a temporary file next to it, synced, then renamed over it. A file of another user
		// (a group-writable one), or one with several names, keeps its owner and its names by being written in place.
		const mine =
			before === null ||
			(before.uid === BigInt(uid ?? -1) && before.nlink === 1n);
		let atomic = mine;
		if (mine) {
			let temp: Awaited<ReturnType<typeof openTemp>> | undefined;
			try {
				temp = await openTemp(target, ".neo-save-", 0o666, units);
			} catch (error) {
				// Folder not writable (or read-only): the file itself may still be.
				if (
					before &&
					["EACCES", "EPERM", "EROFS"].includes(errno(error) ?? "")
				) {
					atomic = false;
				} else throw error;
			}
			if (temp) {
				const { handle, tmp } = temp;
				try {
					await writeAll(handle, content);
					if (before) {
						await handle.chmod(modeOf(before));
						await handle
							.chown(Number(before.uid), Number(before.gid))
							.catch(() => {});
					}
					await handle.sync();
					await handle.close();
					if (before && !force) {
						// The last look before the swap: the window left is the time of one stat and one rename.
						const now = await stat(target, { bigint: true }).catch(() => null);
						if (
							!now ||
							now.ino !== before.ino ||
							tokenOf(now) !== tokenOf(before)
						) {
							await dropTemp(tmp);
							return {
								result: {
									status: "conflict",
									reason: now ? "modified" : "deleted",
									token: now ? tokenOf(now) : null,
								},
							};
						}
					}
					await rename(tmp, target);
					pending.delete(tmp);
					await syncDirectory(dirname(target));
				} catch (error) {
					await handle.close().catch(() => {});
					await dropTemp(tmp);
					throw error;
				}
			}
		}
		if (!atomic) {
			const handle = await open(target, C.O_WRONLY | C.O_NOFOLLOW);
			try {
				await openedInside(handle, units);
				await handle.truncate(0);
				await writeAll(handle, content);
				await handle.sync();
			} finally {
				await handle.close();
			}
		}
		const after = await stat(target, { bigint: true });
		return {
			result: {
				status: "saved",
				token: tokenOf(after),
				size: Number(after.size),
				mtime: Math.max(0, Number(after.mtimeMs)),
				atomic,
			},
		};
	}

	async function create(
		request: Extract<HelperRequest, { op: "create" }>,
	): Promise<Reply> {
		const path = checkPath(request.path);
		if (path === "/") throw new FsError("EXISTS", "Already exists");
		checkName(basename(path));
		if (request.mode !== undefined) {
			if (
				request.kind !== "dir" ||
				!Number.isInteger(request.mode) ||
				request.mode < 0 ||
				request.mode > 0o777
			) {
				throw new FsError("INVALID", "That is not a valid mode");
			}
		}
		if (request.kind === "dir") {
			await mkdir(real(path), request.mode);
		} else {
			const handle = await open(
				real(path),
				C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,
				0o666,
			);
			await handle.close();
		}
		return { result: {} };
	}

	/** Moves `from` to `to` without replacing anything. */
	async function rename_(
		request: Extract<HelperRequest, { op: "rename" }>,
	): Promise<Reply> {
		const from = checkPath(request.from);
		const to = checkPath(request.to);
		if (from === "/" || to === "/") {
			throw new FsError("INVALID", "The root folder cannot be renamed");
		}
		checkName(basename(to));
		if (from === to) throw new FsError("INVALID", "The name did not change");
		if (to.startsWith(`${from}/`)) {
			throw new FsError("INVALID", "A folder cannot be moved into itself");
		}
		const realFrom = real(from);
		const realTo = real(to);
		const st = await lstat(realFrom);
		if (st.isFile()) {
			// link() fails if the name is taken, in one step: no window between the check and the move.
			try {
				await link(realFrom, realTo);
				try {
					await unlink(realFrom);
				} catch (error) {
					await unlink(realTo).catch(() => {});
					throw error;
				}
				return { result: {} };
			} catch (error) {
				if (errno(error) === "EEXIST") throw error;
				if (
					!["EPERM", "ENOTSUP", "EMLINK", "ENOSYS", "EOPNOTSUPP"].includes(
						errno(error) ?? "",
					)
				) {
					throw error;
				}
				// A file system without hard links, or a file this user may not link: check, then rename.
			}
		}
		if (
			await lstat(realTo).then(
				() => true,
				() => false,
			)
		) {
			throw new FsError("EXISTS", "Already exists");
		}
		await rename(realFrom, realTo);
		return { result: {} };
	}

	/** Fails before anything is deleted if the tree holds a mount point: another file system is not ours to empty. */
	async function assertOneDevice(dir: string, dev: bigint): Promise<void> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const child = join(dir, entry.name);
			const st = await lstat(child, { bigint: true });
			if (st.dev !== dev) {
				throw new FsError(
					"INVALID",
					`${entry.name} is another file system (a mount point), so the folder is not deleted`,
				);
			}
			await assertOneDevice(child, dev);
		}
	}

	async function removeTree(dir: string): Promise<void> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const child = join(dir, entry.name);
			if (entry.isDirectory()) await removeTree(child);
			else await unlink(child);
		}
		await rmdir(dir);
	}

	async function remove(
		request: Extract<HelperRequest, { op: "remove" }>,
	): Promise<Reply> {
		const path = checkPath(request.path);
		if (path === "/") {
			throw new FsError("INVALID", "The root folder cannot be deleted");
		}
		if (allow?.includes(path)) {
			throw new FsError("INVALID", "A served folder itself cannot be deleted");
		}
		const target = real(path);
		const st = await lstat(target, { bigint: true });
		if (st.isDirectory()) {
			// A mount point (a share) is not ours to empty or remove: it is another file system.
			const parent = await lstat(dirname(target), { bigint: true });
			if (parent.dev !== st.dev) {
				throw new FsError(
					"INVALID",
					"That folder is a mount point (a share), it cannot be deleted here",
				);
			}
		}
		if (!st.isDirectory()) {
			await unlink(target);
		} else if (request.recursive === true) {
			// The scan only refuses early (before anything is deleted); the deletion itself must not be redirectable.
			await assertOneDevice(target, st.dev);
			// The scan can take long: look at the folder it is in again, and give rm the resolved path of that folder.
			await mustBeInside(path, "parent");
			const safe = join(await realpath(dirname(target)), basename(target));
			if (options.removeTree) await options.removeTree(safe);
			else if (await hasGnuRm()) await runRm(safe);
			else if (process.platform === "linux") {
				throw new FsError(
					"IO",
					"The folder could not be deleted (rm is not available)",
				);
			} else await removeTree(safe);
		} else {
			await rmdir(target);
		}
		return { result: {} };
	}

	async function upload(
		request: Extract<HelperRequest, { op: "upload" }>,
		body: Body,
	): Promise<Reply> {
		const dir = checkPath(request.dir);
		const name = checkName(request.name);
		const maxBytes = sizeOf(request.maxBytes, Number.MAX_SAFE_INTEGER);
		const size = sizeOf(request.size, maxBytes);
		const overwrite = request.overwrite === true;
		const dirReal = real(dir);
		const units = await unitOf(dir);
		if (!(await stat(dirReal)).isDirectory()) {
			throw new FsError("NOT_DIR", "That is not a folder");
		}
		const dest = join(dirReal, name);
		const existing = await lstat(dest).catch((error) => {
			if (errno(error) === "ENOENT") return null;
			throw error;
		});
		if (existing?.isDirectory()) {
			throw new FsError("IS_DIR", "A folder with that name exists");
		}
		if (existing && !overwrite) throw new FsError("EXISTS", "Already exists");
		// Replacing a link replaces what it points at; the temporary file goes next to that.
		let final = dest;
		let keep: { mode: number; uid: bigint; gid: bigint } | null = null;
		if (existing) {
			if (existing.isSymbolicLink()) {
				final = await realpath(dest).catch((error) => {
					if (errno(error) === "ENOENT") {
						throw new FsError("NOT_FOUND", "The link points at nothing");
					}
					throw error;
				});
			}
			const st = await stat(final, { bigint: true });
			if (st.isDirectory()) throw new FsError("IS_DIR", "That is a folder");
			if (!st.isFile()) {
				throw new FsError("INVALID", "That is not a regular file");
			}
			keep = { mode: modeOf(st), uid: st.uid, gid: st.gid };
		}

		const { handle, tmp } = await openTemp(final, ".neo-upload-", 0o666, units);
		let open_ = true;
		const closeHandle = async () => {
			if (open_) {
				open_ = false;
				await handle.close().catch(() => {});
			}
		};
		try {
			let received = 0;
			for await (const chunk of body) {
				received += chunk.length;
				if (received > size) {
					throw new FsError("INVALID", "More data than announced");
				}
				await writeAll(handle, chunk);
			}
			if (received !== size) {
				throw new FsError(
					"INCOMPLETE",
					"The upload ended before all data came",
				);
			}
			if (keep) {
				await handle.chmod(keep.mode);
				await handle.chown(Number(keep.uid), Number(keep.gid)).catch(() => {});
			}
			await handle.sync();
			open_ = false;
			await handle.close();
			if (overwrite) {
				await rename(tmp, final);
			} else {
				try {
					await link(tmp, dest);
					await unlink(tmp);
				} catch (error) {
					if (errno(error) === "EEXIST") throw error;
					if (
						!["EPERM", "ENOTSUP", "EMLINK", "ENOSYS", "EOPNOTSUPP"].includes(
							errno(error) ?? "",
						)
					) {
						throw error;
					}
					if (
						await lstat(dest).then(
							() => true,
							() => false,
						)
					) {
						throw new FsError("EXISTS", "Already exists");
					}
					await rename(tmp, dest);
				}
			}
			pending.delete(tmp);
			await syncDirectory(dirname(final));
			return { result: { size, name } };
		} catch (error) {
			await closeHandle();
			await dropTemp(tmp);
			throw error;
		}
	}

	async function download(path: string, range?: ByteRange): Promise<Reply> {
		const { handle, st } = await openRegular(path);
		// The range is worked out from the size of what was opened, not from a look at the path.
		const total = Number(st.size);
		let part: { start: number; size: number } | null;
		try {
			part =
				range === undefined ? { start: 0, size: total } : partOf(range, total);
		} catch (error) {
			await handle.close().catch(() => {});
			throw error;
		}
		const { start, size } = part ?? { start: 0, size: 0 };
		const result = {
			size,
			total,
			start,
			unsatisfiable: part === null,
			mtime: Math.max(0, Number(st.mtimeMs)),
			name: path === "/" ? "" : basename(path),
		};
		if (size === 0) {
			await handle.close();
			return { result, body: new Uint8Array(0) };
		}
		const stream = handle.createReadStream({
			start,
			end: start + size - 1,
			autoClose: true,
		});
		// A file that shrinks while it is sent ends the stream early: that is an error, not a short download.
		async function* exact(): AsyncGenerator<Uint8Array> {
			let sent = 0;
			for await (const chunk of stream) {
				sent += (chunk as Buffer).length;
				yield chunk as Buffer;
			}
			if (sent !== size) {
				throw new FsError("INCOMPLETE", "The file changed while it was sent");
			}
		}
		const body = Readable.from(exact(), { objectMode: false });
		// A body that is dropped unread never starts `exact`, so nothing else would end the stream.
		body.once("close", () => stream.destroy());
		return { result, body };
	}

	/** An entry name of the archive: one part of a path, with what a Windows or old tool would misread made harmless. */
	const zipPart = (part: Buffer) =>
		part.toString("utf8").replace(/[\\\p{Cc}\p{Zl}\p{Zp}]/gu, "_");

	function zipItemsOf(items: PlanItem[]): ZipItem[] {
		const used = new Set<string>();
		return items.map((item) => {
			const parts = item.segments.map(zipPart);
			const name = parts.join("/");
			if (item.dir) {
				used.add(name);
				return {
					name: `${name}/`,
					size: 0,
					mtimeMs: item.mtimeMs,
					mode: item.mode,
				};
			}
			// Two names that differ only in what was replaced above must not become one entry.
			let unique = name;
			for (let n = 2; used.has(unique); n++) {
				unique = `${[...parts.slice(0, -1), `${parts[parts.length - 1]}~${n}`].join("/")}`;
			}
			used.add(unique);
			return {
				name: unique,
				size: item.size,
				mtimeMs: item.mtimeMs,
				mode: item.mode,
			};
		});
	}

	/** The bytes of `handle`, exactly `size` of them (fewer if the file shrank: the archive then fails). Fresh buffers: a chunk may wait in a pipe. */
	async function* fileBytes(
		handle: FileHandle,
		size: number,
	): AsyncGenerator<Uint8Array> {
		try {
			let position = 0;
			while (position < size) {
				const want = Math.min(ARCHIVE_CHUNK, size - position);
				const buffer = Buffer.allocUnsafe(want);
				const { bytesRead } = await handle.read(buffer, 0, want, position);
				if (bytesRead === 0) return;
				position += bytesRead;
				yield bytesRead === want ? buffer : buffer.subarray(0, bytesRead);
			}
		} finally {
			await handle.close().catch(() => {});
		}
	}

	/**
	 * Copies a file or folder to a new name. The tree is planned first (limits are checked before anything is made), then made
	 * below the destination folder without following links; a failure, or a hang-up of the caller (its input ends), takes away
	 * what was made.
	 */
	async function copy(
		request: Extract<HelperRequest, { op: "copy" }>,
		body: Body,
	): Promise<Reply> {
		const from = checkPath(request.from);
		const to = checkPath(request.to);
		if (from === "/" || to === "/") {
			throw new FsError("INVALID", "The root folder cannot be copied");
		}
		const newName = checkName(basename(to));
		if (to === from || to.startsWith(`${from}/`)) {
			throw new FsError("INVALID", "A folder cannot be copied into itself");
		}
		const limits = {
			maxEntries: Math.max(1, sizeOf(request.maxEntries, ARCHIVE_ENTRIES_MAX)),
			maxBytes: sizeOf(request.maxBytes, Number.MAX_SAFE_INTEGER),
			maxDepth: ARCHIVE_DEPTH_MAX,
		};
		// The caller keeps its input open while it waits: the end of it is a hang-up.
		let hungUp = false;
		void (async () => {
			try {
				for await (const _chunk of body) {
					// anything sent after the request is ignored
				}
			} catch {
				// a broken input is a hang-up too
			}
			hungUp = true;
		})();
		const stillThere = () => {
			if (hungUp) throw new FsError("INCOMPLETE", "The copy was stopped");
		};

		const fromDir = dirname(from);
		const toDir = dirname(to);
		const source = await openRoot(real(fromDir));
		let plan: Awaited<ReturnType<typeof planTree>>;
		try {
			await openedInside(source.handle, await unitOf(fromDir));
			plan = await planTree(
				source,
				[Buffer.from(basename(from), "utf8")],
				limits,
			);
		} catch (error) {
			await source.handle.close().catch(() => {});
			throw error;
		}
		const reader = new PlanReader(source);
		const destination = await openRoot(real(toDir)).catch(async (error) => {
			await reader.close();
			await source.handle.close().catch(() => {});
			throw error;
		});
		const writer = new TreeWriter(destination);
		const renamed = (segments: Buffer[]) => [
			Buffer.from(newName, "utf8"),
			...segments.slice(1),
		];
		try {
			await openedInside(destination.handle, await unitOf(toDir));
			if (plan.items.length === 0) {
				throw new FsError(
					"INVALID",
					"There is nothing to copy: links, sockets and devices are not copied",
				);
			}
			const pathOf = (item: PlanItem) =>
				item.segments.map((part) => part.toString("utf8")).join("/");
			const folders: PlanItem[] = [];
			for (const item of plan.items) {
				stillThere();
				const segments = renamed(item.segments);
				if (item.dir) {
					// Writable while it is filled; its own permission bits come at the end.
					await writer.mkdir(segments, (item.mode & 0o777) | 0o700);
					folders.push(item);
					continue;
				}
				const input = await reader.open(item);
				let output: FileHandle;
				try {
					output = await writer.create(segments, item.mode & 0o777);
				} catch (error) {
					await input.close().catch(() => {});
					throw error;
				}
				let closed = false;
				try {
					let position = 0;
					while (position < item.size) {
						stillThere();
						const want = Math.min(ARCHIVE_CHUNK, item.size - position);
						const buffer = Buffer.allocUnsafe(want);
						const { bytesRead } = await input.read(buffer, 0, want, position);
						if (bytesRead === 0) {
							throw new FsError(
								"INCOMPLETE",
								"The file changed while it was copied",
							);
						}
						await writeAll(output, buffer.subarray(0, bytesRead));
						position += bytesRead;
					}
					// The read stops at the planned size, so a file that grew or was rewritten meanwhile would be copied cut off or half
					// old, half new. The plan took the size and the time (same millisecond precision), so a change fails the copy.
					const after = await input.stat({ bigint: true });
					if (
						Number(after.size) !== item.size ||
						Number(after.mtimeMs) !== item.mtimeMs
					) {
						throw new FsError(
							"INCOMPLETE",
							`${pathOf(item)} changed while the copy ran; the copy was undone and the original is unchanged`,
						);
					}
					// A write only fills the page cache on a network share: the sync and the close are where ENOSPC or EIO
					// come back, so their errors fail the copy. Only on a path that already fails is a close error dropped.
					await output.sync();
					closed = true;
					await output.close();
				} finally {
					await input.close().catch(() => {});
					if (!closed) await output.close().catch(() => {});
				}
			}
			// A file that changed after its own copy, or one added or removed meanwhile, is only seen by planning the source again:
			// the tree must be the same item by item (names, kinds, sizes, times), else the copy is not of one moment.
			const changed = (item: PlanItem) =>
				new FsError(
					"INCOMPLETE",
					`${pathOf(item)} changed while the copy ran; the copy was undone and the original is unchanged`,
				);
			let again: Awaited<ReturnType<typeof planTree>>;
			try {
				again = await planTree(
					source,
					[Buffer.from(basename(from), "utf8")],
					limits,
				);
			} catch (error) {
				// A limit the first plan did not hit means the tree grew.
				if (error instanceof FsError) throw changed(plan.items[0] as PlanItem);
				throw error;
			}
			const keyOf = (item: PlanItem) =>
				item.segments.map((part) => part.toString("hex")).join("/");
			const before = new Map(plan.items.map((item) => [keyOf(item), item]));
			const now = new Map(again.items.map((item) => [keyOf(item), item]));
			for (const item of plan.items) {
				const other = now.get(keyOf(item));
				if (
					!other ||
					other.dir !== item.dir ||
					other.size !== item.size ||
					other.mtimeMs !== item.mtimeMs
				) {
					throw changed(item);
				}
			}
			for (const item of again.items) {
				if (!before.has(keyOf(item))) throw changed(item);
			}
			for (const item of folders.reverse()) {
				await writer.chmod(renamed(item.segments), item.mode & 0o777);
			}
			stillThere();
		} catch (error) {
			await writer.rollback();
			throw error;
		} finally {
			await writer.close();
			await reader.close();
			await source.handle.close().catch(() => {});
			await destination.handle.close().catch(() => {});
		}
		return {
			result: {
				entries: plan.items.length,
				bytes: plan.bytes,
				skipped: plan.skipped,
			},
		};
	}

	/**
	 * Unpacks a zip (docs/files-browser.md, "Zip extraction"). The archive is read and checked first (names, caps, bombs), then
	 * a dry run looks at every place an entry would go, without following a link; nothing is written before both are done.
	 * `folder` into a new folder fills a temporary folder next to it and renames it at the end, so a failure leaves nothing.
	 * Elsewhere the files already written stay: the failure says which. A hang-up (the caller's input ends) stops the work.
	 */
	async function extract(
		request: Extract<HelperRequest, { op: "extract" }>,
		body: Body,
		leftOut: readonly string[],
	): Promise<Reply> {
		const path = checkPath(request.path);
		if (!/\.zip$/i.test(path)) {
			throw new FsError("INVALID", "That is not a .zip file");
		}
		if (request.target !== "folder" && request.target !== "here") {
			throw new FsError("INVALID", "That is not a valid target");
		}
		if (!["ask", "replace", "skip"].includes(request.onConflict)) {
			throw new FsError("INVALID", "That is not a valid conflict choice");
		}
		const base = dirname(path);
		const folderName = basename(path).slice(0, -4);
		if (request.target === "folder") checkName(folderName);
		const limits = {
			maxEntries: Math.max(1, sizeOf(request.maxEntries, ARCHIVE_ENTRIES_MAX)),
			maxBytes: sizeOf(request.maxBytes, Number.MAX_SAFE_INTEGER),
			maxDepth: Math.max(1, sizeOf(request.maxDepth, ARCHIVE_DEPTH_MAX)),
			ratioMax: EXTRACT_RATIO_MAX,
			ratioFloorBytes: EXTRACT_RATIO_FLOOR_BYTES,
		};
		const group = (options.groupWrite ?? []).some(
			(r) => path === r || path.startsWith(`${r}/`),
		);
		// What is made: the process umask applies to 0777 and 0666 elsewhere; in a group-writable root the bits are set exactly.
		// Setuid, setgid and sticky bits of an entry are never read, so they cannot be applied.
		const dirExact = group ? 0o2775 : undefined;
		const fileMode = (entry: UnzipEntry) => (entry.executable ? 0o777 : 0o666);
		const fileExact = (entry: UnzipEntry) =>
			group ? (entry.executable ? 0o775 : 0o664) : undefined;

		// The caller keeps its input open while it waits: the end of it is a hang-up.
		let hungUp = false;
		void (async () => {
			try {
				for await (const _chunk of body) {
					// anything sent after the request is ignored
				}
			} catch {
				// a broken input is a hang-up too
			}
			hungUp = true;
		})();
		const stillThere = () => {
			if (hungUp) throw new FsError("INCOMPLETE", "The extract was stopped");
		};
		const toFsError = (error: unknown): FsError =>
			error instanceof UnzipError
				? new FsError(error.code, error.message)
				: mapError(error, user);

		const zip = await openRegular(path);
		const toClose: { close(): Promise<void> }[] = [];
		const handles: FileHandle[] = [zip.handle];
		let baseWriter: TreeWriter | undefined;
		let writer: TreeWriter | undefined;
		let fresh = false;
		try {
			const entries = await readCentralDirectory(
				zip.handle,
				Number(zip.st.size),
				limits,
			).catch((error) => {
				throw toFsError(error);
			});

			const goesTo = (name: string) =>
				request.target === "folder" ? `${folderName}/${name}` : name;
			if (
				entries.some(({ name }) =>
					leftOut.some((own) => isIn(own, goesTo(name))),
				)
			)
				throw new FsError(
					"INVALID",
					"This zip has a folder with the name of the one neod keeps its own things in on this disk. Unpack it into a new folder.",
				);

			// Where the entries go.
			const baseRef = await openRoot(real(base));
			handles.push(baseRef.handle);
			await openedInside(baseRef.handle, await unitOf(base));
			let rootRef = baseRef;
			let targetDir = base;
			let tempName: Buffer | undefined;
			if (request.target === "folder") {
				targetDir = join(base, folderName);
				const nameBytes = Buffer.from(folderName, "utf8");
				const there = await lstat(
					Buffer.concat([baseRef.access, SLASH, nameBytes]),
				).catch((error) => {
					if (errno(error) === "ENOENT") return null;
					throw error;
				});
				if (there === null) {
					fresh = true;
					tempName = Buffer.from(
						`.${Array.from(folderName).slice(0, 40).join("")}.extract-${randomBytes(6).toString("hex")}`,
						"utf8",
					);
					const made = new TreeWriter(baseRef);
					baseWriter = made;
					await made.mkdir([tempName], 0o777);
					try {
						if (dirExact !== undefined) await made.chmod([tempName], dirExact);
						rootRef = await openChildDir(baseRef, tempName);
					} catch (error) {
						await made.rollback();
						throw error;
					}
				} else if (there.isDirectory()) {
					rootRef = await openChildDir(baseRef, nameBytes);
				} else {
					throw new FsError(
						"EXISTS",
						"A file or link with the name of the new folder is in the way",
					);
				}
				handles.push(rootRef.handle);
				try {
					await openedInside(rootRef.handle, await unitOf(targetDir));
				} catch (error) {
					await baseWriter?.rollback();
					throw error;
				}
			}
			const out = new TreeWriter(rootRef);
			writer = out;
			const segmentsOf = (name: string) =>
				name.split("/").map((part) => Buffer.from(part, "utf8"));
			const writable = entries.filter(
				(entry) =>
					!entry.macosMetadata &&
					(entry.kind === "file" || entry.kind === "dir"),
			);

			// The dry run: every parent folder must be a real folder or not there at all, and a name that exists must be of the
			// kind the entry is. A link anywhere on the way refuses the whole extract.
			const conflicts = new Set<string>();
			if (!fresh) {
				const probe = new DirChain(rootRef);
				toClose.push(probe);
				const folderKinds = new Map<string, "dir" | "absent">();
				const inTheWay = (name: string) =>
					new FsError(
						"INVALID",
						`A link or file in the target is in the way of ${name}`,
					);
				const child = async (parts: Buffer[], name: Buffer) => {
					const ref = await probe.dir(parts);
					return lstat(Buffer.concat([ref.access, SLASH, name])).catch(
						(error) => {
							if (errno(error) === "ENOENT") return null;
							throw error;
						},
					);
				};
				const folderKind = async (
					parts: Buffer[],
					label: string,
				): Promise<"dir" | "absent"> => {
					if (parts.length === 0) return "dir";
					const key = parts.map((p) => p.toString("latin1")).join("/");
					const known = folderKinds.get(key);
					if (known) return known;
					let kind: "dir" | "absent" = "absent";
					if ((await folderKind(parts.slice(0, -1), label)) === "dir") {
						const st = await child(
							parts.slice(0, -1),
							parts[parts.length - 1] as Buffer,
						);
						if (st !== null) {
							if (!st.isDirectory()) throw inTheWay(label);
							kind = "dir";
						}
					}
					folderKinds.set(key, kind);
					return kind;
				};
				let looked = 0;
				for (const entry of writable) {
					if (++looked % 500 === 0) stillThere();
					const parts = segmentsOf(entry.name);
					if (entry.kind === "dir") {
						await folderKind(parts, entry.name);
						continue;
					}
					const parent = parts.slice(0, -1);
					if ((await folderKind(parent, entry.name)) === "absent") continue;
					const st = await child(parent, parts[parts.length - 1] as Buffer);
					if (st === null) continue;
					if (st.isDirectory()) throw inTheWay(entry.name);
					conflicts.add(entry.name);
				}
				if (request.onConflict === "ask" && conflicts.size > 0) {
					return {
						result: {
							status: "conflicts",
							conflicts: [...conflicts].slice(0, EXTRACT_LIST_MAX),
							total: conflicts.size,
						},
					};
				}
			}

			// The writes.
			let files = 0;
			let dirs = 0;
			let replaced = 0;
			let kept = 0;
			const written: string[] = [];
			const skipped: { name: string; reason: string }[] = [];
			let skippedTotal = 0;
			const skip = (name: string, reason: string) => {
				skippedTotal += 1;
				if (skipped.length < EXTRACT_LIST_MAX) skipped.push({ name, reason });
			};
			try {
				for (const entry of entries) {
					stillThere();
					if (entry.macosMetadata) {
						skip(entry.name, "macos-metadata");
						continue;
					}
					if (entry.kind === "badname") {
						skip(entry.name, "name");
						continue;
					}
					if (entry.kind === "link" || entry.kind === "special") {
						skip(entry.name, entry.kind);
						continue;
					}
					const parts = segmentsOf(entry.name);
					if (entry.kind === "dir") {
						dirs += await out.mkdirp(parts, 0o777, dirExact);
						continue;
					}
					const replacing = conflicts.has(entry.name);
					if (replacing && request.onConflict === "skip") {
						kept += 1;
						continue;
					}
					dirs += await out.mkdirp(parts.slice(0, -1), 0o777, dirExact);
					await writeEntry(out, zip.handle, entry, parts, replacing);
					files += 1;
					if (replacing) replaced += 1;
					written.push(entry.name);
				}
				stillThere();
				if (fresh && tempName !== undefined) {
					await rename(
						Buffer.concat([baseRef.access, SLASH, tempName]),
						Buffer.concat([
							baseRef.access,
							SLASH,
							Buffer.from(folderName, "utf8"),
						]),
					);
				}
			} catch (error) {
				const mapped = toFsError(error);
				if (!fresh && written.length > 0) {
					const named = written.slice(0, EXTRACT_NAMED_MAX).join(", ");
					const more =
						written.length > EXTRACT_NAMED_MAX
							? ` and ${written.length - EXTRACT_NAMED_MAX} more`
							: "";
					throw new FsError(
						"INCOMPLETE",
						`The extract stopped after ${written.length} files (${mapped.message}). Written: ${named}${more}`,
					);
				}
				await out.rollback();
				await baseWriter?.rollback();
				throw mapped;
			}
			if (request.removeZip) await unlink(real(path)).catch(() => {});
			return {
				result: {
					status: "done",
					dir: targetDir,
					files,
					dirs,
					replaced,
					kept,
					skipped,
					skippedTotal,
				},
			};
		} finally {
			await writer?.close();
			await baseWriter?.close();
			for (const item of toClose) await item.close();
			for (const handle of handles) await handle.close().catch(() => {});
		}

		/** One file of the archive: a new name is created exclusively; a name that exists is replaced through a temporary file. */
		async function writeEntry(
			into: TreeWriter,
			zipHandle: FileHandle,
			entry: UnzipEntry,
			parts: Buffer[],
			replacing: boolean,
		) {
			const folder = await into.folder(parts);
			const name = parts[parts.length - 1] as Buffer;
			const final = Buffer.concat([folder, SLASH, name]);
			const mode = fileMode(entry);
			const exact = fileExact(entry);
			let tmp: Buffer | null = null;
			let output: FileHandle;
			if (replacing) {
				tmp = Buffer.concat([
					folder,
					SLASH,
					Buffer.from(`.neo-extract-${randomBytes(6).toString("hex")}.part`),
				]);
				// Listed before it exists, as in `openTemp`: a stop signal must find the file whenever it was created.
				pending.add(tmp.toString());
				try {
					output = await open(
						tmp,
						C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,
						mode,
					);
				} catch (error) {
					pending.delete(tmp.toString());
					throw error;
				}
			} else {
				output = await into.create(parts, mode);
			}
			let closed = false;
			try {
				for await (const chunk of entryStream(zipHandle, entry)) {
					stillThere();
					await writeAll(output, chunk);
				}
				if (exact !== undefined) await output.chmod(exact);
				closed = true;
				await output.close();
				if (tmp !== null) {
					await rename(tmp, final);
					pending.delete(tmp.toString());
				}
			} catch (error) {
				if (!closed) await output.close().catch(() => {});
				await unlink(tmp ?? final).catch(() => {});
				if (tmp !== null) pending.delete(tmp.toString());
				throw error;
			}
		}
	}

	/** The names in a folder, sorted, as the bytes the file system has; `more` when the folder holds more than a listing may. */
	async function namesIn(
		dir: DirRef,
	): Promise<{ names: Buffer[]; more: boolean }> {
		const names: Buffer[] = [];
		let more = false;
		// "buffer" is accepted by Node but missing from the type: the names stay the bytes the file system has.
		const listing = await opendir(dir.access, {
			encoding: "buffer" as BufferEncoding,
		});
		try {
			for await (const entry of listing) {
				if (names.length >= maxEntries) {
					more = true;
					break;
				}
				names.push(entry.name as unknown as Buffer);
			}
		} finally {
			await listing.close().catch(() => {});
		}
		return { names: names.sort(Buffer.compare), more };
	}

	const inRange = (value: unknown, min: number, max: number): number => {
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value < min ||
			value > max
		) {
			throw new FsError(
				"INVALID",
				`That is not a valid limit (${min} to ${max})`,
			);
		}
		return value;
	};

	/** Opens the folder a `tree` or `grep` starts from, and checks that it really is inside its unit. */
	async function openStart(path: string): Promise<DirRef> {
		const units = await unitOf(path);
		const start = await openRoot(real(path));
		try {
			await openedInside(start.handle, units);
		} catch (error) {
			await start.handle.close().catch(() => {});
			throw error;
		}
		return start;
	}

	/** A name or relative path as text: what the helper hands out (bytes that are not UTF-8 become U+FFFD). */
	const textOf = (segments: Buffer[]) =>
		segments.map((segment) => segment.toString("utf8")).join("/");

	async function tree(
		request: Extract<HelperRequest, { op: "tree" }>,
		leftOut: readonly string[],
	): Promise<Reply> {
		const path = checkPath(request.path);
		const maxDepth = inRange(request.maxDepth, 1, TREE_DEPTH_MAX);
		const limit = inRange(request.maxEntries, 1, TREE_ENTRIES_MAX);
		const start = await openStart(path);
		const chain = new DirChain(start);
		const entries: { path: string; type: string; size: number }[] = [];
		let truncated = false;
		let bytes = 0;
		try {
			const rootDev = (await start.handle.stat({ bigint: true })).dev;
			// Breadth first: a cut keeps the upper levels whole.
			const queue: Buffer[][] = [[]];
			for (let head = 0; head < queue.length && !truncated; head++) {
				const here = queue[head] as Buffer[];
				let dir: DirRef;
				let listed: Awaited<ReturnType<typeof namesIn>>;
				try {
					dir = await chain.dir(here);
					listed = await namesIn(dir);
				} catch (error) {
					// A folder that vanished, that this user may not read, or that was swapped for a link meanwhile is left out;
					// the start itself was checked by the open.
					if (here.length === 0) throw error;
					continue;
				}
				if (listed.more) truncated = true;
				for (const name of listed.names) {
					const st = await lstat(under(dir, name), { bigint: true }).catch(
						() => null,
					);
					if (st === null) continue;
					if (entries.length >= limit) {
						truncated = true;
						break;
					}
					const type = typeOf(st);
					const segments = [...here, name];
					const entry = {
						path: textOf(segments),
						type,
						size: type === "dir" ? 0 : Number(st.size),
					};
					bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
					if (bytes > TREE_JSON_MAX) {
						truncated = true;
						break;
					}
					entries.push(entry);
					// A mount point is listed and not entered.
					if (
						type === "dir" &&
						segments.length < maxDepth &&
						st.dev === rootDev &&
						!leftOut.includes(entry.path)
					) {
						queue.push(segments);
					}
				}
			}
		} finally {
			await chain.close();
			await start.handle.close().catch(() => {});
		}
		return { result: { entries, truncated } };
	}

	const accounts = options.accountFiles ?? {
		passwd: "/etc/passwd",
		group: "/etc/group",
	};

	async function info(
		path: string,
		avoid: readonly string[] = [],
	): Promise<Reply> {
		const st = await lstat(real(path));
		const entry = await describe(
			path === "/" ? "/" : basename(path),
			real(path),
			await unitOf(path),
			st,
			avoid,
		);
		return {
			result: {
				...entry,
				uid: st.uid,
				gid: st.gid,
				owner: await accountName(accounts.passwd, st.uid),
				group: await accountName(accounts.group, st.gid),
			},
		};
	}

	/** Free and total bytes of the file system `path` is on (a link is followed), and its device id. */
	async function fsStats(path: string): Promise<Reply> {
		const st = await stat(real(path), { bigint: true });
		const fs = await statfs(real(path), { bigint: true });
		// bavail: what an ordinary account may still use, not what only root may.
		const unit = fs.bsize;
		return {
			result: {
				freeBytes: Number(fs.bavail * unit),
				totalBytes: Number(fs.blocks * unit),
				dev: st.dev.toString(),
			},
		};
	}

	const deviceOf = options.deviceOf ?? ((st: { dev: bigint }) => st.dev);

	async function count(
		request: Extract<HelperRequest, { op: "count" }>,
		leftOut: readonly string[],
	): Promise<Reply> {
		const path = checkPath(request.path);
		const limit = inRange(request.maxEntries, 1, COUNT_ENTRIES_MAX);
		const budget = inRange(request.budgetMs, 1, COUNT_BUDGET_MS_MAX);
		const deadline = Date.now() + budget;
		const start = await openStart(path);
		const chain = new DirChain(start);
		const total = { bytes: 0, files: 0, folders: 0, unreadable: 0 };
		let complete = true;
		/** Gone meanwhile is not an entry; anything else is one this user could not look at. */
		const missed = (error: unknown) => {
			if (errno(error) !== "ENOENT") total.unreadable += 1;
			return null;
		};
		try {
			const device = deviceOf(await start.handle.stat({ bigint: true }));
			const queue: Buffer[][] = [[]];
			let stopped = false;
			for (let head = 0; head < queue.length && !stopped; head++) {
				const here = queue[head] as Buffer[];
				let dir: DirRef;
				let listed: Awaited<ReturnType<typeof namesIn>>;
				try {
					dir = await chain.dir(here);
					listed = await namesIn(dir);
				} catch (error) {
					if (here.length === 0) throw error;
					missed(error);
					continue;
				}
				if (listed.more) complete = false;
				for (const name of listed.names) {
					if (total.files + total.folders >= limit || Date.now() >= deadline) {
						complete = false;
						stopped = true;
						break;
					}
					const st = await lstat(under(dir, name), { bigint: true }).catch(
						missed,
					);
					if (st === null) continue;
					if (st.isDirectory()) {
						total.folders += 1;
						// A mount point is counted and not entered.
						if (deviceOf(st) !== device) continue;
						if (leftOut.length > 0 && leftOut.includes(textOf([...here, name])))
							continue;
						// The walk holds one open folder per level, so the depth has a limit, as for a zip and a search.
						if (here.length + 1 >= ARCHIVE_DEPTH_MAX) complete = false;
						else queue.push([...here, name]);
					} else {
						total.files += 1;
						total.bytes += Number(st.size);
					}
				}
				// "At the limit" is not known to be everything: there may be more in folders not listed yet.
				if (total.files + total.folders >= limit) {
					complete = false;
					stopped = true;
				}
			}
		} finally {
			await chain.close();
			await start.handle.close().catch(() => {});
		}
		return { result: { ...total, complete } };
	}

	/** A relative path from a request: normalised, no `.` or `..`, no control characters. */
	function checkRelative(value: unknown): string {
		if (
			typeof value !== "string" ||
			value === "" ||
			value.length > MAX_PATH ||
			value.startsWith("/") ||
			CONTROL.test(value) ||
			value
				.split("/")
				.some((part) => part === "" || part === "." || part === "..")
		) {
			throw new FsError("INVALID", "That is not a valid path");
		}
		return value;
	}

	const clip = (line: string): string => {
		if (line.length <= GREP_LINE_CHARS) return line;
		const cut = line.slice(0, GREP_LINE_CHARS);
		// Do not end on half of a surrogate pair.
		return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
	};

	/** The lines of `text`: a final line break does not start another line, and a line loses its `\r`. */
	function linesOf(text: string): string[] {
		const lines = text.split("\n");
		if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return lines.map((line) =>
			line.endsWith("\r") ? line.slice(0, -1) : line,
		);
	}

	async function grep(
		request: Extract<HelperRequest, { op: "grep" }>,
		leftOut: readonly string[],
	): Promise<Reply> {
		const path = checkPath(request.path);
		const pattern = request.pattern;
		const literal = request.literal === true;
		if (
			typeof pattern !== "string" ||
			pattern === "" ||
			pattern.length > (literal ? GREP_LITERAL_MAX : GREP_PATTERN_MAX)
		) {
			throw new FsError("INVALID", "That is not a valid search text");
		}
		const maxMatches = inRange(request.maxMatches, 1, GREP_MATCHES_MAX);
		const maxFileBytes = inRange(request.maxFileBytes, 1, GREP_FILE_BYTES_MAX);
		let glob: RegExp | null = null;
		let globByName = false;
		if (request.glob !== null) {
			if (
				typeof request.glob !== "string" ||
				request.glob.length > GLOB_MAX_CHARS
			) {
				throw new FsError("INVALID", "That is not a valid glob");
			}
			try {
				glob = globToRegExp(request.glob);
			} catch {
				throw new FsError("INVALID", "That is not a valid glob");
			}
			// Like ripgrep: a glob without a slash is about the file's name, at any depth.
			globByName = !request.glob.includes("/");
		}
		if (!Array.isArray(request.skip) || request.skip.length > GREP_SKIP_MAX) {
			throw new FsError("INVALID", "That is not a valid list of paths to skip");
		}
		const skip = new Set([...request.skip.map(checkRelative), ...leftOut]);
		const skipEnv = request.skipEnv === true;
		let script: Script | null = null;
		let sandbox: { pattern: string; text: string; max: number } | null = null;
		if (!literal) {
			try {
				new RegExp(pattern, "u");
			} catch {
				throw new FsError("INVALID", "That is not a valid regular expression");
			}
			script = new Script(
				'(() => { const re = new RegExp(pattern, "u"); const lines = text.split("\\n"); if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop(); const hits = []; for (let i = 0; i < lines.length; i++) { let line = lines[i]; if (line.endsWith("\\r")) line = line.slice(0, -1); if (re.test(line)) { hits.push(i); if (hits.length >= max) break; } } return hits; })()',
			);
			sandbox = { pattern, text: "", max: 0 };
			createContext(sandbox);
		}
		const deadline = Date.now() + (options.searchBudgetMs ?? SEARCH_BUDGET_MS);

		const matches: {
			path: string;
			line: number;
			text: string;
			before: string | null;
			after: string | null;
		}[] = [];
		let truncated = false;
		let skippedLarge = 0;
		let skippedBinary = 0;
		let bytes = 0;
		const over = () => {
			if (truncated) return true;
			if (Date.now() >= deadline) truncated = true;
			return truncated;
		};

		/**
		 * The indexes of the lines of one file that match (at most `room`). A regular expression runs in a `vm` context with a
		 * time limit: a pattern that backtracks without end is stopped there, which the event loop of this process could not do.
		 */
		function hitsIn(text: string, lines: string[], room: number): number[] {
			if (script !== null && sandbox !== null) {
				sandbox.text = text;
				sandbox.max = room;
				try {
					const found = script.runInContext(sandbox as object, {
						timeout: Math.max(1, deadline - Date.now()),
					}) as number[];
					return Array.from(found);
				} catch (error) {
					if (
						(error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT"
					)
						throw error;
					truncated = true;
					return [];
				}
			}
			const found: number[] = [];
			for (let i = 0; i < lines.length && found.length < room; i++) {
				if ((lines[i] as string).includes(pattern)) found.push(i);
			}
			return found;
		}

		async function searchFile(
			dir: DirRef,
			name: Buffer,
			rel: string,
			size: number,
		) {
			if (size > maxFileBytes) {
				skippedLarge += 1;
				return;
			}
			let handle: FileHandle;
			try {
				handle = await open(
					under(dir, name),
					C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK,
				);
			} catch {
				return; // unreadable, vanished, or swapped for a link: not searched
			}
			let text: string;
			try {
				const st = await handle.stat();
				if (!st.isFile()) return;
				if (st.size > maxFileBytes) {
					skippedLarge += 1;
					return;
				}
				const content = Buffer.alloc(st.size);
				let got = 0;
				while (got < st.size) {
					const { bytesRead } = await handle.read(
						content,
						got,
						st.size - got,
						got,
					);
					if (bytesRead === 0) break;
					got += bytesRead;
				}
				const data = content.subarray(0, got);
				if (data.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
					skippedBinary += 1;
					return;
				}
				text = data.toString("utf8");
			} catch {
				return;
			} finally {
				await handle.close().catch(() => {});
			}
			const lines = linesOf(text);
			for (const index of hitsIn(text, lines, maxMatches - matches.length)) {
				const match = {
					path: rel,
					line: index + 1,
					text: clip(lines[index] as string),
					before: index > 0 ? clip(lines[index - 1] as string) : null,
					after:
						index + 1 < lines.length ? clip(lines[index + 1] as string) : null,
				};
				bytes += Buffer.byteLength(JSON.stringify(match)) + 1;
				if (bytes > GREP_JSON_MAX) {
					truncated = true;
					return;
				}
				matches.push(match);
				if (matches.length >= maxMatches) {
					// Whether more hits exist is not looked for: reaching the limit is the cut.
					truncated = true;
					return;
				}
			}
		}

		async function walk(dir: DirRef, below: Buffer[], dev: bigint) {
			if (below.length >= ARCHIVE_DEPTH_MAX) {
				truncated = true;
				return;
			}
			let listed: Awaited<ReturnType<typeof namesIn>>;
			try {
				listed = await namesIn(dir);
			} catch {
				return;
			}
			if (listed.more) truncated = true;
			for (const name of listed.names) {
				if (over()) return;
				const segments = [...below, name];
				const rel = textOf(segments);
				if (skip.has(rel)) continue;
				const st = await lstat(under(dir, name), { bigint: true }).catch(
					() => null,
				);
				if (st === null) continue;
				if (st.isDirectory()) {
					if (st.dev !== dev) continue; // a mount point is another file system
					let child: DirRef;
					try {
						child = await openChildDir(dir, name);
					} catch {
						continue;
					}
					try {
						await walk(child, segments, dev);
					} finally {
						await child.handle.close().catch(() => {});
					}
				} else if (st.isFile()) {
					if (skipEnv && isEnvFileName(name.toString("utf8"))) continue;
					const subject = globByName ? name.toString("utf8") : rel;
					if (glob !== null && !glob.test(subject)) continue;
					await searchFile(dir, name, rel, Number(st.size));
				}
				// Links, sockets, FIFOs and devices are not searched.
			}
		}

		const start = await openStart(path);
		try {
			const dev = (await start.handle.stat({ bigint: true })).dev;
			await walk(start, [], dev);
		} finally {
			await start.handle.close().catch(() => {});
		}
		return { result: { matches, truncated, skippedLarge, skippedBinary } };
	}

	async function archive(
		request: Extract<HelperRequest, { op: "archive" }>,
	): Promise<Reply> {
		const dir = checkPath(request.dir);
		const names = request.names;
		if (
			!Array.isArray(names) ||
			names.length === 0 ||
			names.length > ARCHIVE_NAMES_MAX
		) {
			throw new FsError("INVALID", "Choose between 1 and 500 items");
		}
		for (const name of names) checkName(name);
		if (new Set(names).size !== names.length) {
			throw new FsError("INVALID", "An item is named twice");
		}
		const limits = {
			maxEntries: Math.max(1, sizeOf(request.maxEntries, ARCHIVE_ENTRIES_MAX)),
			maxBytes: sizeOf(request.maxBytes, Number.MAX_SAFE_INTEGER),
			maxDepth: ARCHIVE_DEPTH_MAX,
			skipUnreadableFiles: true,
		};
		const units = await unitOf(dir);
		const rootRef = await openRoot(real(dir));
		let plan: Awaited<ReturnType<typeof planTree>>;
		let rootStat: { dev: bigint; ino: bigint };
		try {
			await openedInside(rootRef.handle, units);
			rootStat = await rootRef.handle.stat({ bigint: true });
			plan = await planTree(
				rootRef,
				names.map((name) => Buffer.from(name, "utf8")),
				limits,
			);
		} finally {
			await rootRef.handle.close().catch(() => {});
		}
		if (plan.items.length === 0) {
			throw new FsError(
				"INVALID",
				"There is nothing to pack: links, sockets and devices are left out",
			);
		}
		const items = zipItemsOf(plan.items);
		const total = zipLayout(items).total;
		const only = names.length === 1 ? (names[0] as string) : undefined;
		const base = only ?? (dir === "/" ? "" : basename(dir));
		const zipName = `${zipPart(Buffer.from(base, "utf8")) || "files"}.zip`;
		const result = {
			size: total,
			mtime: Date.now(),
			name: Buffer.byteLength(zipName) > 255 ? "archive.zip" : zipName,
			entries: plan.items.length,
			bytes: plan.bytes,
			skipped: plan.skipped,
		};
		if (request.dryRun === true) return { result };

		// The second pass opens every file again, from the folder, one step at a time without following links.
		async function* body(): AsyncGenerator<Uint8Array> {
			const again = await openRoot(real(dir));
			const reader = new PlanReader(again);
			try {
				await openedInside(again.handle, units);
				const now = await again.handle.stat({ bigint: true });
				if (now.dev !== rootStat.dev || now.ino !== rootStat.ino) {
					throw new FsError(
						"INCOMPLETE",
						"The folder changed while it was read",
					);
				}
				yield* writeZip(items, async function* (_item, index) {
					const handle = await reader.open(plan.items[index] as PlanItem);
					yield* fileBytes(handle, (plan.items[index] as PlanItem).size);
				});
			} finally {
				await reader.close();
				await again.handle.close().catch(() => {});
			}
		}
		return { result, body: body() };
	}

	return {
		user,
		async run(request, body) {
			try {
				// only the login user's helper answers where links lead: the other one is bound to the folders it serves
				if (request.op === "resolve" && allow !== undefined)
					throw new FsError("INVALID", "That place is not served here");
				if (allow !== undefined) confine(request);
				if (request.avoid?.length) await steerClear(request, request.avoid);
				const leftOut = request.disks?.length
					? await heedDisks(request, request.disks)
					: [];
				if (allow !== undefined) await confineReal(request);
				if (
					options.groupWrite &&
					pathsOf(request).some((p) =>
						options.groupWrite?.some((r) => p === r || p.startsWith(`${r}/`)),
					)
				) {
					// One request per helper process: what this request makes is group-writable (the stacks folder's convention).
					process.umask(0o002);
				}
				switch (request.op) {
					case "home": {
						const home =
							root === undefined ? os.homedir() : (options.home ?? "/");
						// A machine's account can be without its home folder; no place is made of one that is not there.
						const homeMissing =
							root === undefined &&
							!(await stat(home).then(
								(found) => found.isDirectory(),
								() => false,
							));
						return {
							result: {
								home,
								user,
								...(homeMissing ? { homeMissing } : {}),
								// The account the helper runs as: what a folder made in the home folder belongs to.
								// Left out where the platform has no ids: a made-up 0 would pass for root.
								...(process.getuid && process.getgid
									? { uid: process.getuid(), gid: process.getgid() }
									: {}),
							},
						};
					}
					case "resolve":
						return await resolvePaths(request.paths, request.avoid ?? []);
					case "list":
						return await list(checkPath(request.path), request.avoid);
					case "stat":
						return await statPath(checkPath(request.path), request.avoid);
					case "read":
						return await read(
							checkPath(request.path),
							request.noFollow === true,
						);
					case "write":
						return await write(request, body);
					case "create":
						return await create(request);
					case "rename":
						return await rename_(request);
					case "remove":
						return await remove(request);
					case "upload":
						return await upload(request, body);
					case "download":
						return await download(checkPath(request.path), request.range);
					case "copy":
						return await copy(request, body);
					case "extract":
						return await extract(request, body, leftOut);
					case "archive":
						return await archive(request);
					case "tree":
						return await tree(request, leftOut);
					case "grep":
						return await grep(request, leftOut);
					case "info":
						return await info(checkPath(request.path), request.avoid);
					case "statfs":
						return await fsStats(checkPath(request.path));
					case "count":
						return await count(request, leftOut);
					default:
						throw new FsError("INVALID", "Unknown operation");
				}
			} catch (error) {
				return fail(error);
			}
		},
		cleanupSync() {
			for (const tmp of pending) {
				try {
					unlinkSync(tmp);
				} catch {
					// Gone already.
				}
			}
			pending.clear();
		},
	};
}
