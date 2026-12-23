import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	rename,
	rmdir,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";

// Where the UEFI and TPM files go that the helper would delete or replace (second box, settle fix round 2): a folder of neod's own,
// root only, `<keptDir>/<machine uuid>/<time>-<kind>/<file name>`. TPM state is secret: nothing here ever logs or returns content.
//
// The file is COPIED here (written, synced, renamed into place) and only then removed where it was, not renamed: the helper's sandbox
// binds each folder it may write as a mount of its own (`ReadWritePaths=`), and a rename across mounts fails (EXDEV) even on one file
// system. A copy that cannot be written stops the operation before anything is removed.
//
// Kept: the newest `KEPT_NEWEST` sets of each kind of a machine, always; an older one only goes once it is `KEPT_DAYS` old. The same
// bytes set aside again are not stored twice: the set that holds them gets the new time.

export const KEPT_NEWEST = 5;
export const KEPT_DAYS = 90;
const DAY_MS = 24 * 3_600_000;

export type KeptKind = "nvram" | "tpm";

export interface KeptSource {
	/** The file to keep, through the opened folder it is in. */
	path: string;
	/** Its name without what the helper adds to it: the name it has in libvirt's folder, and is put back as. */
	name: string;
}

export interface AsideDeps {
	/** neod's folder (root only, made by install stage 65). */
	keptDir: string;
	rootUid: number;
	now: () => number;
	maxBytes: number;
	/** A test seam: called before every operation that changes something. */
	hook?: (point: "file") => Promise<void> | void;
}

const DIR_FLAGS =
	constants.O_RDONLY |
	constants.O_DIRECTORY |
	constants.O_NOFOLLOW |
	constants.O_NONBLOCK |
	constants.O_NOCTTY;
const READ_FLAGS =
	constants.O_RDONLY |
	constants.O_NOFOLLOW |
	constants.O_NONBLOCK |
	constants.O_NOCTTY;
const SET_NAME = /^(\d{8}T\d{6}Z)-(nvram|tpm)(?:-(\d+))?$/;
const PARTIAL = ".partial-";

const code = (error: unknown): string | undefined =>
	(error as NodeJS.ErrnoException).code;

const wrongFolder = (path: string) =>
	new NeoError(
		"CONFLICT",
		`neod's folder for older UEFI and TPM files is not as it should be (${path} must be a folder of root that only root may enter), so nothing was changed`,
	);

/** A folder of the kept tree: a real folder (never a link) of root that nobody else may enter. */
async function checked(deps: AsideDeps, path: string): Promise<void> {
	let handle: FileHandle;
	try {
		handle = await open(path, DIR_FLAGS);
	} catch (error) {
		if (code(error) === "ENOENT")
			throw new NeoError(
				"CONFLICT",
				`neod's folder for older UEFI and TPM files (${path}) is not there, so nothing was changed. Run neod's installer on that box again`,
			);
		throw wrongFolder(path);
	}
	try {
		const info = await handle.stat();
		if (
			!info.isDirectory() ||
			info.uid !== deps.rootUid ||
			(info.mode & 0o077) !== 0
		)
			throw wrongFolder(path);
	} finally {
		await handle.close().catch(() => {});
	}
}

async function syncDir(path: string): Promise<void> {
	const handle = await open(path, DIR_FLAGS);
	try {
		await handle.sync();
	} finally {
		await handle.close().catch(() => {});
	}
}

/** The bytes of a regular file; null for what is not there or is not a file (a link holds nothing of the machine's). */
async function bytesOf(deps: AsideDeps, path: string): Promise<Buffer | null> {
	let handle: FileHandle;
	try {
		handle = await open(path, READ_FLAGS);
	} catch (error) {
		if (code(error) === "ENOENT" || code(error) === "ELOOP") return null;
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) return null;
		if (info.size > deps.maxBytes)
			throw new NeoError(
				"CONFLICT",
				`A UEFI or TPM file of the machine is larger than neod keeps aside (${Math.round(deps.maxBytes / 2 ** 20)} MiB), so nothing was changed. Such a file is not one libvirt makes: look at it on that box and move it away by hand, then try again`,
			);
		const buffer = Buffer.alloc(info.size);
		let at = 0;
		while (at < info.size) {
			const { bytesRead } = await handle.read(buffer, at, info.size - at, at);
			if (bytesRead === 0) break;
			at += bytesRead;
		}
		return buffer.subarray(0, at);
	} finally {
		await handle.close().catch(() => {});
	}
}

interface KeptSet {
	entry: string;
	stamp: string;
	n: number;
}

/** The sets of one kind of a machine, the newest first. */
async function setsOf(machine: string, kind: KeptKind): Promise<KeptSet[]> {
	const out: KeptSet[] = [];
	for (const entry of await readdir(machine)) {
		const match = SET_NAME.exec(entry);
		if (!match || match[2] !== kind) continue;
		out.push({
			entry,
			stamp: match[1] as string,
			n: Number(match[3] ?? 1),
		});
	}
	return out.sort((a, b) => b.stamp.localeCompare(a.stamp) || b.n - a.n);
}

const stampOf = (ms: number): string =>
	new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

const timeOf = (stamp: string): number =>
	Date.parse(
		stamp.replace(
			/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
			"$1-$2-$3T$4:$5:$6Z",
		),
	);

/** A name nothing has yet: the same kind twice in one second gets `-2`, `-3`, ... An earlier set is never written over. */
async function freeName(
	deps: AsideDeps,
	machine: string,
	kind: KeptKind,
): Promise<string> {
	const stamp = stampOf(deps.now());
	const last = (await setsOf(machine, kind))
		.filter((s) => s.stamp === stamp)
		.reduce((most, s) => Math.max(most, s.n), 0);
	for (let n = last + 1; ; n++) {
		const name = `${stamp}-${kind}${n > 1 ? `-${n}` : ""}`;
		const taken = await lstat(join(machine, name)).then(
			() => true,
			(error: unknown) => {
				if (code(error) === "ENOENT") return false;
				throw error;
			},
		);
		if (!taken) return name;
	}
}

/** Removes a folder of the kept tree and the files in it (a set that is too old, or one that was not finished). */
async function removeSet(deps: AsideDeps, path: string): Promise<void> {
	const info = await lstat(path);
	await deps.hook?.("file");
	// (anything else under this name is not ours to follow: only the name goes)
	if (!info.isDirectory()) return unlink(path);
	for (const file of await readdir(path)) {
		await deps.hook?.("file");
		await unlink(join(path, file));
	}
	await deps.hook?.("file");
	await rmdir(path);
}

/**
 * Whether a set holds exactly these files. One that cannot be read (a damaged file) does not: the files are kept once more, and the
 * damaged set stands in nobody's way.
 */
const holds = (
	deps: AsideDeps,
	set: string,
	files: readonly { name: string; bytes: Buffer }[],
): Promise<boolean> => sameFiles(deps, set, files).catch(() => false);

async function sameFiles(
	deps: AsideDeps,
	set: string,
	files: readonly { name: string; bytes: Buffer }[],
): Promise<boolean> {
	if (!(await lstat(set)).isDirectory()) return false;
	const names = (await readdir(set)).sort();
	if (names.join("\0") !== files.map((f) => f.name).join("\0")) return false;
	for (const file of files) {
		const kept = await bytesOf(deps, join(set, file.name));
		if (!kept?.equals(file.bytes)) return false;
	}
	return true;
}

async function write(path: string, bytes: Buffer): Promise<void> {
	const handle = await open(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o600,
	);
	try {
		await handle.writeFile(bytes);
		await handle.sync();
	} finally {
		await handle.close().catch(() => {});
	}
}

/** Takes away the sets that are beyond the newest and old enough. Never a reason to fail: what was asked for is kept already. */
async function prune(
	deps: AsideDeps,
	machine: string,
	kind: KeptKind,
): Promise<void> {
	const before = deps.now() - KEPT_DAYS * DAY_MS;
	for (const set of (await setsOf(machine, kind)).slice(KEPT_NEWEST))
		if (timeOf(set.stamp) < before)
			await removeSet(deps, join(machine, set.entry));
}

/** What the owner can do about it, by the system's own word for what went wrong. */
const WAY_ON: Record<string, string> = {
	ENOSPC: "Free room on the system disk of that box, then try again",
	EDQUOT: "Free room on the system disk of that box, then try again",
	EROFS:
		"The system disk of that box can only be read, or neod's helper may not write there: run neod's installer on that box again and look at its disk",
	EIO: "The system disk of that box reports errors: look at its health before you try again",
};

/**
 * Keeps a copy of these files of one kind of a machine as one set. Returns the machine's folder, or null when there was nothing to
 * keep (no file, or only empty ones). Throws when the copy could not be made durable: the caller then removes nothing.
 */
export async function keepAside(
	deps: AsideDeps,
	uuid: string,
	kind: KeptKind,
	sources: readonly KeptSource[],
): Promise<string | null> {
	try {
		const files: { name: string; bytes: Buffer }[] = [];
		for (const source of sources) {
			const bytes = await bytesOf(deps, source.path);
			if (bytes) files.push({ name: source.name, bytes });
		}
		if (files.every((f) => f.bytes.length === 0)) return null;
		files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

		await checked(deps, deps.keptDir);
		const machine = join(deps.keptDir, uuid);
		await deps.hook?.("file");
		await mkdir(machine, { mode: 0o700 }).catch((error: unknown) => {
			if (code(error) !== "EEXIST") throw error;
		});
		await checked(deps, machine);
		await syncDir(deps.keptDir);

		// a set of an earlier run that was cut off: its source is still where it was
		const partial = join(machine, `${PARTIAL}${kind}`);
		if (
			await lstat(partial).then(
				() => true,
				() => false,
			)
		)
			await removeSet(deps, partial);

		for (const set of await setsOf(machine, kind)) {
			const path = join(machine, set.entry);
			if (!(await holds(deps, path, files))) continue;
			const name = await freeName(deps, machine, kind);
			await deps.hook?.("file");
			await rename(path, join(machine, name));
			await syncDir(machine);
			return machine;
		}

		try {
			await deps.hook?.("file");
			await mkdir(partial, { mode: 0o700 });
			for (const file of files) {
				await deps.hook?.("file");
				await write(join(partial, file.name), file.bytes);
			}
			await syncDir(partial);
			const name = await freeName(deps, machine, kind);
			await deps.hook?.("file");
			await rename(partial, join(machine, name));
			await syncDir(machine);
		} catch (error) {
			await removeSet(deps, partial).catch(() => {});
			throw error;
		}
		await prune(deps, machine, kind).catch(() => {});
		return machine;
	} catch (error) {
		if (error instanceof NeoError) throw error;
		// the code of the system says why (ENOSPC, EIO); no file name of a secret and no content
		throw new NeoError(
			"CONFLICT",
			`neod could not keep the older UEFI and TPM files aside (${code(error) ?? "error"}), so nothing was changed. ${WAY_ON[code(error) ?? ""] ?? "The journal of neo-helper on that box may say more"}`,
		);
	}
}
