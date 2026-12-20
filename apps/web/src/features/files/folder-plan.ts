import { FILES, FileName } from "@neo/shared";
import { formatBytes } from "@/lib/format";

/** One folder or file of a folder that is going up. `segments` is its path below the folder it is uploaded into, first part the folder's own name. */
export interface FolderItem {
	segments: string[];
	dir: boolean;
	file?: File;
}

/** A folder from the person's computer, as it will be made on the host. Parents come before what is in them. */
export interface FolderPlan {
	/** The folder's name: it is made in the folder the upload goes to. */
	name: string;
	items: FolderItem[];
	files: number;
	dirs: number;
	bytes: number;
}

export type PlanResult =
	{ ok: true; plan: FolderPlan } | { ok: false; name: string; error: string };

export interface PlanLimits {
	/** The largest single file (the server's upload limit). */
	maxFileBytes: number;
	maxEntries: number;
	maxDepth: number;
	maxBytes: number;
}

export const planLimits = (maxFileBytes: number): PlanLimits => ({
	maxFileBytes,
	maxEntries: FILES.FOLDER_UPLOAD_MAX_ENTRIES,
	maxDepth: FILES.FOLDER_UPLOAD_MAX_DEPTH,
	maxBytes: FILES.FOLDER_UPLOAD_MAX_BYTES,
});

/** Why `name` cannot be made on the host, or null. The server checks again for every entry. */
export function segmentProblem(name: string): string | null {
	const parsed = FileName.safeParse(name);
	if (parsed.success) return null;
	return `The name “${name.length > 40 ? `${name.slice(0, 40)}…` : name}” cannot be used on the host (${parsed.error.issues[0]?.message ?? "not allowed"})`;
}

/** Collects the items of one folder while keeping to the limits; the first limit that is broken ends it with a sentence. */
class Collector {
	readonly items: FolderItem[] = [];
	readonly #seen = new Set<string>();
	files = 0;
	dirs = 0;
	bytes = 0;

	constructor(
		private readonly name: string,
		private readonly limits: PlanLimits,
	) {}

	/** Returns a problem, or null. */
	add(segments: string[], file: File | undefined): string | null {
		if (segments.length > this.limits.maxDepth) {
			return `${this.name} is nested more than ${this.limits.maxDepth} folders deep`;
		}
		for (const part of segments) {
			const problem = segmentProblem(part);
			if (problem) return problem;
		}
		// Every folder above the item first, so a parent is always made before what is in it.
		for (let i = 1; i < segments.length + (file ? 0 : 1); i++) {
			const prefix = segments.slice(0, i);
			const key = prefix.join("/");
			if (!this.#seen.has(key)) {
				this.#seen.add(key);
				this.items.push({ segments: prefix, dir: true });
				this.dirs += 1;
			}
		}
		if (file) {
			const key = segments.join("/");
			if (this.#seen.has(key)) return null;
			this.#seen.add(key);
			if (file.size > this.limits.maxFileBytes) {
				return `${segments.join("/")} is larger than the upload limit (${formatBytes(this.limits.maxFileBytes)})`;
			}
			this.bytes += file.size;
			if (this.bytes > this.limits.maxBytes) {
				return `${this.name} holds more than ${formatBytes(this.limits.maxBytes)}`;
			}
			this.items.push({ segments, dir: false, file });
			this.files += 1;
		}
		if (this.items.length > this.limits.maxEntries) {
			return `${this.name} holds more than ${this.limits.maxEntries.toLocaleString("en-US")} items`;
		}
		return null;
	}

	result(): PlanResult {
		return {
			ok: true,
			plan: {
				name: this.name,
				items: this.items,
				files: this.files,
				dirs: this.dirs,
				bytes: this.bytes,
			},
		};
	}
}

/**
 * The folders of a folder picker (`<input webkitdirectory>`): the browser hands over every file with its path below the
 * chosen folder (`webkitRelativePath`). Empty folders do not come with it.
 */
export function planFromPicked(
	files: readonly File[],
	limits: PlanLimits,
): PlanResult[] {
	const byFolder = new Map<string, Collector>();
	const failed = new Map<string, string>();
	for (const file of files) {
		const segments = (file.webkitRelativePath ?? "").split("/");
		const top = segments[0] ?? "";
		if (segments.length < 2 || top === "") {
			failed.set(file.name, "That is not a folder");
			continue;
		}
		if (failed.has(top)) continue;
		let collector = byFolder.get(top);
		if (!collector) {
			collector = new Collector(top, limits);
			byFolder.set(top, collector);
		}
		const problem = collector.add(segments, file);
		if (problem) {
			failed.set(top, problem);
			byFolder.delete(top);
		}
	}
	return [
		...[...failed].map(([name, error]) => ({
			ok: false as const,
			name,
			error,
		})),
		...[...byFolder.values()].map((c) => c.result()),
	];
}

/** The calls of a folder dropped on the list, narrowed to what is used (the DOM types are loose about these). */
type DirEntry = FileSystemDirectoryEntry;

function readAll(entry: DirEntry): Promise<FileSystemEntry[]> {
	const reader = entry.createReader();
	const all: FileSystemEntry[] = [];
	return new Promise((resolve, reject) => {
		const next = () =>
			reader.readEntries((batch) => {
				if (batch.length === 0) return resolve(all);
				all.push(...batch);
				next();
			}, reject);
		next();
	});
}

const fileOf = (entry: FileSystemFileEntry) =>
	new Promise<File>((resolve, reject) => entry.file(resolve, reject));

/**
 * A folder dropped on the list (`webkitGetAsEntry`), with its empty folders. Reading is done in turns of a few entries
 * and stops at the first broken limit, so a huge tree is not walked to its end only to be refused.
 */
export async function planFromEntry(
	root: DirEntry,
	limits: PlanLimits,
): Promise<PlanResult> {
	const collector = new Collector(root.name, limits);
	const first = collector.add([root.name], undefined);
	if (first) return { ok: false, name: root.name, error: first };
	const walk = async (
		dir: DirEntry,
		segments: string[],
	): Promise<string | null> => {
		for (const child of await readAll(dir)) {
			const path = [...segments, child.name];
			if (child.isDirectory) {
				const problem = collector.add(path, undefined);
				if (problem) return problem;
				const inner = await walk(child as DirEntry, path);
				if (inner) return inner;
			} else if (child.isFile) {
				let file: File;
				try {
					file = await fileOf(child as FileSystemFileEntry);
				} catch {
					return `${path.join("/")} could not be read`;
				}
				const problem = collector.add(path, file);
				if (problem) return problem;
			}
		}
		return null;
	};
	try {
		const problem = await walk(root, [root.name]);
		return problem
			? { ok: false, name: root.name, error: problem }
			: collector.result();
	} catch {
		return {
			ok: false,
			name: root.name,
			error: `${root.name} could not be read`,
		};
	}
}
