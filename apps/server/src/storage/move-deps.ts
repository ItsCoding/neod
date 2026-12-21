import { lstat, readdir, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FileCount, FileFsStats } from "@neo/shared";
import { FilesFailure } from "../files/service.js";
import {
	type EndInfo,
	type FolderEnd,
	type MoveDeps,
	moveKey,
} from "./move-folder.js";

// What `planMove` asks of the two ends: how much is in a folder, how much room there is, and whether a stopped move left its journal.
// A folder on a share or on this host is looked at here (nothing followed). A folder in the home folder is looked at only through the
// file service (the helper that runs as the login user): neo.service is shut out of `/home` and stays so.

const SYSTEM = new Set(["lost+found", "#recycle", "@eaDir", ".Trash-1000"]);

/** The part of the file service the move needs; the real service has it. */
export interface HomeFiles {
	count?: (path: string) => Promise<FileCount>;
	statfs(path: string): Promise<FileFsStats>;
	list(path: string): Promise<{ entries: { name: string }[] }>;
}

export interface MoveDepsOptions {
	home?: HomeFiles | undefined;
	/** `<root>/<moveKey>/journal.jsonl` is what a stopped move leaves. */
	journalRoot: string;
}

const missing = (error: unknown): boolean =>
	(error as { code?: string }).code === "ENOENT" ||
	(error as { code?: string }).code === "ENOTDIR" ||
	(error instanceof FilesFailure && error.filesCode === "NOT_FOUND");

/** Counts a folder on this host: regular files and their bytes, and what is neither a file nor a folder. Nothing is followed. */
async function walk(
	path: string,
): Promise<{ files: number; bytes: number; special: number }> {
	const out = { files: 0, bytes: 0, special: 0 };
	const stack = [path];
	while (stack.length > 0) {
		const folder = stack.pop() as string;
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			const full = join(folder, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.isFile()) {
				out.files += 1;
				out.bytes += (await lstat(full)).size;
			} else out.special += 1;
		}
	}
	return out;
}

export function createMoveDeps(o: MoveDepsOptions): MoveDeps {
	const home = (): HomeFiles => {
		if (!o.home)
			throw new Error("The home folder is not available on this host");
		return o.home;
	};
	return {
		async info(end, sub): Promise<EndInfo | null> {
			const path = sub ? join(end.path, sub) : end.path;
			if (end.kind === "home") {
				const files = home();
				try {
					const names = (await files.list(path)).entries;
					if (!files.count)
						throw new Error("The home folder cannot be sized here");
					const [count, fs] = await Promise.all([
						files.count(path),
						files.statfs(path),
					]);
					return {
						files: count.files,
						bytes: count.bytes,
						special: 0,
						dev: fs.dev,
						empty: names.every((e) => SYSTEM.has(e.name)),
					};
				} catch (error) {
					if (missing(error)) return null;
					throw error;
				}
			}
			try {
				const info = await lstat(path);
				if (info.isSymbolicLink())
					return {
						files: 0,
						bytes: 0,
						special: 1,
						dev: String(info.dev),
						empty: false,
					};
				if (!info.isDirectory()) return null;
				const counted = await walk(path);
				const names = await readdir(path);
				return {
					...counted,
					dev: String(info.dev),
					empty: names.every((name) => SYSTEM.has(name)),
				};
			} catch (error) {
				if (missing(error)) return null;
				throw error;
			}
		},

		async space(end) {
			let path = end.path;
			for (;;) {
				try {
					if (end.kind === "home") {
						const fs = await home().statfs(path);
						return { freeBytes: fs.freeBytes, dev: fs.dev };
					}
					const [space, info] = await Promise.all([statfs(path), stat(path)]);
					return {
						freeBytes: space.bavail * space.bsize,
						dev: String(info.dev),
					};
				} catch (error) {
					const up = dirname(path);
					if (!missing(error) || up === path) throw error;
					path = up;
				}
			}
		},

		async resumable(from, to) {
			try {
				await stat(join(o.journalRoot, moveKey(from, to), "journal.jsonl"));
				return true;
			} catch {
				return false;
			}
		},
	};
}
