import { randomInt } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	applyAll,
	type DbCommand,
	type DbContext,
	type DbEntry,
	type DbSchema,
	type DbState,
	type DbStats,
	dbState,
	entriesNeeded,
	entryBytes,
	groupEntries,
	type JsonValue,
	NeoError,
	type NoteNode,
	type NotesDbApplied,
	type NotesDbApplyInput,
	type NotesDbCreateInput,
	type NotesDbEntriesInput,
	type NotesDbInfo,
	type NotesDbPage,
	type NotesDbPlanTypeInput,
	type NotesDbTypePlan,
	notesDbTemplate,
	parseDbCommands,
	planTypeChange,
	queryEntries,
	sumColumn,
} from "@neo/shared";
import { and, eq, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { noteDatabase, noteDatabaseRequest } from "../db/schema.js";
import { createNoteContentSource } from "./readers.js";
import type { NotesStore } from "./store.js";

// Notes databases on the server. A database is a `note` page plus a row in `note_database`; its entries are rows of their own.
// What a command does is decided by the shared pure functions; this stores the result, all of a request or none of it, and
// keeps the parsed entries of the last few databases in memory so that a page of 10,000 stays quick.

/** How many databases stay in memory. */
const CACHED = 4;
/** How long a request is remembered, so that one sent again is not done again. */
const REQUEST_KEPT_MS = 24 * 3_600_000;
/** More changed entries than this are not sent back: the device reads anew. */
const SEND_MAX = 500;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

const newId = (): string =>
	Array.from(
		{ length: 12 },
		() => ID_ALPHABET[randomInt(ID_ALPHABET.length)],
	).join("");

export interface NoteDatabases {
	create(input: NotesDbCreateInput, device: string): NoteNode;
	get(id: string): Promise<NotesDbInfo>;
	entries(input: NotesDbEntriesInput): NotesDbPage;
	/** Also a deleted one. */
	entry(id: string, entryId: string): DbEntry;
	apply(input: NotesDbApplyInput, device: string): NotesDbApplied;
	planType(input: NotesDbPlanTypeInput): NotesDbTypePlan;
}

/** A database as it is in the tables. */
interface Loaded {
	rev: number;
	schema: DbSchema;
	entries: Map<string, DbEntry>;
	stats: DbStats;
}

interface EntryRow {
	id: string;
	title: string;
	data: string;
	sort: string;
	created_at: number;
	deleted_at: number | null;
	page_id: string | null;
}

const fail = (code: NeoError["code"], message: string): never => {
	throw new NeoError(code, message);
};

/** Whether a page's blocks hold anything: text, or something that is not an empty paragraph. */
function holdsText(blocks: unknown[]): boolean {
	const stack = [...blocks];
	while (stack.length > 0) {
		const node = stack.pop() as {
			type?: unknown;
			text?: unknown;
			children?: unknown;
		};
		if (typeof node?.text === "string") {
			if (node.text !== "") return true;
		} else {
			if (node?.type !== undefined && node.type !== "p") return true;
			if (Array.isArray(node?.children)) stack.push(...node.children);
		}
	}
	return false;
}

/** The commands as they may come from a device, with the times set by the server. */
function fromDevice(
	commands: DbCommand[],
	undo: boolean,
	now: number,
): DbCommand[] {
	// An undo puts back what was there, with the times it had.
	if (undo) return commands;
	return commands.map((c) => {
		if (
			c.op === "schema.restore" ||
			(c.op === "entry.purge" && c.expect !== undefined) ||
			((c.op === "entry.add" ||
				c.op === "entry.set" ||
				c.op === "column.add") &&
				c.asWas)
		)
			return fail("INVALID", "This can only be done as an undo.");
		if (c.op === "entry.add")
			return { ...c, entry: { ...c.entry, createdAt: now, deletedAt: null } };
		return c.op === "entry.delete" ? { ...c, at: now } : c;
	});
}

export function createNoteDatabases(deps: {
	db: Db;
	clock: () => number;
	store: NotesStore;
}): NoteDatabases {
	const { db, clock, store } = deps;
	const client = db.$client;
	const cache = new Map<string, Loaded>();

	const row = (id: string) =>
		db.select().from(noteDatabase).where(eq(noteDatabase.noteId, id)).get() ??
		fail("NOT_FOUND", "No such database");

	const entryFrom = (r: EntryRow): DbEntry => ({
		id: r.id,
		title: r.title,
		values: JSON.parse(r.data) as Record<string, JsonValue>,
		sort: r.sort,
		createdAt: r.created_at,
		deletedAt: r.deleted_at,
		pageId: r.page_id,
	});

	/** The database with all its entries, read from the tables only when its revision is not the one in memory. */
	const load = (id: string): Loaded => {
		const current = row(id);
		let found = cache.get(id);
		if (found?.rev !== current.rev) {
			const entries = new Map<string, DbEntry>();
			const stats = { live: 0, total: 0, bytes: 0 };
			const rows = client
				.prepare(
					"select id, title, data, sort, created_at, deleted_at, page_id, bytes from note_entry where database_id = ?",
				)
				.all(id) as (EntryRow & { bytes: number })[];
			for (const r of rows) {
				entries.set(r.id, entryFrom(r));
				stats.total++;
				if (r.deleted_at === null) stats.live++;
				stats.bytes += r.bytes;
			}
			found = {
				rev: current.rev,
				schema: current.schema as DbSchema,
				entries,
				stats,
			};
		}
		// The one used last goes to the end, the oldest one out.
		cache.delete(id);
		cache.set(id, found);
		for (const old of cache.keys()) {
			if (cache.size <= CACHED) break;
			cache.delete(old);
		}
		return found;
	};

	/** The entries named, or all, as the commands see them. */
	const stateOf = (loaded: Loaded, needed: string[] | "all"): DbState =>
		dbState(
			loaded.schema,
			needed === "all"
				? [...loaded.entries.values()]
				: needed.flatMap((id) => loaded.entries.get(id) ?? []),
			loaded.stats,
		);

	/** Whether this page can be the page of that entry. */
	const freePage = (databaseId: string, pageId: string, entryId: string) =>
		client
			.prepare(
				`select 1 from note n where n.id = ? and n.kind = 'page' and n.parent_id = ?
					and not exists (select 1 from note_entry e where e.page_id = n.id and e.id != ?)`,
			)
			.get(pageId, databaseId, entryId) !== undefined;

	const checkPages = (
		databaseId: string,
		commands: DbCommand[],
	): DbCommand[] => {
		const taken = new Set<string>();
		return commands.map((c) => {
			if (c.op !== "entry.add" || typeof c.entry?.pageId !== "string") return c;
			const { pageId, id } = c.entry;
			const free = !taken.has(pageId) && freePage(databaseId, pageId, id);
			taken.add(pageId);
			if (free) return c;
			// An undo brings the entry back without a page that is gone or used otherwise by now.
			if (c.asWas) return { ...c, entry: { ...c.entry, pageId: null } };
			return fail("INVALID", "That page cannot be the page of this entry.");
		});
	};

	const upsert = client.prepare(
		`insert into note_entry (database_id, id, page_id, title, data, sort, created_at, updated_at, deleted_at, bytes)
			values (@databaseId, @id, @pageId, @title, @data, @sort, @createdAt, @updatedAt, @deletedAt, @bytes)
			on conflict (database_id, id) do update set page_id = excluded.page_id, title = excluded.title, data = excluded.data,
				sort = excluded.sort, created_at = excluded.created_at, updated_at = excluded.updated_at,
				deleted_at = excluded.deleted_at, bytes = excluded.bytes`,
	);
	/** For an entry whose indexed columns stay as they are: a change of type writes 10,000 of these. */
	const update = client.prepare(
		`update note_entry set title = @title, data = @data, updated_at = @updatedAt, bytes = @bytes
			where database_id = @databaseId and id = @id`,
	);
	const remove = client.prepare(
		"delete from note_entry where database_id = ? and id = ?",
	);

	const replayed = (
		id: string,
		commandId: string,
	): NotesDbApplied | undefined => {
		const done = db
			.select({ result: noteDatabaseRequest.result })
			.from(noteDatabaseRequest)
			.where(
				and(
					eq(noteDatabaseRequest.databaseId, id),
					eq(noteDatabaseRequest.commandId, commandId),
				),
			)
			.get();
		return done
			? (JSON.parse(gunzipSync(done.result).toString("utf8")) as NotesDbApplied)
			: undefined;
	};

	const apply = (input: NotesDbApplyInput, device: string): NotesDbApplied => {
		const { id, commandId } = input;
		const undo = input.undo === true;
		row(id);
		const before = replayed(id, commandId);
		if (before) return before;
		if (store.get(id)?.trashedAt !== null)
			fail("CONFLICT", "This database is in the trash. Restore it first.");
		const parsed = parseDbCommands(input.commands);
		if (!parsed.ok) return fail("INVALID", parsed.message);
		const now = clock();
		const commands = checkPages(id, fromDevice(parsed.value, undo, now));
		const loaded = load(id);
		const needed = entriesNeeded(commands);
		const done = applyAll(stateOf(loaded, needed), commands, { undo });
		if (!done.ok)
			return fail(
				done.code === "limit" || done.code === "invalid"
					? "INVALID"
					: "CONFLICT",
				done.message,
			);
		const { state, touched } = done;
		const changed = touched.schema || touched.entries.length > 0;
		const rev = changed ? loaded.rev + 1 : loaded.rev;

		// What the request named or changed, as it is now.
		const named = new Set([
			...(needed === "all" ? [] : needed),
			...touched.entries,
		]);
		const tooMany = named.size > SEND_MAX;
		const entries: DbEntry[] = [];
		const gone: string[] = [];
		if (!tooMany)
			for (const entryId of named) {
				const entry = state.entries.get(entryId);
				if (entry) entries.push(entry);
				else gone.push(entryId);
			}
		const answer: NotesDbApplied = {
			rev,
			inverses: done.inverses,
			skipped: done.skipped,
			entries,
			gone,
			...(touched.schema ? { schema: state.schema } : {}),
			...(tooMany ? { reload: true as const } : {}),
		};

		client.transaction(() => {
			for (const entryId of touched.entries) {
				const entry = state.entries.get(entryId);
				if (!entry) {
					remove.run(id, entryId);
					continue;
				}
				const old = loaded.entries.get(entryId);
				const columns = {
					databaseId: id,
					id: entry.id,
					title: entry.title,
					data: JSON.stringify(entry.values),
					updatedAt: now,
					bytes: entryBytes(entry),
				};
				if (
					old &&
					old.sort === entry.sort &&
					old.deletedAt === entry.deletedAt &&
					old.pageId === entry.pageId &&
					old.createdAt === entry.createdAt
				)
					update.run(columns);
				else
					upsert.run({
						...columns,
						pageId: entry.pageId,
						sort: entry.sort,
						createdAt: entry.createdAt,
						deletedAt: entry.deletedAt,
					});
			}
			if (changed)
				db.update(noteDatabase)
					.set({
						rev,
						updatedAt: now,
						...(touched.schema
							? { schema: state.schema, schemaAt: now, schemaDevice: device }
							: {}),
					})
					.where(eq(noteDatabase.noteId, id))
					.run();
			db.delete(noteDatabaseRequest)
				.where(
					and(
						eq(noteDatabaseRequest.databaseId, id),
						lt(noteDatabaseRequest.at, now - REQUEST_KEPT_MS),
					),
				)
				.run();
			db.insert(noteDatabaseRequest)
				.values({
					databaseId: id,
					commandId,
					at: now,
					result: gzipSync(JSON.stringify(answer), { level: 1 }),
				})
				.run();
		})();

		// Only after the tables have it.
		for (const entryId of touched.entries) {
			const entry = state.entries.get(entryId);
			if (entry) loaded.entries.set(entryId, entry);
			else loaded.entries.delete(entryId);
		}
		loaded.schema = state.schema;
		loaded.stats = state.stats;
		loaded.rev = rev;
		return answer;
	};

	return {
		create(input, device) {
			return client.transaction(() => {
				const node = store.create({
					parentId: input.parentId,
					kind: "page",
					title: input.title,
				});
				const now = clock();
				db.insert(noteDatabase)
					.values({
						noteId: node.id,
						schema: notesDbTemplate(input.template, newId),
						schemaAt: now,
						schemaDevice: device,
						updatedAt: now,
					})
					.run();
				return { ...node, database: true as const };
			})();
		},

		async get(id) {
			row(id);
			const blocks = await createNoteContentSource(store).slateJson(id);
			const { rev, schema, stats } = load(id);
			return {
				id,
				rev,
				schema,
				stats,
				hasText: blocks !== null && holdsText(blocks),
			};
		},

		entries(input) {
			const loaded = load(input.id);
			const { schema } = loaded;
			const view =
				input.view === undefined
					? undefined
					: (schema.views.find((v) => v.id === input.view) ??
						fail("CONFLICT", "This view was deleted."));
			let titles: Map<string, string> | undefined;
			const context: DbContext = {
				timeZone: input.timeZone,
				now: clock(),
				pageTitle: (pageId) => {
					titles ??= new Map(
						(
							client
								.prepare(
									"select id, title from note where kind = 'page' and trashed_at is null",
								)
								.all() as { id: string; title: string }[]
						).map((n) => [n.id, n.title]),
					);
					return titles.get(pageId);
				},
			};
			const filter = input.filter ?? view?.filter;
			const sorts = input.sorts ?? view?.sorts;
			const matching = queryEntries(
				schema,
				loaded.entries.values(),
				{
					...(filter ? { filter } : {}),
					...(sorts ? { sorts } : {}),
					...(input.extra ? { extra: input.extra } : {}),
					...(input.search ? { search: input.search } : {}),
				},
				context,
			);
			const sums: Record<string, number> = {};
			for (const [column, fn] of Object.entries(view?.sums ?? {})) {
				const sum = sumColumn(schema, matching, column, fn);
				if (sum !== null) sums[column] = sum;
			}
			const groupBy = input.group ?? view?.groupBy;
			let groups = groupBy
				? groupEntries(schema, matching, groupBy, context)
				: undefined;
			if (groups && view?.hideEmptyGroups)
				groups = groups.filter((g) => g.entries.length > 0);
			const list = groups
				? groups.flatMap((g, i) =>
						g.entries.map((entry) => ({ entry, key: `${i}:${entry.id}` })),
					)
				: matching.map((entry) => ({ entry, key: entry.id }));
			const from = input.cursor ? startAfter(input.cursor, list) : 0;
			const to = Math.min(from + (input.limit ?? 100), list.length);
			return {
				rev: loaded.rev,
				entries: list.slice(from, to).map((item) => item.entry),
				total: matching.length,
				next: to < list.length ? cursorAt(to, list) : null,
				sums,
				...(groups
					? {
							groups: groups.map((g) => ({
								key: g.key,
								label: g.label,
								count: g.entries.length,
							})),
						}
					: {}),
			};
		},

		entry(id, entryId) {
			return (
				load(id).entries.get(entryId) ??
				fail("NOT_FOUND", "This entry is not there any more.")
			);
		},

		apply,

		planType(input) {
			const loaded = load(input.id);
			const { kinds, from, type } = input.to;
			const plan = planTypeChange(
				stateOf(loaded, "all"),
				input.columnId,
				{ type, ...(kinds ? { kinds } : {}), ...(from ? { from } : {}) },
				newId,
			);
			if (!plan.ok) return fail("CONFLICT", plan.message);
			return {
				lost: plan.lost.slice(0, 100),
				lostCount: plan.lost.length,
				filled: plan.filled,
				to: plan.command.to,
			};
		},
	};
}

/**
 * A cursor names the last few entries of the page before and where the next one began: an entry that was added, deleted or
 * moved between two pages then neither hides one nor shows one twice.
 */
const ANCHORS = 3;

function cursorAt(start: number, list: readonly { key: string }[]): string {
	const last = list.slice(Math.max(0, start - ANCHORS), start);
	return [start, ...last.map((item) => item.key)].join(",");
}

function startAfter(cursor: string, list: readonly { key: string }[]): number {
	const [first, ...anchors] = cursor.split(",");
	const start = Number(first);
	if (!Number.isInteger(start) || start < 0)
		return fail("INVALID", "Bad cursor");
	const wanted = new Set(anchors);
	const at = new Map<string, number>();
	for (const [i, item] of list.entries())
		if (wanted.has(item.key)) at.set(item.key, i);
	const found = anchors.flatMap((key, i) => {
		const now = at.get(key);
		return now === undefined
			? []
			: [{ now, moved: now - (start - anchors.length + i) }];
	});
	if (found.length === 0) return Math.min(start, list.length);
	// How far the entries there have moved: the middle one of three, of two the smaller one. An anchor that moved much
	// further than that was moved itself and says nothing.
	const shifts = found.map((f) => f.moved).sort((a, b) => a - b);
	const usual = (
		shifts.length === 3
			? shifts[1]
			: shifts.sort((a, b) => Math.abs(a) - Math.abs(b))[0]
	) as number;
	const last = found.filter((f) => Math.abs(f.moved - usual) <= 1).at(-1);
	return (last as { now: number }).now + 1;
}
