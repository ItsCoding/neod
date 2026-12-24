import type { FileEntry } from "@neo/shared";
import { neoCode } from "@/lib/errors";
import type { FolderPlan } from "./folder-plan";
import { isFolder, joinPath } from "./paths";

/**
 * Uploading a folder, driven by the browser through the calls that single files use: `files.create` for each folder, top
 * down, and one `PUT /api/files/upload` per file. The server needs nothing new for this, and every name and path passes the
 * same checks as a file uploaded alone (the zod schemas, the helper's `checkPath` and `checkName`, the roots helper's link
 * confinement) one entry at a time. Limits of the whole folder (entries, depth, total bytes) are checked before the first
 * byte is sent (folder-plan.ts); the server's own limits stay per call.
 */
export interface FolderApi {
	list: (path: string) => Promise<{ entries: FileEntry[] }>;
	create: (path: string, kind: "file" | "dir") => Promise<unknown>;
	stat: (path: string) => Promise<FileEntry>;
	remove: (path: string, recursive: boolean) => Promise<unknown>;
	/** Whether a failure is a saved server refusing: then nothing more of the work is tried. */
	refused?: (error: unknown) => boolean;
}

export interface SendInput {
	dir: string;
	name: string;
	overwrite: boolean;
	file: File;
	signal: AbortSignal;
	onProgress: (loaded: number) => void;
}

/** What is already at the destination, found before anything is made. */
export interface Inspection {
	/** Folders of the plan that exist already (their full paths). */
	dirs: Set<string>;
	/** Files of the plan whose name is taken (their full paths). */
	files: Set<string>;
	/** Set when the plan cannot be made: a file where a folder must go, or the other way round. */
	clash?: string;
}

const segmentsPath = (dest: string, segments: readonly string[]) =>
	segments.reduce((path, part) => joinPath(path, part), dest);

/**
 * Looks at the destination: which folders of the plan are there, and which files would be replaced. One listing per existing
 * folder that has plan items below it; a folder that is not there has nothing in it to ask about.
 */
export async function inspect(
	dest: string,
	plan: FolderPlan,
	api: Pick<FolderApi, "list">,
): Promise<Inspection> {
	const found: Inspection = { dirs: new Set(), files: new Set() };
	const listings = new Map<string, Map<string, FileEntry> | null>();
	// The entries of a folder that is there, or null for one that is not. The parent of an item is always looked at first
	// (the plan lists parents before what is in them), and a folder found to be missing is marked so that nothing below it
	// is asked about.
	const childrenOf = async (path: string) => {
		if (listings.has(path)) return listings.get(path) ?? null;
		let result: Map<string, FileEntry> | null = null;
		try {
			const { entries } = await api.list(path);
			result = new Map(entries.map((e) => [e.name, e]));
		} catch (error) {
			if (neoCode(error) !== "NOT_FOUND") throw error;
		}
		listings.set(path, result);
		return result;
	};
	for (const item of plan.items) {
		const parent = segmentsPath(dest, item.segments.slice(0, -1));
		const name = item.segments[item.segments.length - 1] as string;
		const children = await childrenOf(parent);
		const entry = children?.get(name);
		const path = joinPath(parent, name);
		if (!entry) {
			if (item.dir) listings.set(path, null);
			continue;
		}
		if (item.dir) {
			if (!isFolder(entry)) {
				found.clash = `“${name}” exists in ${parent} and is not a folder`;
				return found;
			}
			found.dirs.add(path);
		} else {
			if (isFolder(entry)) {
				found.clash = `A folder named “${name}” exists in ${parent} where the file should go`;
				return found;
			}
			found.files.add(path);
		}
	}
	return found;
}

/** What an upload made so far, so that it can be taken away. */
export interface Made {
	/** Files that did not exist before (never a replaced one: its old content cannot be given back). */
	files: string[];
	dirs: string[];
	/** Files that replaced something. */
	replaced: number;
	skipped: number;
}

export class FolderUploadError extends Error {
	constructor(
		message: string,
		readonly made: Made,
		readonly aborted = false,
	) {
		super(message);
		this.name = "FolderUploadError";
	}
}

export interface Progress {
	/** Files that are in place or skipped. */
	files: number;
	/** Bytes sent, including the part of the files on their way. */
	bytes: number;
}

/**
 * Makes the folders and sends the files. `replace` decides what happens to a file whose name is taken: it is replaced, or
 * left alone (skipped). The first failure stops what has not started and breaks off what is on its way (the server removes
 * its half-written files), and ends with a `FolderUploadError` that says what was made.
 */
export async function uploadFolder(input: {
	dest: string;
	plan: FolderPlan;
	inspection: Inspection;
	replace: boolean;
	api: Pick<FolderApi, "create" | "stat" | "refused">;
	send: (input: SendInput) => Promise<void>;
	signal: AbortSignal;
	onProgress: (progress: Progress) => void;
	parallel?: number;
}): Promise<Made> {
	const { dest, plan, inspection, replace, api, send, signal } = input;
	const made: Made = { files: [], dirs: [], replaced: 0, skipped: 0 };
	const own = new AbortController();
	signal.addEventListener("abort", () => own.abort(), { once: true });
	let doneBytes = 0;
	let doneFiles = 0;
	const inFlight = new Map<number, number>();
	const report = () =>
		input.onProgress({
			files: doneFiles,
			bytes: doneBytes + [...inFlight.values()].reduce((sum, n) => sum + n, 0),
		});
	const fail = (error: unknown): never => {
		if (signal.aborted) throw new FolderUploadError("Cancelled", made, true);
		throw new FolderUploadError(
			error instanceof Error ? error.message : "The upload failed",
			made,
		);
	};

	try {
		for (const item of plan.items) {
			if (!item.dir) continue;
			if (own.signal.aborted) throw new Error("Cancelled");
			const path = segmentsPath(dest, item.segments);
			if (inspection.dirs.has(path)) continue;
			try {
				await api.create(path, "dir");
				made.dirs.push(path);
			} catch (error) {
				// A server that refused is not asked a second time about the same folder.
				if (api.refused?.(error)) throw error;
				// Made by someone else meanwhile: fine when it is a folder.
				const there = await api.stat(path).catch(() => null);
				if (!there || !isFolder(there)) throw error;
			}
		}
	} catch (error) {
		return fail(error);
	}

	const files = plan.items.filter((i) => !i.dir && i.file);
	let next = 0;
	let failure: unknown;
	const worker = async () => {
		for (;;) {
			if (own.signal.aborted) return;
			const at = next++;
			const item = files[at];
			if (!item?.file) return;
			const path = segmentsPath(dest, item.segments);
			const taken = inspection.files.has(path);
			if (taken && !replace) {
				made.skipped += 1;
				doneFiles += 1;
				doneBytes += item.file.size;
				report();
				continue;
			}
			try {
				await send({
					dir: segmentsPath(dest, item.segments.slice(0, -1)),
					name: item.segments[item.segments.length - 1] as string,
					overwrite: taken,
					file: item.file,
					signal: own.signal,
					onProgress: (loaded) => {
						inFlight.set(at, loaded);
						report();
					},
				});
			} catch (error) {
				failure ??= error;
				own.abort();
				return;
			} finally {
				inFlight.delete(at);
			}
			if (taken) made.replaced += 1;
			else made.files.push(path);
			doneFiles += 1;
			doneBytes += item.file.size;
			report();
		}
	};
	await Promise.all(
		Array.from({ length: Math.max(1, input.parallel ?? 2) }, worker),
	);
	if (failure !== undefined || signal.aborted) return fail(failure);
	return made;
}

export interface RollbackResult {
	removed: number;
	/** What could not be removed (a folder that something else put a file in, a permission). */
	left: string[];
}

/** Removes what an upload made: its new files, then its new folders, deepest first. Never recursive, never a folder that was there before. */
export async function rollback(
	made: Made,
	api: Pick<FolderApi, "remove" | "refused">,
): Promise<RollbackResult> {
	const result: RollbackResult = { removed: 0, left: [] };
	const paths = [...made.files.reverse(), ...made.dirs.reverse()];
	for (const [at, path] of paths.entries()) {
		try {
			await api.remove(path, false);
			result.removed += 1;
		} catch (error) {
			if (api.refused?.(error)) {
				result.left.push(...paths.slice(at));
				break;
			}
			// Gone already is as good as removed.
			if (neoCode(error) === "NOT_FOUND") result.removed += 1;
			else result.left.push(path);
		}
	}
	return result;
}
