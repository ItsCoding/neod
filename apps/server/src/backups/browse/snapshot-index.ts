import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { BrowseEntryType } from "@neo/shared";
import Database from "better-sqlite3";
import { type LsNode, parseLsLine } from "./restic-json.js";

// A per-snapshot index of every path of a backup, on disk: Browse answers each folder of a snapshot from it instead of running
// `restic ls` in a new container for every click. A snapshot never changes, so its index never goes stale: the key is the repository
// and the snapshot id. An index is written to a temporary file and renamed into place only when restic has listed everything, so a
// file with the final name is always complete. The folder is private to neo (0700, files 0600).

/** A snapshot with more entries than this has no index (Browse lists its folders one by one, as before). */
export const INDEX_MAX_ENTRIES = 2_000_000;
/** All indexes together; the least recently used go first. */
export const INDEX_MAX_BYTES = 2 * 1024 ** 3;
/** The most children of one folder an index answers with (what a listing of a folder was cut at before). */
export const INDEX_CHILD_LIMIT = 20_000;
const TOUCH_MS = 60_000;
const STALE_BUILD_MS = 60 * 60_000;
const COMMIT_EVERY = 20_000;
/** Snapshot ids are hex; anything else never becomes a file name. */
const SNAPSHOT_ID = /^[0-9a-f]{8,64}$/;

/** The folder name of a repository: a short hash of where it is. */
export const repoKeyOf = (repoDir: string): string =>
	createHash("sha256").update(repoDir).digest("hex").slice(0, 16);

export interface IndexListing {
	/** The folder's own node (not for the root). */
	self: LsNode | null;
	/** Its direct children, in no particular order, at most `INDEX_CHILD_LIMIT`. */
	nodes: LsNode[];
	/** The folder has more children than were returned. */
	more: boolean;
}

export interface IndexBuilder {
	/** Takes one line of `restic ls --json --recursive`. False: the snapshot has more entries than the cap, stop and `abort()`. */
	add(line: string): boolean;
	/** The listing is complete: the index becomes visible. */
	commit(): void;
	/** Throws the unfinished index away. Safe after `commit()`. */
	abort(): void;
}

export interface IndexOptions {
	dir: string;
	clock: () => number;
	maxEntries?: number;
	maxBytes?: number;
	onError?: (what: string, error: unknown) => void;
}

interface Row {
	path: string;
	name: string;
	type: string;
	size: number;
	mtime: number | null;
	target: string | null;
}

const COLUMNS = "path, name, type, size, mtime, target";

const nodeOf = (r: Row): LsNode => ({
	name: r.name,
	path: r.path,
	type: r.type as BrowseEntryType,
	size: r.size,
	mtime: r.mtime,
	...(r.target !== null ? { target: r.target } : {}),
});

const dirnameOf = (path: string): string => {
	const at = path.lastIndexOf("/");
	return at <= 0 ? "/" : path.slice(0, at);
};

export class SnapshotIndexes {
	private readonly touched = new Map<string, number>();
	private readonly maxEntries: number;
	private readonly maxBytes: number;

	constructor(private readonly o: IndexOptions) {
		this.maxEntries = o.maxEntries ?? INDEX_MAX_ENTRIES;
		this.maxBytes = o.maxBytes ?? INDEX_MAX_BYTES;
	}

	private folder(repo: string): string {
		return join(this.o.dir, repo);
	}
	private file(repo: string, id: string): string {
		return join(this.folder(repo), `${id}.db`);
	}
	private marker(repo: string, id: string): string {
		return join(this.folder(repo), `${id}.toobig`);
	}

	/** Whether this snapshot id may have an index at all. */
	usable(id: string): boolean {
		return SNAPSHOT_ID.test(id);
	}

	has(repo: string, id: string): boolean {
		return this.usable(id) && existsSync(this.file(repo, id));
	}

	/** A snapshot that was found to have more entries than the cap (remembered across restarts). */
	tooBig(repo: string, id: string): boolean {
		return this.usable(id) && existsSync(this.marker(repo, id));
	}

	markTooBig(repo: string, id: string): void {
		if (!this.usable(id)) return;
		try {
			this.ensureFolder(repo);
			writeFileSync(this.marker(repo, id), "", { mode: 0o600 });
		} catch (error) {
			this.o.onError?.("a backup index marker could not be written", error);
		}
	}

	private ensureFolder(repo: string): void {
		mkdirSync(this.folder(repo), { recursive: true, mode: 0o700 });
		chmodSync(this.o.dir, 0o700);
		chmodSync(this.folder(repo), 0o700);
	}

	/** The folder `dir` of an indexed snapshot, or null when there is no (usable) index: the caller lists it the old way. */
	children(repo: string, id: string, dir: string): IndexListing | null {
		if (!this.has(repo, id)) return null;
		const file = this.file(repo, id);
		let db: Database.Database | undefined;
		try {
			db = new Database(file, { readonly: true, fileMustExist: true });
			const self =
				dir === "/"
					? undefined
					: (db
							.prepare(`SELECT ${COLUMNS} FROM nodes WHERE path = ?`)
							.get(dir) as Row | undefined);
			const rows = db
				.prepare(
					`SELECT ${COLUMNS} FROM nodes WHERE parent = ? AND path != ? ORDER BY path LIMIT ?`,
				)
				.all(dir, dir, INDEX_CHILD_LIMIT) as Row[];
			this.touch(file);
			return {
				self: self ? nodeOf(self) : null,
				nodes: rows.map(nodeOf),
				more: rows.length >= INDEX_CHILD_LIMIT,
			};
		} catch (error) {
			// a damaged file is thrown away; the next request builds it again
			this.o.onError?.("a backup index could not be read", error);
			rmSync(file, { force: true });
			return null;
		} finally {
			db?.close();
		}
	}

	/** Marks the index as used now (least recently used goes first), at most once a minute per index. */
	private touch(file: string): void {
		const now = this.o.clock();
		const last = this.touched.get(file);
		if (last !== undefined && now - last < TOUCH_MS) return;
		this.touched.set(file, now);
		try {
			const at = new Date();
			utimesSync(file, at, at);
		} catch {
			// the file went away: nothing to mark
		}
	}

	/** Starts the index of a snapshot; null when the id may not have one. */
	begin(repo: string, id: string): IndexBuilder | null {
		if (!this.usable(id)) return null;
		this.ensureFolder(repo);
		const tmp = join(
			this.folder(repo),
			`${id}.${randomBytes(4).toString("hex")}.building`,
		);
		closeSync(openSync(tmp, "w", 0o600));
		let db: Database.Database | undefined = new Database(tmp);
		let finished = false;
		const close = () => {
			try {
				db?.close();
			} catch {
				// already closed
			}
			db = undefined;
		};
		try {
			db.pragma("journal_mode = MEMORY");
			db.pragma("synchronous = OFF");
			db.exec(
				`CREATE TABLE nodes (path TEXT PRIMARY KEY, parent TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER, target TEXT) WITHOUT ROWID`,
			);
			db.exec("BEGIN");
		} catch (error) {
			close();
			rmSync(tmp, { force: true });
			throw error;
		}
		const insert = db.prepare(
			"INSERT OR IGNORE INTO nodes (path, parent, name, type, size, mtime, target) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		let count = 0;
		let pending = 0;
		return {
			add: (line) => {
				const node = parseLsLine(line);
				if (!node?.path.startsWith("/") || node.path === "/") return true;
				if (count >= this.maxEntries) return false;
				insert.run(
					node.path,
					dirnameOf(node.path),
					node.name,
					node.type,
					node.size,
					node.mtime,
					node.target ?? null,
				);
				count += 1;
				pending += 1;
				if (pending >= COMMIT_EVERY) {
					db?.exec("COMMIT");
					db?.exec("BEGIN");
					pending = 0;
				}
				return true;
			},
			commit: () => {
				if (finished) return;
				finished = true;
				try {
					db?.exec("COMMIT");
					db?.exec("CREATE INDEX nodes_parent ON nodes (parent, path)");
				} catch (error) {
					close();
					rmSync(tmp, { force: true });
					throw error;
				}
				close();
				const final = this.file(repo, id);
				try {
					chmodSync(tmp, 0o600);
					if (statSync(tmp).size > this.maxBytes) {
						// one snapshot that alone is over the cap is not kept
						rmSync(tmp, { force: true });
						this.markTooBig(repo, id);
						return;
					}
					renameSync(tmp, final);
				} catch (error) {
					rmSync(tmp, { force: true });
					throw error;
				}
				this.prune(null);
			},
			abort: () => {
				if (finished) return;
				finished = true;
				close();
				rmSync(tmp, { force: true });
			},
		};
	}

	/**
	 * Removes the indexes of snapshots that are gone (`present`: the ids that exist in repository `repo`; null: leave that alone),
	 * leftovers of an interrupted build, and then the least recently used until all together fit `maxBytes`. Returns the number of
	 * files removed.
	 */
	prune(present: { repo: string; ids: Set<string> } | null): number {
		let removed = 0;
		let names: string[];
		try {
			names = readdirSync(this.o.dir);
		} catch {
			return 0;
		}
		const kept: { file: string; size: number; at: number }[] = [];
		// the age of a file is the file system's own time, not the clock of neo (which a test sets)
		const now = Date.now();
		for (const repo of names) {
			const folder = join(this.o.dir, repo);
			let files: string[];
			try {
				files = readdirSync(folder);
			} catch {
				continue;
			}
			for (const name of files) {
				const file = join(folder, name);
				let st: Stats;
				try {
					st = statSync(file);
				} catch {
					continue;
				}
				if (name.endsWith(".building")) {
					if (now - st.mtimeMs > STALE_BUILD_MS) {
						rmSync(file, { force: true });
						removed += 1;
					}
					continue;
				}
				const id = name.replace(/\.(db|toobig)$/, "");
				if (present && present.repo === repo && !present.ids.has(id)) {
					rmSync(file, { force: true });
					this.touched.delete(file);
					removed += 1;
					continue;
				}
				if (name.endsWith(".db"))
					kept.push({ file, size: st.size, at: st.mtimeMs });
			}
		}
		let total = kept.reduce((sum, k) => sum + k.size, 0);
		for (const k of kept.sort((a, b) => a.at - b.at)) {
			if (total <= this.maxBytes) break;
			rmSync(k.file, { force: true });
			this.touched.delete(k.file);
			total -= k.size;
			removed += 1;
		}
		return removed;
	}
}

/** The lines of a byte stream (a line longer than `max` characters is dropped). */
export async function* linesOf(
	source: AsyncIterable<Buffer>,
	max = 1 << 20,
): AsyncGenerator<string> {
	const decoder = new StringDecoder("utf8");
	let rest = "";
	let dropping = false;
	for await (const chunk of source) {
		let text = rest + decoder.write(chunk);
		rest = "";
		let from = 0;
		for (;;) {
			const at = text.indexOf("\n", from);
			if (at < 0) break;
			if (dropping) dropping = false;
			else yield text.slice(from, at);
			from = at + 1;
		}
		text = text.slice(from);
		if (dropping) continue;
		if (text.length > max) dropping = true;
		else rest = text;
	}
	const last = rest + decoder.end();
	if (last && !dropping) yield last;
}
