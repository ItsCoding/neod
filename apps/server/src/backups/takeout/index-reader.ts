import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	TAKEOUT_CSV_ROWS,
	TAKEOUT_DUPLICATE_PAGE,
	TAKEOUT_PLAN_PAGE,
	TAKEOUT_REPORT_PAGE,
	TakeoutApplySummary,
	TakeoutDuplicateGroup,
	type TakeoutDuplicatePage,
	type TakeoutDuplicateScope,
	TakeoutDuplicates,
	TakeoutIcloudStatus,
	TakeoutPart,
	type TakeoutPlanPage,
	TakeoutPlanRow,
	type TakeoutPlanRowKind,
	TakeoutPlanSummary,
	type TakeoutReportCategory,
	type TakeoutReportCursor,
	type TakeoutReportFilter,
	type TakeoutReportPage,
	TakeoutReportRow,
	TakeoutReportTiles,
	TakeoutStackRun,
} from "@neo/shared";
import Database from "better-sqlite3";
import { z } from "zod";
import { TAKEOUT_CONTEXT } from "./image.js";

// The index (`/var/lib/neo/takeout/index.sqlite`) is written by the worker, which parses untrusted archives: the file is
// data from outside. The server opens it read-only, with `query_only`, no trusted schema (no function or trigger of the file
// runs) and cell checks, and only after `sqlite_master` holds exactly the tables and indexes of the version the shipped
// `schema.json` names: a file with an extra trigger or view, a missing table or a newer version is refused, not read.

export class IndexRefused extends Error {
	constructor(
		readonly reason: "newer" | "schema" | "missing",
		message: string,
	) {
		super(message);
	}
}

const Schema = z.object({
	version: z.number().int().positive(),
	objects: z.array(z.tuple([z.string(), z.string()])).max(1000),
	/** What each earlier version holds (by its number): an index of the release before is read as far as it goes. */
	older: z
		.record(z.string(), z.array(z.tuple([z.string(), z.string()])).max(1000))
		.default({}),
});
export type IndexSchema = z.infer<typeof Schema>;

/** The shipped `schema.json` of the worker image's folder (read once per call; tiny). */
export function shippedSchema(context = TAKEOUT_CONTEXT): IndexSchema {
	return Schema.parse(
		JSON.parse(readFileSync(join(context, "schema.json"), "utf8")),
	);
}

export interface IndexReader {
	/** The parts the worker recorded; rows that do not read as a part are left out. */
	parts(): TakeoutPart[];
	/** The newest preview; null when there is none (or the index is of a release before the repair). */
	latestPlan(): TakeoutPlanSummary | null;
	/** One page of a preview's rows, in the order of `seq`; `after` is the last `seq` of the page before. */
	planRows(
		planId: string,
		kind: TakeoutPlanRowKind | undefined,
		after: number | null,
		limit: number,
	): TakeoutPlanPage;
	/** The repairs that were applied, newest first. */
	applies(): TakeoutApplySummary[];
	/** The counts of the duplicate groups of the last audit, what Immich said when it was last asked, and the stacking runs (newest first). */
	duplicates(): Omit<TakeoutDuplicates, "connected" | "immichProject">;
	/** One page of a scope's groups in the order of their id; `after` is the id of the last group of the page before. */
	duplicateGroups(
		scope: TakeoutDuplicateScope,
		after: number | null,
		limit: number,
	): TakeoutDuplicatePage;
	/** Every member of every group of a scope, a flat row each, read a few hundred groups at a time (at most `max` rows): for the CSV. */
	duplicateAll(
		scope: TakeoutDuplicateScope,
		max?: number,
	): Generator<DuplicateCsvRow>;
	/** `PRAGMA quick_check`: true when the file is whole. Slow on a large index; a job calls it after a run that wrote. */
	quickCheck(): boolean;
	/** The tiles of the last finished audit; null while there is none (or one is being made). */
	reportTiles(): TakeoutReportTiles | null;
	/** One page of a list, in the order of (sort, id); `after` is the last row of the page before. */
	reportRows(
		category: TakeoutReportCategory,
		filter: TakeoutReportFilter,
		after: TakeoutReportCursor | null,
		limit: number,
	): TakeoutReportPage;
	/**
	 * Holds one read transaction until `close()`: everything read after this is of one report, whatever an audit does to the file
	 * in between (the worker's WAL gives the transaction its first read's snapshot).
	 */
	snapshot(): void;
	/** Every row of a list (at most `max`), read a few hundred at a time: for the CSV. */
	reportAll(
		category: TakeoutReportCategory,
		filter: TakeoutReportFilter,
		max?: number,
	): Generator<TakeoutReportRow>;
	close(): void;
}

/** One member of a group, with what the group says of itself: a line of the duplicates CSV. */
export interface DuplicateCsvRow {
	scope: TakeoutDuplicateScope;
	group: number;
	size: number | null;
	members: number;
	position: number;
	side: string;
	name: string;
	folder: string | null;
}

/** A row of `report_row` as the SQL gives it. */
interface RawRow {
	id: unknown;
	sort: unknown;
	name: unknown;
	folder: unknown;
	icloud_date: unknown;
	best_date: unknown;
	source: unknown;
	confidence: unknown;
	rule: unknown;
	kind: unknown;
	year: unknown;
	extra: unknown;
}

const seconds = (value: unknown): number | null =>
	typeof value === "number" && Number.isSafeInteger(value)
		? value * 1000
		: null;

const REASONS = ["damaged", "skipped", "uncertain", "orphans"] as const;
/** Why the worker called the archive incomplete: a comma list, only the reasons the screen knows. */
const reasonsOf = (value: string | undefined) =>
	REASONS.filter((reason) => (value ?? "").split(",").includes(reason));

/** The tiles' numbers: what the worker wrote as text, read as a count (anything else is 0). */
const count = (meta: Map<string, string>, key: string): number => {
	const n = Number(meta.get(key));
	return Number.isSafeInteger(n) && n >= 0 ? n : 0;
};

const QUERY_ROWS = 500;

/** JSON text of the index as a value; anything that is not JSON is null. */
function json(text: unknown): unknown {
	if (typeof text !== "string" || text.length > 100_000) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** The counts of an object (numbers only, at most 40 of them); a value inside it that is an object is left out. */
function tallyOf(value: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return out;
	for (const [key, item] of Object.entries(value).slice(0, 40))
		if (
			key.length <= 40 &&
			typeof item === "number" &&
			Number.isSafeInteger(item) &&
			item >= 0
		)
			out[key] = item;
	return out;
}

function tallyFrom(
	rows: Record<string, unknown>[],
	key: string,
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const row of rows) {
		const name = row[key];
		const n = row.n;
		if (
			typeof name === "string" &&
			name.length <= 40 &&
			typeof n === "number" &&
			Number.isSafeInteger(n)
		)
			out[name] = n;
	}
	return out;
}

function tilesOf(meta: Map<string, string>): TakeoutReportTiles | null {
	if (meta.get("complete") !== "1") return null;
	const icloud = TakeoutIcloudStatus.catch("none").parse(
		meta.get("icloud.status"),
	);
	const t = (key: string) => count(meta, `takeout.${key}`);
	const lists: Record<string, number> = {};
	for (const [key] of meta)
		if (key.startsWith("list.")) lists[key.slice(5)] = count(meta, key);
	const yearsOf = (prefix: string) =>
		[...meta.keys()]
			.filter((key) => key.startsWith(prefix))
			.map((key) => ({
				year: Number(key.slice(prefix.length)),
				count: count(meta, key),
			}))
			.filter((y) => Number.isInteger(y.year))
			.sort((a, b) => a.year - b.year);
	const years = yearsOf("year.");
	const parsed = TakeoutReportTiles.safeParse({
		at: count(meta, "at"),
		icloud,
		copying: meta.get("copying") === "1",
		zoneFallback: meta.get("zone_fallback") === "1",
		zone: (meta.get("zone") ?? "").slice(0, 80),
		takeout: {
			files: t("files"),
			occurrences: t("occurrences"),
			photos: t("photos"),
			videos: t("videos"),
			withDate: t("withDate"),
			withoutDate: t("withoutDate"),
			sidecarMatched: t("sidecarMatched"),
			sidecarUnmatched: t("sidecarUnmatched"),
			ambiguous: t("ambiguous"),
			albums: t("albums"),
			livePairs: t("livePairs"),
			motion: t("motion"),
			edited: t("edited"),
			favorited: t("favorited"),
			archived: t("archived"),
			trashed: t("trashed"),
			place: t("place"),
			description: t("description"),
			noJson: t("noJson"),
			undated: t("undated"),
			conflicts: t("conflicts"),
			unread: t("unread"),
		},
		icloudRead: meta.has("icloud.assets")
			? {
					assets: count(meta, "icloud.assets"),
					assetsDamaged: count(meta, "icloud.assets_damaged"),
					filesDamaged: count(meta, "icloud.files_damaged"),
					noFile: count(meta, "icloud.no_file"),
					xmpUnreadable: count(meta, "icloud.xmp_unreadable"),
					skippedChars: count(meta, "icloud.skipped_chars"),
					libraryChars: count(meta, "icloud.library_chars"),
					uncertain: count(meta, "icloud.uncertain"),
					orphans: count(meta, "icloud.orphans"),
					reasons: reasonsOf(meta.get("icloud.reasons")),
				}
			: null,
		icloudCounts:
			icloud === "ok" || icloud === "incomplete"
				? {
						assets: count(meta, "icloud.assets"),
						noFile: count(meta, "icloud.no_file"),
						noDate: count(meta, "icloud.no_date"),
						clusters: count(meta, "icloud.clusters"),
						inClusters: count(meta, "icloud.in_clusters"),
						clusterThreshold: count(meta, "icloud.cluster_threshold"),
						both: count(meta, "match.both"),
						byRule: [1, 2, 3, 4, 5].map((n) => count(meta, `match.rule${n}`)),
						ambiguous: count(meta, "match.ambiguous"),
						onlyGoogle: count(meta, "only.google"),
						variants: count(meta, "match.variants"),
						onlyVariants: count(meta, "only.variants"),
						onlyIcloud: count(meta, "only.icloud"),
						differs: {
							high: count(meta, "differs.high"),
							medium: count(meta, "differs.medium"),
							low: count(meta, "differs.low"),
						},
					}
				: null,
		lists,
		years,
		icloudYears: yearsOf("iyear."),
	});
	return parsed.success ? parsed.data : null;
}

/**
 * The index file and its journal files must be regular files, looked at without following a link: the worker wrote in that
 * folder, and a link would make SQLite open another file of the host and a pipe would block the open. Called after the worker has
 * ended, so nothing changes between this and the open.
 */
function assertPlainFiles(path: string): void {
	// `-journal` too: SQLite opens a hot rollback journal before it looks at anything else, and a pipe there blocks the open
	for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
		let info: ReturnType<typeof lstatSync>;
		try {
			info = lstatSync(file);
		} catch (error) {
			// a file that is not there is fine (the index itself means "none yet"); one that cannot be looked at is a real error
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (file === path)
				throw new IndexRefused("missing", "There is no index yet");
			continue;
		}
		if (!info.isFile())
			throw new IndexRefused("schema", "The index is not one of neod's");
	}
}

export function openIndex(
	path: string,
	schema: IndexSchema = shippedSchema(),
): IndexReader {
	assertPlainFiles(path);
	/** False for an index of an earlier version: it has no report tables (version 2) or no plan tables (version 3). */
	let reports = true;
	let plans = true;
	let dupes = true;
	let db: Database.Database;
	try {
		db = new Database(path, { readonly: true, fileMustExist: true });
	} catch {
		throw new IndexRefused("missing", "There is no index yet");
	}
	try {
		db.pragma("query_only = ON");
		db.pragma("trusted_schema = OFF");
		db.pragma("cell_size_check = ON");
		const version = db.pragma("user_version", { simple: true });
		if (typeof version !== "number")
			throw new IndexRefused("schema", "The index is not one of neod's");
		if (version > schema.version)
			throw new IndexRefused("newer", "The index was made by a newer neod");
		// an index of an earlier version has the objects of that version (the worker migrates it at its next run): it is read as
		// far as it goes, so the page keeps its parts after an update; there is no report in it yet
		const earlier = version < schema.version;
		const expected = earlier ? schema.older[String(version)] : schema.objects;
		if (!expected)
			throw new IndexRefused("schema", "The index is of an older version");
		reports = version >= 2;
		plans = version >= 3;
		dupes = version >= 5;
		const found = (
			db.prepare("SELECT type, name FROM sqlite_master").all() as {
				type: string;
				name: string;
			}[]
		)
			.map((row) => `${row.type}\0${row.name}`)
			.sort();
		const wanted = expected.map(([type, name]) => `${type}\0${name}`);
		wanted.sort();
		if (found.length !== wanted.length || found.some((v, i) => v !== wanted[i]))
			throw new IndexRefused("schema", "The index is not one of neod's");
	} catch (error) {
		db.close();
		if (error instanceof IndexRefused) throw error;
		throw new IndexRefused("schema", "The index could not be read");
	}
	/** The WHERE of a list: every value is a bound parameter, the text of the SQL is fixed by which filters are given. */
	const where = (
		category: TakeoutReportCategory,
		filter: TakeoutReportFilter,
	) => {
		const clauses = ["category = ?"];
		const params: (string | number)[] = [category];
		if (filter.confidence) {
			clauses.push("confidence = ?");
			params.push(filter.confidence);
		}
		if (filter.year !== undefined) {
			clauses.push("year = ?");
			params.push(filter.year);
		}
		if (filter.kind) {
			clauses.push("kind = ?");
			params.push(filter.kind);
		}
		return { clauses, params };
	};
	/** The raw rows of a page, with their sort key: a row that does not read as one is left out by the caller, after the position is known. */
	const page = (
		category: TakeoutReportCategory,
		filter: TakeoutReportFilter,
		after: TakeoutReportCursor | null,
		limit: number,
	): RawRow[] => {
		const { clauses, params } = where(category, filter);
		if (after) {
			// a row-value comparison is one range scan of the index (sort, id), at any depth of the list
			clauses.push("(sort, id) > (?, ?)");
			params.push(after.sort, after.id);
		}
		return db
			.prepare(
				`SELECT id, sort, name, folder, icloud_date, best_date, source, confidence, rule, kind, year, extra FROM report_row WHERE ${clauses.join(" AND ")} ORDER BY sort, id LIMIT ?`,
			)
			.all(...params, limit) as RawRow[];
	};
	const readable = (row: RawRow): TakeoutReportRow | null => {
		// a row that does not read as one is left out, as a part is
		const parsed = TakeoutReportRow.safeParse({
			id: row.id,
			name: typeof row.name === "string" ? row.name.slice(0, 400) : row.name,
			folder: typeof row.folder === "string" ? row.folder.slice(0, 400) : null,
			icloudDate: seconds(row.icloud_date),
			bestDate: seconds(row.best_date),
			source: typeof row.source === "string" ? row.source.slice(0, 40) : null,
			confidence: row.confidence ?? null,
			rule: row.rule ?? null,
			kind: row.kind ?? null,
			year: row.year ?? null,
			extra: row.extra ?? null,
		});
		return parsed.success ? parsed.data : null;
	};
	const cursorOf = (row: RawRow): TakeoutReportCursor | null =>
		typeof row.sort === "number" &&
		Number.isSafeInteger(row.sort) &&
		typeof row.id === "number" &&
		Number.isSafeInteger(row.id) &&
		row.id >= 0
			? { sort: row.sort, id: row.id }
			: null;
	return {
		reportTiles() {
			if (!reports) return null;
			const rows = db
				.prepare("SELECT key, value FROM audit_meta LIMIT 5000")
				.all() as { key: unknown; value: unknown }[];
			const meta = new Map<string, string>();
			for (const row of rows)
				if (typeof row.key === "string" && typeof row.value === "string")
					meta.set(row.key, row.value);
			return tilesOf(meta);
		},
		reportRows(category, filter, after, limit) {
			if (!reports) return { rows: [], next: null, total: after ? null : 0 };
			const size = Math.min(Math.max(limit, 1), TAKEOUT_REPORT_PAGE);
			// the count is of the whole list: the first page carries it (it takes a second on a million rows), the later ones do not
			let total: number | null = null;
			if (after === null) {
				const { clauses, params } = where(category, filter);
				total = (
					db
						.prepare(
							`SELECT count(*) AS n FROM report_row WHERE ${clauses.join(" AND ")}`,
						)
						.get(...params) as { n: number }
				).n;
			}
			// one more than asked for tells whether there is a next page; the next page starts after the last row that was
			// looked at, readable or not (a page of damaged rows does not end the list)
			const raw = page(category, filter, after, size + 1);
			const looked = raw.slice(0, size);
			const last = looked.at(-1);
			return {
				rows: looked.map(readable).filter((r) => r !== null),
				next: raw.length > size && last ? cursorOf(last) : null,
				total,
			};
		},
		*reportAll(category, filter, max = TAKEOUT_CSV_ROWS) {
			if (!reports) return;
			let after: TakeoutReportCursor | null = null;
			let looked = 0;
			// one read transaction for the whole list (or the one `snapshot()` holds for all of them): an audit that ends in the
			// middle of a download does not mix two reports in one file
			const own = !db.inTransaction;
			if (own) db.exec("BEGIN");
			try {
				while (looked < max) {
					const raw = page(
						category,
						filter,
						after,
						Math.min(QUERY_ROWS, max - looked),
					);
					const last = raw.at(-1);
					if (!last) return;
					for (const row of raw) {
						const shown = readable(row);
						if (shown) yield shown;
					}
					looked += raw.length;
					after = cursorOf(last);
					if (after === null) return;
				}
			} finally {
				if (own && db.inTransaction) db.exec("COMMIT");
			}
		},
		snapshot() {
			if (!reports || db.inTransaction) return;
			db.exec("BEGIN");
			// the snapshot starts at the first read
			db.prepare("SELECT 1 FROM audit_meta LIMIT 1").get();
		},
		latestPlan() {
			if (!plans) return null;
			const row = db
				.prepare(
					"SELECT id, created, audit_at, options, digest, rows, counts FROM plan ORDER BY created DESC, id DESC LIMIT 1",
				)
				.get() as Record<string, unknown> | undefined;
			if (!row) return null;
			// the rows no repair that is not taken back has done: `NOT IN` builds its list once (a join per row would be quadratic)
			const anyApply = db.prepare("SELECT 1 FROM apply LIMIT 1").get();
			const leftOf = (limit: string) =>
				anyApply
					? (
							db
								.prepare(
									`SELECT count(*) AS n FROM plan_row WHERE plan_id = ?${limit} AND seq NOT IN (SELECT r.seq FROM apply_row r JOIN apply a ON a.id = r.apply_id WHERE a.plan_id = ? AND a.undone = 0 AND r.state IN ('files', 'applied', 'pending', 'skipped'))`,
								)
								.get(row.id, row.id) as { n: number }
						).n
					: (
							db
								.prepare(
									`SELECT count(*) AS n FROM plan_row WHERE plan_id = ?${limit}`,
								)
								.get(row.id) as { n: number }
						).n;
			const parsed = TakeoutPlanSummary.safeParse({
				id: row.id,
				at: seconds(row.created),
				auditAt: row.audit_at,
				options: json(row.options),
				rows: row.rows,
				digest: row.digest,
				counts: json(row.counts),
				left: leftOf(""),
				leftFirst: leftOf(" AND seq < 20"),
			});
			return parsed.success ? parsed.data : null;
		},
		planRows(planId, kind, after, limit) {
			if (!plans) return { rows: [], next: null };
			const size = Math.min(Math.max(limit, 1), TAKEOUT_PLAN_PAGE);
			const clauses = ["plan_id = ?"];
			const params: (string | number)[] = [planId];
			if (kind) {
				clauses.push("kind = ?");
				params.push(kind);
			}
			if (after !== null) {
				clauses.push("seq > ?");
				params.push(after);
			}
			const raw = db
				.prepare(
					`SELECT seq, kind, name, old_date, date, confidence, source, lat, description, favorite, archived FROM plan_row WHERE ${clauses.join(" AND ")} ORDER BY seq LIMIT ?`,
				)
				.all(...params, size + 1) as Record<string, unknown>[];
			const looked = raw.slice(0, size);
			const albums = db.prepare(
				"SELECT title FROM plan_album WHERE plan_id = ? AND seq = ? ORDER BY title LIMIT 20",
			);
			const rows: TakeoutPlanRow[] = [];
			for (const row of looked) {
				const parsed = TakeoutPlanRow.safeParse({
					seq: row.seq,
					kind: row.kind,
					name: typeof row.name === "string" ? row.name.slice(0, 400) : "",
					oldDate: seconds(row.old_date),
					date: seconds(row.date),
					confidence: row.confidence ?? null,
					source:
						typeof row.source === "string" ? row.source.slice(0, 40) : null,
					place: row.lat !== null,
					description: row.description !== null,
					favorite: row.favorite === 1,
					archived: row.archived === 1,
					albums: (albums.all(planId, row.seq) as { title: unknown }[])
						.map((a) =>
							typeof a.title === "string" ? a.title.slice(0, 200) : "",
						)
						.filter((t) => t !== ""),
				});
				if (parsed.success) rows.push(parsed.data);
			}
			const last = looked.at(-1);
			return {
				rows,
				next:
					raw.length > size && typeof last?.seq === "number" ? last.seq : null,
			};
		},
		applies() {
			if (!plans) return [];
			const raw = db
				.prepare(
					"SELECT id, plan_id, created, finished, first20, state, undone, counts FROM apply ORDER BY created DESC, id DESC LIMIT 100",
				)
				.all() as Record<string, unknown>[];
			const byState = db.prepare(
				"SELECT state, count(*) AS n FROM apply_row WHERE apply_id = ? GROUP BY state LIMIT 50",
			);
			const byReason = db.prepare(
				"SELECT reason, count(*) AS n FROM apply_row WHERE apply_id = ? AND state = 'skipped' GROUP BY reason LIMIT 50",
			);
			const out: TakeoutApplySummary[] = [];
			let newest = true;
			for (const row of raw) {
				const counts = json(row.counts);
				const tally = (value: unknown) => tallyOf(value);
				const states = tallyFrom(
					byState.all(row.id) as Record<string, unknown>[],
					"state",
				);
				const parsed = TakeoutApplySummary.safeParse({
					id: row.id,
					planId: row.plan_id,
					at: seconds(row.created),
					finishedAt: seconds(row.finished),
					first20: row.first20 === 1,
					state: row.state,
					undone: row.undone === 1,
					rows: states,
					files: tally(counts),
					immich: tally(
						typeof counts === "object" && counts !== null
							? (counts as Record<string, unknown>).immich
							: null,
					),
					skipped: tallyFrom(
						byReason.all(row.id) as Record<string, unknown>[],
						"reason",
					),
					pending: states.pending ?? 0,
					// the newest repair that is not undone is the one that can be taken back
					undoable: row.undone !== 1 && newest,
				});
				if (row.undone !== 1) newest = false;
				if (parsed.success) out.push(parsed.data);
			}
			return out;
		},
		parts() {
			const rows = db
				.prepare(
					"SELECT name, size, export_id, number, type, status, photos_entries, photos_bytes FROM part ORDER BY export_id, number, name LIMIT 10000",
				)
				.all() as Record<string, unknown>[];
			const out: TakeoutPart[] = [];
			for (const row of rows) {
				const parsed = TakeoutPart.safeParse({
					name:
						typeof row.name === "string" ? row.name.slice(0, 300) : row.name,
					size: row.size,
					exportId: row.export_id,
					number: row.number,
					type: row.type,
					status: row.status,
					photosEntries: row.photos_entries,
					photosBytes: row.photos_bytes,
				});
				if (parsed.success) out.push(parsed.data);
			}
			return out;
		},
		duplicates() {
			const none = {
				builtAt: null,
				scopes: {
					takeout: { groups: 0, extra: 0 },
					icloud: { groups: 0, extra: 0 },
					across: { groups: 0, extra: 0 },
				},
				immich: null,
				runs: [],
			};
			if (!dupes) return none;
			const meta = new Map<string, string>();
			for (const row of db
				.prepare("SELECT key, value FROM dupe_meta LIMIT 200")
				.all() as { key: unknown; value: unknown }[])
				if (typeof row.key === "string" && typeof row.value === "string")
					meta.set(row.key, row.value);
			const scopes = structuredClone(none.scopes);
			for (const row of db
				.prepare(
					"SELECT scope, count(*) AS groups, coalesce(sum(members - 1), 0) AS extra FROM dupe_group GROUP BY scope LIMIT 10",
				)
				.all() as Record<string, unknown>[])
				if (
					row.scope === "takeout" ||
					row.scope === "icloud" ||
					row.scope === "across"
				)
					scopes[row.scope] = {
						groups: Number(row.groups),
						extra: Number(row.extra),
					};
			const nullable = (key: string) =>
				meta.get(key) === "" || !meta.has(key) ? null : count(meta, key);
			const checkedAt = count(meta, "immich.checked_at");
			const runs: TakeoutStackRun[] = [];
			for (const row of db
				.prepare(
					"SELECT id, created, finished, state, undone, counts FROM stack_run ORDER BY created DESC, id DESC LIMIT 50",
				)
				.all() as Record<string, unknown>[]) {
				const parsed = TakeoutStackRun.safeParse({
					id: row.id,
					at: row.created,
					finishedAt: row.finished,
					state: row.state,
					undone: row.undone === 1,
					counts: tallyOf(json(row.counts)),
				});
				if (parsed.success) runs.push(parsed.data);
			}
			const parsed = TakeoutDuplicates.omit({
				connected: true,
				immichProject: true,
			}).safeParse({
				builtAt: count(meta, "built_at") || null,
				scopes,
				immich: checkedAt
					? {
							checkedAt,
							files: count(meta, "immich.files"),
							have: count(meta, "immich.have"),
							neo: count(meta, "immich.neo"),
							other: count(meta, "immich.other"),
							unclassified: count(meta, "immich.unclassified"),
							duplicateGroups: nullable("immich.duplicateGroups"),
							duplicateAssets: nullable("immich.duplicateAssets"),
						}
					: null,
				runs,
			});
			return parsed.success ? parsed.data : none;
		},
		duplicateGroups(scope, after, limit) {
			if (!dupes)
				return { groups: [], next: null, total: after === null ? 0 : null };
			const size = Math.min(Math.max(limit, 1), TAKEOUT_DUPLICATE_PAGE);
			const total =
				after === null
					? (
							db
								.prepare("SELECT count(*) AS n FROM dupe_group WHERE scope = ?")
								.get(scope) as { n: number }
						).n
					: null;
			const raw = db
				.prepare(
					"SELECT id, size, members FROM dupe_group WHERE scope = ? AND id > ? ORDER BY id LIMIT ?",
				)
				.all(scope, after ?? -1, size + 1) as Record<string, unknown>[];
			const looked = raw.slice(0, size);
			const members = db.prepare(
				"SELECT side, name, folder FROM dupe_member WHERE group_id = ? ORDER BY ord LIMIT 50",
			);
			const groups: TakeoutDuplicateGroup[] = [];
			for (const row of looked) {
				const parsed = TakeoutDuplicateGroup.safeParse({
					id: row.id,
					size: row.size ?? null,
					members: row.members,
					items: (members.all(row.id) as Record<string, unknown>[]).map(
						(m) => ({
							side: m.side,
							name: typeof m.name === "string" ? m.name.slice(0, 400) : m.name,
							folder:
								typeof m.folder === "string" ? m.folder.slice(0, 400) : null,
						}),
					),
				});
				if (parsed.success) groups.push(parsed.data);
			}
			const last = looked.at(-1);
			return {
				groups,
				next:
					raw.length > size && typeof last?.id === "number" ? last.id : null,
				total,
			};
		},
		*duplicateAll(scope, max = TAKEOUT_CSV_ROWS) {
			if (!dupes) return;
			let after = -1;
			let rows = 0;
			const own = !db.inTransaction;
			if (own) db.exec("BEGIN");
			try {
				const members = db.prepare(
					"SELECT ord, side, name, folder FROM dupe_member WHERE group_id = ? ORDER BY ord LIMIT 50",
				);
				while (rows < max) {
					const groups = db
						.prepare(
							"SELECT id, size, members FROM dupe_group WHERE scope = ? AND id > ? ORDER BY id LIMIT ?",
						)
						.all(scope, after, QUERY_ROWS) as Record<string, unknown>[];
					const last = groups.at(-1);
					if (!last) return;
					for (const group of groups) {
						for (const m of members.all(group.id) as Record<
							string,
							unknown
						>[]) {
							if (rows++ >= max) return;
							if (
								typeof group.id !== "number" ||
								typeof m.name !== "string" ||
								(m.side !== "google" && m.side !== "icloud")
							)
								continue;
							yield {
								scope,
								group: group.id,
								size: typeof group.size === "number" ? group.size : null,
								members: Number(group.members),
								position: Number(m.ord),
								side: m.side,
								name: m.name.slice(0, 400),
								folder:
									typeof m.folder === "string" ? m.folder.slice(0, 400) : null,
							};
						}
					}
					if (typeof last.id !== "number") return;
					after = last.id;
				}
			} finally {
				if (own && db.inTransaction) db.exec("COMMIT");
			}
		},
		quickCheck() {
			const rows = db.pragma("quick_check") as { quick_check: string }[];
			return rows.length === 1 && rows[0]?.quick_check === "ok";
		},
		close() {
			if (db.inTransaction) db.exec("COMMIT");
			db.close();
		},
	};
}
