import {
	type BrowseEntry,
	type BrowseEntryType,
	type ChangeEntry,
	type ChangeSet,
	MAX_BROWSE_ENTRIES,
	MAX_CHANGE_ENTRIES,
} from "@neo/shared";

// What restic prints for the Browse tab and the Changes step, as the shapes of the panel. Everything that comes out of the repository
// is data: it is parsed strictly, line by line, and a line that is not what it should be is dropped.

/**
 * A snapshot path as a restic pattern (`--include`): restic reads `*`, `?` and `[` in a pattern as wildcards and `\` as an escape, so
 * a file called `a[1]*.txt` would match others (and a folder with `*` would take its neighbours with it). Every special character is
 * escaped, so the pattern matches exactly this path (and, for a folder, what is below it).
 */
export const resticPattern = (path: string): string =>
	path.replace(/[\\*?[]/g, (c) => `\\${c}`);

const TYPES: Record<string, BrowseEntryType> = {
	dir: "dir",
	file: "file",
	symlink: "symlink",
};

const dirname = (path: string): string => {
	const at = path.lastIndexOf("/");
	return at <= 0 ? "/" : path.slice(0, at);
};

export interface LsNode {
	name: string;
	path: string;
	type: BrowseEntryType;
	size: number;
	mtime: number | null;
	/** Where a link points (restic's `linktarget`); only for a link. */
	target?: string;
}

/** The node of one line of `restic ls --json`, or null for any other line (the snapshot's own line, noise, a broken line). */
export function parseLsLine(line: string): LsNode | null {
	const text = line.trim();
	if (!text.startsWith("{")) return null;
	let j: Record<string, unknown>;
	try {
		j = JSON.parse(text) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (j.struct_type !== "node" && j.message_type !== "node") return null;
	const path = j.path;
	const name = j.name;
	if (typeof path !== "string" || typeof name !== "string" || name === "")
		return null;
	const time = typeof j.mtime === "string" ? Date.parse(j.mtime) : Number.NaN;
	return {
		name,
		path,
		type: TYPES[String(j.type)] ?? "other",
		size:
			j.type === "file" && typeof j.size === "number" && j.size >= 0
				? Math.round(j.size)
				: 0,
		mtime: Number.isFinite(time) && time >= 0 ? time : null,
		...(j.type === "symlink" && typeof j.linktarget === "string"
			? { target: j.linktarget.slice(0, 4096) }
			: {}),
	};
}

/** The nodes of `restic ls --json`: the first line describes the snapshot and is skipped. */
export function parseLsNodes(lines: readonly string[]): LsNode[] {
	const out: LsNode[] = [];
	for (const line of lines) {
		const node = parseLsLine(line);
		if (node) out.push(node);
	}
	return out;
}

/** Folders first, then by name (numbers in names in their natural order); the same order the web shows. */
export const byFoldersThenName = (a: LsNode, b: LsNode): number =>
	(a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) ||
	a.name.localeCompare(b.name, undefined, { numeric: true }) ||
	(a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * One level of a folder: the direct children of `dir` (whatever restic printed: a recursive listing is cut to the children, and the
 * folder itself is left out), sorted, cut at `MAX_BROWSE_ENTRIES`. `more` says the input itself was cut short by the caller.
 */
export function folderListing(
	nodes: readonly LsNode[],
	dir: string,
	more = false,
): { entries: BrowseEntry[]; truncated: boolean } {
	const children = nodes
		.filter((n) => n.path !== dir && dirname(n.path) === dir)
		// the same path twice (a restic that lists a folder and then its content) is one entry
		.filter((n, i, all) => all.findIndex((m) => m.path === n.path) === i)
		.sort(byFoldersThenName);
	return {
		entries: children.slice(0, MAX_BROWSE_ENTRIES).map((n) => ({
			name: n.name,
			path: n.path,
			type: n.type,
			size: n.size,
			mtime: n.mtime,
			...(n.target !== undefined ? { target: n.target } : {}),
		})),
		truncated: more || children.length > MAX_BROWSE_ENTRIES,
	};
}

// ---- diff ----

/** A collector of changes: counts everything, keeps the first `MAX_CHANGE_ENTRIES`. */
export class ChangeCollector {
	new = 0;
	modified = 0;
	removed = 0;
	readonly entries: ChangeEntry[] = [];
	truncated = false;
	constructor(
		private readonly within: readonly string[] = [],
		private readonly knowsRemoved = true,
		/** A path that is neither counted nor listed (what a backup holds but never shows, such as the secrets of neo). */
		private readonly skip: ((path: string) => boolean) | null = null,
	) {}

	add(status: ChangeEntry["status"], path: string): void {
		if (
			this.within.length > 0 &&
			!this.within.some((w) => path === w || path.startsWith(`${w}/`))
		)
			return;
		if (this.skip?.(path)) return;
		this[status] += 1;
		if (this.entries.length < MAX_CHANGE_ENTRIES)
			this.entries.push({ status, path: path.slice(0, 4096) });
		else this.truncated = true;
	}

	result(): ChangeSet {
		return {
			new: this.new,
			modified: this.modified,
			removed: this.knowsRemoved ? this.removed : null,
			entries: this.entries,
			truncated: this.truncated,
		};
	}
}

/**
 * `restic diff --json <older> <newer>`: `+` is in the newer one only (new), `-` in the older only (removed), `M`, `T` and `U` differ
 * (content, type, metadata). Folders (their path ends with a slash) only mirror what lies in them and are not counted. `within`
 * limits the result to the picked paths.
 */
export function parseDiff(
	lines: readonly string[],
	within: readonly string[] = [],
	skip: ((path: string) => boolean) | null = null,
): ChangeSet {
	const parser = new DiffParser(within, skip);
	for (const line of lines) parser.feed(line);
	return parser.result();
}

/** The JSON object of one line of restic's output, or null (a line that is not JSON; `lost` is true for one that looks cut off). */
function jsonLine(line: string): {
	json: Record<string, unknown> | null;
	lost: boolean;
} {
	const text = line.trim();
	if (!text.startsWith("{")) return { json: null, lost: false };
	try {
		return { json: JSON.parse(text) as Record<string, unknown>, lost: false };
	} catch {
		return { json: null, lost: true };
	}
}

/** restic's own complaint on a line, if it is one (kept by the parsers: the runner cuts what it keeps at 20,000 lines). */
function errorOf(
	line: string,
	json: Record<string, unknown> | null,
): string | null {
	if (json?.message_type === "error") {
		const e = json.error as { message?: unknown } | undefined;
		return String(e?.message ?? json.message ?? "").slice(0, 300) || null;
	}
	return !json && /^(Fatal|Error|error)\b/.test(line.trim())
		? line.trim().slice(0, 300)
		: null;
}

/**
 * The reader of `restic diff --json` that takes one line at a time, so that nothing depends on how many lines a runner keeps: every
 * line is counted, the first entries are listed. The same rule as `parseDiff`.
 */
export class DiffParser {
	private readonly set: ChangeCollector;
	/** The last complaint restic printed (for a failed run, whose kept lines may have been cut before it). */
	lastError: string | null = null;
	/** Lines that looked like changes but could not be read. */
	lost = 0;
	constructor(
		within: readonly string[] = [],
		skip: ((path: string) => boolean) | null = null,
	) {
		this.set = new ChangeCollector(within, true, skip);
	}

	feed(line: string): void {
		const { json: j, lost } = jsonLine(line);
		if (lost) this.lost += 1;
		const error = errorOf(line, j);
		if (error) this.lastError = error;
		if (!j || j.message_type !== "change") return;
		const path = j.path;
		const mod = j.modifier;
		if (typeof path !== "string" || path === "" || path.endsWith("/")) return;
		if (mod === "+") this.set.add("new", path);
		else if (mod === "-") this.set.add("removed", path);
		else if (mod === "M" || mod === "T" || mod === "U")
			this.set.add("modified", path);
	}

	result(): ChangeSet {
		const out = this.set.result();
		if (this.lost > 0) out.truncated = true;
		return out;
	}
}

/**
 * `restic backup --dry-run --json -v --parent <newest>` over the live data: what would be saved is what changed since that backup.
 * A backup does not see what is gone, so `removed` is unknown (null). A folder entry (it carries tree data, a file does not) only
 * mirrors what lies in it. The totals come from restic's own summary when it printed one.
 */
export function parseDryRun(
	lines: readonly string[],
	within: readonly string[] = [],
): ChangeSet {
	const parser = new DryRunParser(within);
	for (const line of lines) parser.feed(line);
	return parser.result();
}

/**
 * The reader of the dry run that takes one line at a time. `-v` prints a line for every file, the unchanged ones too, so a volume
 * of 200,000 files prints far more lines than a runner keeps: the lines are counted as they come and the summary (the last line) is
 * read here, not from what was kept. A run that ended without a summary, or with a line that could not be read, is not exact.
 */
export class DryRunParser {
	private readonly set: ChangeCollector;
	private summary: { files_new?: unknown; files_changed?: unknown } | null =
		null;
	/** Lines of files that could not be read (cut off): the list may miss them. */
	lost = 0;
	lastError: string | null = null;
	constructor(private readonly within: readonly string[] = []) {
		this.set = new ChangeCollector(within, false);
	}

	get sawSummary(): boolean {
		return this.summary !== null;
	}

	feed(line: string): void {
		const { json: j, lost } = jsonLine(line);
		if (lost) this.lost += 1;
		const error = errorOf(line, j);
		if (error) this.lastError = error;
		if (!j) return;
		if (j.message_type === "summary") {
			this.summary = j;
			return;
		}
		if (j.message_type !== "verbose_status") return;
		const item = j.item;
		const action = j.action;
		if (typeof item !== "string" || item === "") return;
		const treeBytes = Number(j.metadata_size ?? 0);
		const treeBlobs = Number(j.tree_blobs ?? 0);
		if (treeBytes > 0 || treeBlobs > 0) return; // a folder
		if (action === "new") this.set.add("new", item);
		else if (action === "modified") this.set.add("modified", item);
	}

	result(): ChangeSet {
		const out = this.set.result();
		const summary = this.summary;
		// the summary counts every file, also when the list was cut short or limited to picked paths
		if (summary && this.within.length === 0) {
			if (typeof summary.files_new === "number")
				out.new = Math.max(out.new, summary.files_new);
			if (typeof summary.files_changed === "number")
				out.modified = Math.max(out.modified, summary.files_changed);
			if (out.new + out.modified > out.entries.length) out.truncated = true;
		}
		// no summary: what was counted is "at least"; a line that was lost: the list may miss files
		if (!summary || this.lost > 0) out.truncated = true;
		return out;
	}
}
