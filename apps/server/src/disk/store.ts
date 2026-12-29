import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
	type BoxId,
	DISK_KEEP_SCANS,
	DiskNode,
	type DiskScanResult,
} from "@neo/shared";
import { and, desc, eq, inArray, isNotNull, max, ne, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { diskScan } from "../db/schema.js";
import { findNode, levels } from "./tree.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export type DiskScanState = "running" | "done" | "incomplete" | "failed";

/** A scan without its tree. */
export interface DiskScanRow {
	id: number;
	/** `local` (this server) or the id of a box. */
	box: BoxId;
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

/**
 * What the scans of one second box take in the database at most, over all its roots. The box says itself which file systems it has
 * and how large their trees are; those of a real one are far below this.
 */
export const DISK_BOX_KEEP_BYTES = 256 * 2 ** 20;
/** The scans of a root a second box does not name any more are kept this long after the last one. */
export const DISK_BOX_KEEP_ROOT_MS = 30 * 24 * 3_600_000;
/** What a row takes beside its tree and its texts, roughly. */
const ROW_BYTES = 500;

const MAX_ERROR = 500;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

const columns = {
	id: diskScan.id,
	box: diskScan.box,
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

/** Parsed trees kept at once (a page asks `node`, `compare` and the growth for the same one or two scans). */
const TREE_CACHE = 3;
/** The parsed trees are let go this long after the last ask: the memory is only held while the Disk app is in use. */
export const TREE_IDLE_MS = 10 * 60_000;

/**
 * The scans of the Disk app (migrations 0048 and 0168): a row per scan of a root, the pruned tree gzip-compressed beside its
 * totals. The newest 30 finished scans of a root are kept (`prune`). `/` exists on every computer: whoever asks by root says
 * whose, and there is no default, so that a caller that forgot it does not compile.
 */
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
		/** Smaller limits, for tests. */
		private readonly limits: { boxBytes?: number } = {},
	) {}

	/** A scan of `root` starts now; its id. */
	begin(
		box: BoxId,
		root: string,
		kind: "local" | "nas",
		origin: DiskScanOrigin = "manual",
	): number {
		return this.db
			.insert(diskScan)
			.values({
				box,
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

	/** Ends the rows of a computer that still run: a stopped server left them. How many. */
	failRunning(box: BoxId, error: string): number {
		return this.db
			.update(diskScan)
			.set({
				state: "failed",
				finishedAt: this.clock(),
				error: error.slice(0, MAX_ERROR),
			})
			.where(and(eq(diskScan.box, box), eq(diskScan.state, "running")))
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

	running(box: BoxId): DiskScanRow[] {
		return (
			this.db
				.select(columns)
				.from(diskScan)
				.where(and(eq(diskScan.box, box), eq(diskScan.state, "running")))
				.orderBy(diskScan.id)
				.all() as RawRow[]
		).map(rowOf);
	}

	/** When the newest scan started, in any state (of one kind of root when given); null when there was none. */
	lastStartedAt(
		box: BoxId,
		kind?: "local" | "nas",
		origin?: DiskScanOrigin,
	): number | null {
		return (
			this.db
				.select({ at: max(diskScan.startedAt) })
				.from(diskScan)
				.where(
					and(
						eq(diskScan.box, box),
						kind ? eq(diskScan.kind, kind) : undefined,
						origin ? eq(diskScan.origin, origin) : undefined,
					),
				)
				.get()?.at ?? null
		);
	}

	/** Every computer that has a row, once. */
	boxes(): BoxId[] {
		return this.db
			.selectDistinct({ box: diskScan.box })
			.from(diskScan)
			.orderBy(diskScan.box)
			.all()
			.map((r) => r.box);
	}

	/** Removes every scan of a box that was taken off the list, and its trees. This server's scans are never removed so. */
	forgetBox(box: BoxId): void {
		if (box === "local") return;
		for (const { id } of this.db
			.delete(diskScan)
			.where(eq(diskScan.box, box))
			.returning({ id: diskScan.id })
			.all())
			this.#trees.delete(id);
	}

	/** Every root of a computer that has a scan with a tree, once, in name order; with `newest` only so many, scanned last. */
	roots(box: BoxId, newest?: number): string[] {
		const all = this.db
			.select({ root: diskScan.root })
			.from(diskScan)
			.where(
				and(
					eq(diskScan.box, box),
					inArray(diskScan.state, ["done", "incomplete"]),
				),
			)
			.groupBy(diskScan.root)
			.orderBy(newest === undefined ? diskScan.root : desc(max(diskScan.id)))
			.all()
			.map((r) => r.root);
		return newest === undefined ? all : all.slice(0, newest).sort();
	}

	/** The newest scan of the root that has a tree (done or incomplete). */
	latest(box: BoxId, root: string): DiskScanRow | undefined {
		const raw = this.db
			.select(columns)
			.from(diskScan)
			.where(
				and(
					eq(diskScan.box, box),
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
	lastRun(box: BoxId, root: string): DiskScanRow | undefined {
		const raw = this.db
			.select(columns)
			.from(diskScan)
			.where(
				and(
					eq(diskScan.box, box),
					eq(diskScan.root, root),
					isNotNull(diskScan.finishedAt),
				),
			)
			.orderBy(desc(diskScan.finishedAt), desc(diskScan.id))
			.limit(1)
			.get() as RawRow | undefined;
		return raw && rowOf(raw);
	}

	/** The scans of the root that have a tree, newest first. */
	history(box: BoxId, root: string): DiskHistoryEntry[] {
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
					eq(diskScan.box, box),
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
	 * counts toward the 30, so a streak of failures cannot push good trees out). Running rows and other roots stay. Of a second box
	 * the oldest scans go too, whatever their root, while all of them take more than `DISK_BOX_KEEP_BYTES`.
	 */
	prune(box: BoxId, root: string): void {
		const finished = this.db
			.select({ id: diskScan.id, state: diskScan.state })
			.from(diskScan)
			.where(
				and(
					eq(diskScan.box, box),
					eq(diskScan.root, root),
					ne(diskScan.state, "running"),
				),
			)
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
		this.#remove(drop);
		if (box !== "local") this.#remove(this.#beyondLimit(box));
	}

	#remove(ids: number[]): void {
		if (ids.length === 0) return;
		for (const id of ids) this.#trees.delete(id);
		this.db.delete(diskScan).where(inArray(diskScan.id, ids)).run();
	}

	/** The oldest ended scans of a computer that do not fit into what one box may take. */
	#beyondLimit(box: BoxId): number[] {
		const limit = this.limits.boxBytes ?? DISK_BOX_KEEP_BYTES;
		let taken = 0;
		return this.db
			.select({
				id: diskScan.id,
				bytes: sql<number>`coalesce(length(${diskScan.tree}), 0) + coalesce(octet_length(${diskScan.skipped}), 0) + octet_length(${diskScan.root}) + ${ROW_BYTES}`,
			})
			.from(diskScan)
			.where(and(eq(diskScan.box, box), ne(diskScan.state, "running")))
			.orderBy(desc(diskScan.id))
			.all()
			.filter((row) => {
				taken += row.bytes;
				return taken > limit;
			})
			.map((row) => row.id);
	}

	/**
	 * Removes the scans of every root of a second box that is not in `named` and was last scanned before `before`. The roots that
	 * went. This server's stay: a NAS share is scanned only when somebody asks.
	 */
	dropRoots(box: BoxId, named: readonly string[], before: number): string[] {
		if (box === "local") return [];
		const there = new Set(named);
		const gone = new Set(
			this.db
				.select({ root: diskScan.root, last: max(diskScan.startedAt) })
				.from(diskScan)
				.where(eq(diskScan.box, box))
				.groupBy(diskScan.root)
				.all()
				.filter((r) => (r.last ?? 0) < before && !there.has(r.root))
				.map((r) => r.root),
		);
		for (const root of gone)
			this.#remove(
				this.db
					.select({ id: diskScan.id })
					.from(diskScan)
					.where(and(eq(diskScan.box, box), eq(diskScan.root, root)))
					.all()
					.map((r) => r.id),
			);
		return [...gone];
	}
}
