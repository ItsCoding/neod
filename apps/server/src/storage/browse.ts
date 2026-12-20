import { opendir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	IsoName,
	type MountName,
	NasEntry,
	NeoError,
	ShareRelPath,
} from "@neo/shared";

// File access below a share (4.2b). Everything that reads a share goes through `confine`: the path is built from a
// validated share name and a validated relative path, then its real path must be the path itself, so a symlink on the
// share (or a share that is itself a link) cannot lead out of /mnt/neo/<name>. Every file system call on a share is
// bounded by `within`: a hung NFS server blocks a libuv thread for as long as it is gone, and neo must keep answering.

export const MAX_BROWSE_ENTRIES = 500;
const IMAGE_FILE = /\.(iso|img|qcow2|raw|vmdk|vhdx)$/i;
/** A folder name that the relative path schema accepts; others cannot be chosen, so they are not offered. */
const PLAIN_FOLDER = /^[A-Za-z0-9._ -]{1,200}$/;

export class DeadlineError extends Error {}

/** Answers with the promise's value, or rejects after `ms` (the promise is left to finish or hang by itself). */
export function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new DeadlineError("deadline")), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

export const unavailableShare = (name: string): NeoError =>
	new NeoError("UNAVAILABLE", `The NAS share ${name} is not answering`);

/** Runs a file system call on a share; a call that hangs or fails with an I/O error is UNAVAILABLE, not an internal error. */
export async function onShare<T>(
	name: string,
	promise: Promise<T>,
	ms: number,
): Promise<T> {
	try {
		return await within(promise, ms);
	} catch (error) {
		if (error instanceof NeoError) throw error;
		if (error instanceof DeadlineError) throw unavailableShare(name);
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR")
			throw new NeoError("NOT_FOUND", "That folder does not exist");
		if (code === "EACCES" || code === "EPERM")
			throw new NeoError("FORBIDDEN", "neod cannot read that folder");
		throw unavailableShare(name);
	}
}

/** `<root>/<name>/<rel>` as text. Pure: no file system, so it is safe to call for any share. */
export function sharePath(root: string, name: MountName, rel: string): string {
	const parsed = ShareRelPath.safeParse(rel);
	if (!parsed.success)
		throw new NeoError("INVALID", "The folder must be a plain relative path");
	return parsed.data === "" ? join(root, name) : join(root, name, parsed.data);
}

/**
 * The folder `<root>/<name>/<rel>`, proven to be a real folder inside the share: its real path equals the path built
 * from the names (no symlink anywhere in it, the share included) and it is a directory. Returns that path.
 */
export async function confine(
	root: string,
	name: MountName,
	rel: string,
	ms: number,
): Promise<string> {
	const target = sharePath(root, name, rel);
	const base = join(await onShare(name, realpath(root), ms), name);
	if ((await onShare(name, realpath(join(root, name)), ms)) !== base)
		throw new NeoError("INVALID", "The share is not where neod mounts it");
	const expected = rel === "" ? base : join(base, rel);
	const real = await onShare(name, realpath(target), ms);
	if (real !== expected)
		throw new NeoError(
			"INVALID",
			"The folder must not be, or go through, a symbolic link",
		);
	const info = await onShare(name, stat(real), ms);
	if (!info.isDirectory())
		throw new NeoError("INVALID", "That is not a folder");
	return real;
}

/**
 * The folders and image files of `<share>/<rel>`: names and sizes only, folders first, no hidden entries, no symlinks
 * (the directory entry itself is judged, never what it points to), at most 500.
 */
export async function browseShare(
	root: string,
	name: MountName,
	rel: string,
	ms: number,
): Promise<NasEntry[]> {
	const dir = await confine(root, name, rel, ms);
	const entries: NasEntry[] = [];
	const handle = await onShare(name, opendir(dir), ms);
	try {
		let seen = 0;
		while (true) {
			const entry = await onShare(name, handle.read(), ms);
			if (entry === null) break;
			if (++seen > MAX_BROWSE_ENTRIES) break;
			if (entry.name.startsWith(".")) continue;
			if (entry.isDirectory()) {
				if (PLAIN_FOLDER.test(entry.name))
					entries.push({ name: entry.name, dir: true, sizeBytes: null });
			} else if (
				entry.isFile() &&
				IMAGE_FILE.test(entry.name) &&
				IsoName.safeParse(entry.name).success
			) {
				const size = await onShare(name, stat(join(dir, entry.name)), ms).then(
					(s) => s.size,
					() => null,
				);
				if (size !== null)
					entries.push({ name: entry.name, dir: false, sizeBytes: size });
			}
		}
	} finally {
		await handle.close().catch(() => {});
	}
	return entries
		.map((e) => NasEntry.parse(e))
		.sort(
			(a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name),
		);
}
