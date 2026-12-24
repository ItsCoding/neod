// The set of files of a stack (or an image project) that a snapshot holds (docs/stack-files.md). The folder is not trusted:
// someone else may be writing in it (a container with a bind mount, a share client), so the walk never follows a link, never
// leaves the folder's file system, and reads a file through folders that are opened one step at a time without following a
// link (the same way the files helper reads a tree, files/tree.ts).
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { posix } from "node:path";
import { parse as parseYaml } from "yaml";
import {
	type DirRef,
	openChildDir,
	openRoot,
	type PlanItem,
	PlanReader,
} from "../files/tree.js";

export interface SnapshotRules {
	/** Names at the top of the folder that are never versioned (a stack: `compose.yaml`, `.env`; an image project: none). */
	alwaysExclude: string[];
	/**
	 * Relative paths inside the folder that are live data (a bind mount's source): a file, or a folder and everything in it.
	 * `.` stands for the folder itself.
	 */
	excludePaths: string[];
	maxBytes: number;
	/** At most this many files are planned (default 100 000): a folder with more is refused as soon as it is seen. */
	maxFiles?: number;
}

export interface SnapshotFile {
	/** Relative to the folder, `/` between the parts. */
	path: string;
	size: number;
	executable: boolean;
	/** The git blob id (SHA-1 of `blob <size>\0` and the bytes). */
	oid: string;
}

export type SnapshotSet =
	| {
			ok: true;
			files: SnapshotFile[];
			bytes: number;
			/** Symlinks: not versioned, listed for the log. */
			notVersioned: string[];
	  }
	| { ok: false; reason: string };

const MAX_DEPTH = 100;
const MAX_FILES = 100_000;
const SLASH = Buffer.from("/");
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const HASH_CHUNK = 256 * 1024;

class SetFailure extends Error {}

/** `61 MB` from 10 MB on, one decimal from 1 MB, bytes below. */
export function sizeText(bytes: number): string {
	const mb = bytes / (1024 * 1024);
	if (mb >= 10) return `${Math.ceil(mb)} MB`;
	if (mb >= 1) return `${Math.ceil(mb * 10) / 10} MB`;
	return `${bytes} bytes`;
}

const code = (error: unknown) =>
	(error as NodeJS.ErrnoException | undefined)?.code ?? "EIO";

const byPath = (a: { path: string }, b: { path: string }) =>
	a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/**
 * The files of `dir` as a snapshot holds them: every regular file, minus the rules' exclusions, every `.git` at any depth, and
 * links (listed in `notVersioned`, their targets never read). Folders on another file system, sockets, FIFOs and devices are
 * ignored. Over `maxBytes` there is no set; neither when a file or folder cannot be read.
 */
export async function snapshotSet(
	dir: string,
	rules: SnapshotRules,
): Promise<SnapshotSet> {
	const exclude = new Set(rules.excludePaths);
	if (exclude.has("."))
		return { ok: true, files: [], bytes: 0, notVersioned: [] };
	const top = new Set(rules.alwaysExclude);
	const maxFiles = rules.maxFiles ?? MAX_FILES;
	const planned: { item: PlanItem; path: string }[] = [];
	const notVersioned: string[] = [];
	let root: DirRef | undefined;
	try {
		root = await openRoot(dir);
		const rootDev = (await root.handle.stat({ bigint: true })).dev;
		let total = 0;

		const walk = async (
			ref: DirRef,
			below: Buffer[],
			names: string[],
			depth: number,
		): Promise<void> => {
			if (depth > MAX_DEPTH) {
				throw new SetFailure(`${names.join("/")} is nested too deeply`);
			}
			const label = names.join("/");
			let entries: Buffer[];
			try {
				entries = [];
				// "buffer" is accepted by Node but missing from the type: the names stay the bytes the file system has.
				const listing = await opendir(ref.access, {
					encoding: "buffer" as BufferEncoding,
				});
				try {
					for await (const entry of listing) {
						entries.push(entry.name as unknown as Buffer);
					}
				} finally {
					await listing.close().catch(() => {});
				}
			} catch (error) {
				throw new SetFailure(`${label} cannot be read (${code(error)})`);
			}
			entries.sort(Buffer.compare);
			for (const raw of entries) {
				let name: string;
				try {
					name = UTF8.decode(raw);
				} catch {
					throw new SetFailure(
						`${[...names, raw.toString("utf8")].join("/")} has a name that is not valid UTF-8`,
					);
				}
				const path = [...names, name].join("/");
				if (name === ".git") continue;
				if (names.length === 0 && top.has(name)) continue;
				if (exclude.has(path)) continue;
				const full = Buffer.concat([ref.access, SLASH, raw]);
				let st: BigIntStats;
				try {
					st = await lstat(full, { bigint: true });
				} catch (error) {
					if (code(error) === "ENOENT") continue;
					throw new SetFailure(`${path} cannot be read (${code(error)})`);
				}
				if (st.isSymbolicLink()) {
					notVersioned.push(path);
				} else if (st.isDirectory()) {
					if (st.dev !== rootDev) continue;
					let child: DirRef;
					try {
						child = await openChildDir(ref, raw);
					} catch (error) {
						throw new SetFailure(`${path} cannot be read (${code(error)})`);
					}
					try {
						await walk(child, [...below, raw], [...names, name], depth + 1);
					} finally {
						await child.handle.close().catch(() => {});
					}
				} else if (st.isFile()) {
					total += Number(st.size);
					// M-1: no walk of what is far over the cap (a node_modules, a dataset), and no unbounded list of plans
					if (total > rules.maxBytes) {
						throw new SetFailure(
							`the files are at least ${sizeText(total)} (the limit is ${sizeText(rules.maxBytes)})`,
						);
					}
					if (planned.length >= maxFiles) {
						throw new SetFailure(`the folder has more than ${maxFiles} files`);
					}
					planned.push({
						path,
						item: {
							segments: [...below, raw],
							dir: false,
							size: Number(st.size),
							mtimeMs: Number(st.mtimeMs),
							mode: Number(st.mode) & 0o7777,
							dev: st.dev,
						},
					});
				}
			}
		};
		await walk(root, [], [], 0);

		const files: SnapshotFile[] = [];
		const reader = new PlanReader(root);
		try {
			for (const { path, item } of planned) {
				files.push({
					path,
					size: item.size,
					executable: (item.mode & 0o111) !== 0,
					oid: await oidOf(reader, item, path),
				});
			}
		} finally {
			await reader.close();
		}
		files.sort(byPath);
		return { ok: true, files, bytes: total, notVersioned: notVersioned.sort() };
	} catch (error) {
		if (error instanceof SetFailure)
			return { ok: false, reason: error.message };
		throw error;
	} finally {
		await root?.handle.close().catch(() => {});
	}
}

/** The blob id of a planned file, read through the no-follow chain; a file that changed size meanwhile is a failure. */
async function oidOf(
	reader: PlanReader,
	item: PlanItem,
	path: string,
): Promise<string> {
	let handle: Awaited<ReturnType<PlanReader["open"]>>;
	try {
		handle = await reader.open(item);
	} catch (error) {
		throw new SetFailure(
			(error as Error).name === "FsError"
				? `${path} changed while it was read`
				: `${path} cannot be read (${code(error)})`,
		);
	}
	try {
		const hash = createHash("sha1");
		hash.update(`blob ${item.size}\0`);
		const buffer = Buffer.allocUnsafe(HASH_CHUNK);
		let position = 0;
		while (position < item.size) {
			const { bytesRead } = await handle.read(
				buffer,
				0,
				Math.min(HASH_CHUNK, item.size - position),
				position,
			);
			if (bytesRead === 0) {
				throw new SetFailure(`${path} changed while it was read`);
			}
			hash.update(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
		return hash.digest("hex");
	} catch (error) {
		if (error instanceof SetFailure) throw error;
		throw new SetFailure(`${path} cannot be read (${code(error)})`);
	} finally {
		await handle.close().catch(() => {});
	}
}

/** The host paths the services of a resolved compose model bind-mount (long syntax, as `compose config` writes it). */
export function bindSourcesOf(model: {
	services?: Record<string, Record<string, unknown>>;
}): string[] {
	const out: string[] = [];
	for (const service of Object.values(model.services ?? {})) {
		const volumes = service.volumes;
		if (!Array.isArray(volumes)) continue;
		for (const volume of volumes) {
			if (typeof volume !== "object" || volume === null) continue;
			const { type, source } = volume as Record<string, unknown>;
			if (type === "bind" && typeof source === "string") out.push(source);
		}
	}
	return out;
}

/**
 * The host paths a compose text bind-mounts, read without Compose (short and long syntax; a relative source is resolved
 * against `projectDir`: the folder relative paths start from, the compose file's for a git stack). A source with a variable in it, a named volume and text that is not compose are left out. A best
 * effort for revisions that were never resolved (a rollback must not touch what any revision that may be running binds).
 */
export function composeTextBindSources(
	text: string,
	projectDir: string,
): string[] {
	let doc: unknown;
	try {
		// no duplicate-key check: it is quadratic, and Compose refuses a duplicate itself
		doc = parseYaml(text, { uniqueKeys: false, prettyErrors: false });
	} catch {
		return [];
	}
	const services = (doc as { services?: unknown } | null)?.services;
	if (typeof services !== "object" || services === null) return [];
	const out: string[] = [];
	const add = (source: unknown) => {
		if (typeof source !== "string" || source.includes("$")) return;
		if (source.startsWith("/")) out.push(source);
		else if (/^\.\.?(\/|$)/.test(source)) {
			out.push(posix.resolve(projectDir, source));
		}
	};
	for (const service of Object.values(services)) {
		const volumes = (service as { volumes?: unknown } | null)?.volumes;
		if (!Array.isArray(volumes)) continue;
		for (const volume of volumes) {
			if (typeof volume === "string") add(volume.split(":")[0]);
			else if (typeof volume === "object" && volume !== null) {
				const { type, source } = volume as Record<string, unknown>;
				if (type === "bind") add(source);
			}
		}
	}
	return out;
}

/**
 * The bind-mount sources that lie inside `projectDir`, as paths relative to it (`.` when a source is the folder itself), sorted
 * and without duplicates. A source outside it, or a relative one, is not live data of this folder and is dropped.
 */
export function bindExclusions(
	projectDir: string,
	sources: string[],
): string[] {
	const root = posix.normalize(projectDir).replace(/\/+$/, "") || "/";
	const out = new Set<string>();
	for (const source of sources) {
		if (!source.startsWith("/")) continue;
		const clean = posix.normalize(source).replace(/\/+$/, "") || "/";
		if (clean === root) out.add(".");
		else if (clean.startsWith(root === "/" ? "/" : `${root}/`)) {
			out.add(clean.slice(root === "/" ? 1 : root.length + 1));
		}
	}
	return [...out].sort();
}
