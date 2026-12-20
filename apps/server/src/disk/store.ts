import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { DISK_KEEP_SCANS, DiskNode, type DiskScanResult } from "@neo/shared";
import { and, desc, eq, inArray, isNotNull, max, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { diskScan } from "../db/schema.js";
import { findNode, levels } from "./tree.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export type DiskScanState = "running" | "done" | "incomplete" | "failed";

/** A scan without its tree. */
export interface DiskScanRow {
	id: number;
	root: string;
	kind: "local" | "nas";
	startedAt: number;
	finishedAt: number | null;
	state: DiskScanState;
	totalDisk: number;
	totalSize: number;
	files: number;
	dirs: number;
	unreadable: number;
	error: string | null;
	/** Mount points below the root that the walk did not enter. */
	skipped: string[];
}

/** Who started a scan: the 04:00 schedule or a person (Scan now, a NAS share). */
export type DiskScanOrigin = "nightly" | "manual";

export interface DiskHistoryEntry {
	id: number;
	startedAt: number;
	finishedAt: number;
	state: "done" | "incomplete";
	totalDisk: number;
	kind: "local" | "nas";
	origin: DiskScanOrigin;
}

/** Failed rows kept per root, so a helper that is broken for weeks does not fill the table nor push out the good trees. */
export const DISK_KEEP_FAILED = 5;

const MAX_ERROR = 500;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

const columns = {
	id: diskScan.id,
	root: diskScan.root,
	kind: diskScan.kind,
	startedAt: diskScan.startedAt,
	finishedAt: diskScan.finishedAt,
	state: diskScan.state,
	totalDisk: diskScan.totalDisk,
	totalSize: diskScan.totalSize,
	files: diskScan.files,
	dirs: diskScan.dirs,
	unreadable: diskScan.unreadable,
	error: diskScan.error,
	skipped: diskScan.skipped,
};

type RawRow = Omit<DiskScanRow, "skipped"> & { skipped: string | null };

/** A damaged list reads as "none skipped", never as a crash of the page. */
function rowOf(raw: RawRow): DiskScanRow {
	let skipped: string[] = [];
	try {
		const parsed: unknown = raw.skipped ? JSON.parse(raw.skipped) : [];
		if (Array.isArray(parsed))
			skipped = parsed.filter((p): p is string => typeof p === "string");
	} catch {
		// keep []
	}
	return { ...raw, skipped };
}

/**
 * The scans of the Disk app (migration 0048): a row per scan of a root, the pruned tree gzip-compressed beside its totals. The
 * newest 30 finished scans of a root are kept (`prune`).
 */
/** Parsed trees kept at once (a page asks `node`, `compare` and the growth for the same one or two scans). */
const TREE_CACHE = 3;
/** The parsed trees are let go this long after the last ask: the memory is only held while the Disk app is in use. */
export const TREE_IDLE_MS = 10 * 60_000;

export class DiskStore {
	/**
	 * The most recently read trees, by scan id, oldest first. A tree is read once (gunzip, parse and check, which is
	 * synchronous work for a tree of 50 000 nodes) and kept: a finished scan never changes. The entry is the promise, so
	 * requests that come together share one read. Whoever gets a tree must not change it.
	 */
	readonly #trees = new Map<number, Promise<DiskNode | undefined>>();
	#idle: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly db: Db,
		private readonly clock: () => number = Date.now,
	) {}

	/** A scan of `root` starts now; its id. */
	begin(
		root: string,
		kind: "local" | "nas",
		origin: DiskScanOrigin = "manual",
	): number {
		return this.db
			.insert(diskScan)
			.values({
				root,
				kind,
				startedAt: this.clock(),
				state: "running",
				origin,
			})
			.returning({ id: diskScan.id })
			.get().id;
	}

	/** The scan ended with this result (`incomplete` when the walk was cut short); the tree is stored compressed. */
	async finish(id: number, result: DiskScanResult): Promise<void> {
		const tree = await gzipAsync(Buffer.from(JSON.stringify(result.tree)));
		this.#trees.delete(id);
		this.db
			.update(diskScan)
			.set({
				state: result.complete ? "done" : "incomplete",
				finishedAt: this.clock(),
				totalDisk: result.total.disk,
				totalSize: result.total.size,
				files: result.files,
				dirs: result.dirs,
				unreadable: result.unreadable,
				skipped: JSON.stringify(result.skipped),
				tree,
				error: null,
			})
			.where(eq(diskScan.id, id))
			.run();
	}

	/** Removes a scan row that never got a result because it was stopped before it began. */
	discard(id: number): void {
		this.#trees.delete(id);
		this.db
			.delete(diskScan)
			.where(and(eq(diskScan.id, id), eq(diskScan.state, "running")))
			.run();
	}

	fail(id: number, error: string): void {
		this.#trees.delete(id);
		this.db
			.update(diskScan)
			.set({
				state: "failed",
				finishedAt: this.clock(),
				error: error.replace(CONTROL, " ").slice(0, MAX_ERROR),
			})
			.where(eq(diskScan.id, id))
			.run();
	}

	/** Ends the rows that still run: a stopped server left them. How many. */
	failRunning(error: string): number {
		return this.db
			.update(diskScan)
			.set({
				state: "failed",
				finishedAt: this.clock(),
				error: error.slice(0, MAX_ERROR),
			})
			.where(eq(diskScan.state, "running"))
			.run().changes;
	}

	get(id: number): DiskScanRow | undefined {
		const raw = this.db
			.select(columns)
			.from(diskScan)
			.where(eq(diskScan.id, id))
			.get() as RawRow | undefined;
		return raw && rowOf(raw);
	}

	running(): DiskScanRow[] {
		return (
			this.db
				.select(columns)
				.from(diskScan)
				.where(eq(diskScan.state, "running"))
				.orderBy(diskScan.id)
				.all() as RawRow[]
		).map(rowOf);
	}

	/** When the newest scan started, in any state (of one kind of root when given); null when there was none. */
	lastStartedAt(
		kind?: "local" | "nas",
		origin?: DiskScanOrigin,
	): number | null {
		return (
			this.db
				.select({ at: max(diskScan.startedAt) })
				.from(diskScan)
				.where(
					and(
						kind ? eq(diskScan.kind, kind) : undefined,
						origin ? eq(diskScan.origin, origin) : undefined,
					),
				)
				.get()?.at ?? null
		);
	}

	/** Every root that has a scan with a tree, once, in name order. */
	roots(): string[] {
		return this.db
			.selectDistinct({ root: diskScan.root })
			.from(diskScan)
			.where(inArray(diskScan.state, ["done", "incomplete"]))
			.orderBy(diskScan.root)
			.all()
			.map((r) => r.root);
	}

	/** The newest scan of the root that has a tree (done or incomplete). */
	latest(root: string): DiskScanRow | undefined {
		const raw = this.db
			.select(columns)
			.from(diskScan)
			.where(
				and(
					eq(diskScan.root, root),
					inArray(diskScan.state, ["done", "incomplete"]),
				),
			)
			.orderBy(desc(diskScan.startedAt), desc(diskScan.id))
			.limit(1)
			.get() as RawRow | undefined;
		return raw && rowOf(raw);
	}

	/** The newest scan of the root that ended, however it ended (a failed one too): what the Overview shows. */
	lastRun(root: string): DiskScanRow | undefined {
		const raw = this.db
			.select(columns)
			.from(diskScan)
			.where(and(eq(diskScan.root, root), isNotNull(diskScan.finishedAt)))
			.orderBy(desc(diskScan.finishedAt), desc(diskScan.id))
			.limit(1)
			.get() as RawRow | undefined;
		return raw && rowOf(raw);
	}

	/** The scans of the root that have a tree, newest first. */
	history(root: string): DiskHistoryEntry[] {
		return this.db
			.select({
				id: diskScan.id,
				startedAt: diskScan.startedAt,
				finishedAt: diskScan.finishedAt,
				state: diskScan.state,
				totalDisk: diskScan.totalDisk,
				kind: diskScan.kind,
				origin: diskScan.origin,
			})
			.from(diskScan)
			.where(
				and(
					eq(diskScan.root, root),
					inArray(diskScan.state, ["done", "incomplete"]),
				),
			)
			.orderBy(desc(diskScan.startedAt), desc(diskScan.id))
			.all() as DiskHistoryEntry[];
	}

	/** The whole tree of a scan, or undefined for an unknown scan and one that has none (running, failed). */
	async tree(id: number): Promise<DiskNode | undefined> {
		clearTimeout(this.#idle);
		this.#idle = setTimeout(() => this.#trees.clear(), TREE_IDLE_MS);
		this.#idle.unref();
		const kept = this.#trees.get(id);
		if (kept) {
			// most recently used last
			this.#trees.delete(id);
			this.#trees.set(id, kept);
			return kept;
		}
		const reading = this.#read(id);
		this.#trees.set(id, reading);
		for (const old of this.#trees.keys()) {
			if (this.#trees.size <= TREE_CACHE) break;
			this.#trees.delete(old);
		}
		let tree: DiskNode | undefined;
		try {
			tree = await reading;
		} catch (error) {
			// a failed read is never kept: the next ask tries again
			if (this.#trees.get(id) === reading) this.#trees.delete(id);
			throw error;
		}
		// nothing to keep for a scan that has no tree (yet): the next ask looks again
		if (tree === undefined && this.#trees.get(id) === reading)
			this.#trees.delete(id);
		return tree;
	}

	async #read(id: number): Promise<DiskNode | undefined> {
		const row = this.db
			.select({ tree: diskScan.tree })
			.from(diskScan)
			.where(eq(diskScan.id, id))
			.get();
		if (!row?.tree) return undefined;
		try {
			const parsed = DiskNode.safeParse(
				JSON.parse((await gunzipAsync(row.tree)).toString("utf8")),
			);
			return parsed.success ? parsed.data : undefined;
		} catch {
			return undefined; // a damaged blob reads as "no tree", never as a crash of the page
		}
	}

	/** The node at an absolute path with its children one level down (so the page never loads a whole tree). */
	async subtree(
		id: number,
		path: string,
		depth = 1,
	): Promise<DiskNode | undefined> {
		const tree = await this.tree(id);
		const node = tree ? findNode(tree, path) : undefined;
		return node ? levels(node, depth) : undefined;
	}

	/**
	 * Keeps the newest 30 scans of the root that have a tree, and the newest 5 failed ones (a failed row has no tree and never
	 * counts toward the 30, so a streak of failures cannot push good trees out). Running rows and other roots stay.
	 */
	prune(root: string): void {
		const finished = this.db
			.select({ id: diskScan.id, state: diskScan.state })
			.from(diskScan)
			.where(and(eq(diskScan.root, root), ne(diskScan.state, "running")))
			.orderBy(desc(diskScan.startedAt), desc(diskScan.id))
			.all();
		const drop: number[] = [];
		let trees = 0;
		let failures = 0;
		for (const row of finished) {
			if (row.state === "failed") {
				failures += 1;
				if (failures > DISK_KEEP_FAILED) drop.push(row.id);
			} else {
				trees += 1;
				if (trees > DISK_KEEP_SCANS) drop.push(row.id);
			}
		}
		if (drop.length > 0) {
			for (const id of drop) this.#trees.delete(id);
			this.db.delete(diskScan).where(inArray(diskScan.id, drop)).run();
		}
	}
}
