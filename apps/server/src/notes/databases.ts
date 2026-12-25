import { randomInt } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	applyAll,
	convertValue,
	type DbCommand,
	type DbContext,
	type DbEntry,
	type DbRenumbered,
	type DbSchema,
	type DbState,
	type DbStats,
	dbState,
	entriesNeeded,
	entryBytes,
	groupEntries,
	LONG_SORT_KEY,
	NeoError,
	type NoteNode,
	type NotesDbApplied,
	type NotesDbApplyInput,
	type NotesDbCreateInput,
	type NotesDbDeletedInput,
	type NotesDbDeletedPage,
	type NotesDbEntriesInput,
	type NotesDbEntryChange,
	type NotesDbEntryOfPage,
	type NotesDbEvent,
	type NotesDbInfo,
	type NotesDbKeepVersionInput,
	type NotesDbPage,
	type NotesDbPlanTypeInput,
	type NotesDbRestored,
	type NotesDbRestoreVersionInput,
	type NotesDbTypePlan,
	type NotesDbVersionContent,
	type NotesDbVersionReason,
	notesDbTemplate,
	parseDbCommands,
	planTypeChange,
	queryEntries,
	sameJson,
	searchable,
	shortenSorts,
	sumColumn,
	valueText,
} from "@neo/shared";
import { and, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	note,
	noteDatabase,
	noteDatabaseRequest,
	noteEntry,
} from "../db/schema.js";
import { createDbChanges } from "./db-changes.js";
import { forgetSeen, sweepValues } from "./db-orphans.js";
import {
	createDbVersions,
	type StoredDbVersion,
	schemaHash,
} from "./db-versions.js";
import { deletingOf } from "./delete-note.js";
import type { NotesChange, NotesEvents } from "./events.js";
import { createNoteContentSource } from "./readers.js";
import type { NotesStore } from "./store.js";
import { storedJson, undamaged } from "./stored.js";
import { createNoteVersions, type NoteVersions } from "./versions.js";

// Notes databases on the server. A database is a `note` page plus a row in `note_database`; its entries are rows of their own.
// What a command does is decided by the shared pure functions; this stores the result, all of a request or none of it, and
// keeps the parsed entries of the last few databases in memory so that a page of 10,000 stays quick.

/** How many databases stay in memory. */
const CACHED = 4;
/**
 * How long a request is remembered, so that one sent again is not done again. Short, because the answer holds values of
 * entries.
 */
const REQUEST_KEPT_MS = 3_600_000;
/** What is kept for a device that was away a moment: so many events, holding so many entries. */
const KEPT_EVENTS = 100;
const KEPT_ENTRIES = 1_000;
/** More changed entries than this are not sent back: the device reads anew. */
const SEND_MAX = 500;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

const newId = (): string =>
	Array.from(
		{ length: 12 },
		() => ID_ALPHABET[randomInt(ID_ALPHABET.length)],
	).join("");

/** So many entries are read into memory, then the server does other things. */
const LOAD_SLICE = 500;

export interface NoteDatabases {
	/**
	 * Reads a database into memory a piece at a time, so that the call after this one does not hold up the server for
	 * reading all of it at once. A database that changes meanwhile is left to that call.
	 */
	warm(id: string): Promise<void>;
	create(input: NotesDbCreateInput, device: string): NoteNode;
	get(id: string): Promise<NotesDbInfo>;
	entries(input: NotesDbEntriesInput): NotesDbPage;
	/** Also a deleted one. */
	entry(id: string, entryId: string): DbEntry;
	apply(input: NotesDbApplyInput, device: string): NotesDbDone;
	planType(input: NotesDbPlanTypeInput): NotesDbTypePlan;
	/** The page of an entry, made (or brought back from the trash) if need be. */
	openPage(
		id: string,
		entryId: string,
		device: string,
	): { pageId: string; created: boolean };
	/**
	 * `listener` gets every change from now on (with the id of the device, not its name); `missed` is what happened after
	 * `rev`, or one reset where that is not known any more.
	 */
	watch(
		id: string,
		rev: number,
		listener: (event: NotesDbEvent) => void,
	): { missed: NotesDbEvent[]; stop(): void };
	exists(id: string): boolean;
	entryByPage(pageId: string): NotesDbEntryOfPage;
	/** The databases whose entries say this (`searchable` text). */
	idsWithText(term: string): Set<string>;
	/** As `warm`, for what a search reads of every database. */
	warmTexts(): Promise<void>;
	history: NotesDbHistory;
	/**
	 * Forgets the remembered requests that are too old (at once), then the old lines of the change lists, thins the kept
	 * versions and removes values nothing knows any more (`db-orphans.ts`). To run once an hour; one pass at a time.
	 */
	housekeeping(): Promise<void>;
	/** Stops following the notes. */
	stop(): void;
}

export interface NotesDbHistory {
	/** The changes of an entry, newest first; `device` is the id. */
	entry(
		id: string,
		entryId: string,
	): (Omit<NotesDbEntryChange, "device"> & { device: string })[];
	/** The deleted entries, newest deletion first. */
	deleted(input: NotesDbDeletedInput): NotesDbDeletedPage;
	/** Newest first; `device` is the id. */
	versions(id: string): StoredDbVersion[];
	versionContent(
		id: string,
		versionId: string,
	): Omit<NotesDbVersionContent, "device"> & { device: string };
	/** Names a version, takes its name away, or keeps the columns as they are now. */
	keepVersion(input: NotesDbKeepVersionInput, device: string): StoredDbVersion;
	restoreVersion(
		input: NotesDbRestoreVersionInput,
		device: string,
	): { answer: NotesDbRestored; audit: string[] };
}

export interface NotesDbDone {
	answer: NotesDbApplied;
	/** What to write into the audit (`notes.db.<action>`). Values and moving entries write nothing. */
	audit: string[];
	/** Pages of entries deleted for good, now in the trash, to be deleted for good too. */
	purgePages: string[];
}

/** The audit's word for a command, or null. */
function auditOf(command: DbCommand): string | null {
	switch (command.op) {
		case "entry.add":
			return "entry.create";
		case "entry.delete":
		case "entry.restore":
		case "entry.purge":
			return command.op;
		case "entry.set":
		case "entry.move":
			return null;
		default:
			return "schema";
	}
}

/**
 * Whether something of `before` is gone in `after` that only a kept version brings back once the undo is lost: a column, a
 * choice, a view, or a condition of a view's filter. A value typed into a filter or a new name is no loss.
 */
function takesAway(before: DbSchema, after: DbSchema): boolean {
	const columns = new Map(after.columns.map((c) => [c.id, c]));
	const views = new Map(after.views.map((v) => [v.id, v]));
	return (
		before.columns.some((column) => {
			const next = columns.get(column.id);
			if (!next) return true;
			const options = new Set((next.options ?? []).map((o) => o.id));
			return (column.options ?? []).some((o) => !options.has(o.id));
		}) ||
		before.views.some((view) => {
			const next = views.get(view.id);
			return (
				!next ||
				(next.filter?.conditions.length ?? 0) <
					(view.filter?.conditions.length ?? 0)
			);
		})
	);
}

/**
 * How many values that could be seen in entries under `before` cannot be seen under `after`: those of a column or a choice
 * that is gone, unless a column that came in its place says the same.
 */
function hiddenValues(
	before: DbSchema,
	after: DbSchema,
	entries: Iterable<DbEntry>,
): number {
	const now = new Map(after.columns.map((c) => [c.id, c]));
	const had = new Set(before.columns.map((c) => c.id));
	const added = after.columns.filter((c) => !had.has(c.id));
	const removed = before.columns.filter((c) => !now.has(c.id));
	const dropped = before.columns.flatMap((column) => {
		const next = now.get(column.id);
		if (!next) return [];
		const kept = new Set((next.options ?? []).map((o) => o.id));
		const ids = (column.options ?? [])
			.map((o) => o.id)
			.filter((id) => !kept.has(id));
		return ids.length
			? [{ column: column.id, ids: new Set<unknown>(ids) }]
			: [];
	});
	let hidden = 0;
	for (const entry of entries) {
		if (entry.deletedAt !== null) continue;
		for (const column of removed) {
			const value = entry.values[column.id];
			if (value === undefined) continue;
			const carried = added.some((to) => {
				const same = convertValue(column, to, value);
				return (
					!same.lost &&
					same.value !== undefined &&
					sameJson(entry.values[to.id], same.value)
				);
			});
			if (!carried) hidden++;
		}
		for (const { column, ids } of dropped) {
			const value = entry.values[column];
			if ((Array.isArray(value) ? value : [value]).some((id) => ids.has(id)))
				hidden++;
		}
	}
	return hidden;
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
	events: NotesEvents;
	/** Its settings say how often the columns are kept, and for how long. */
	versions?: Pick<NoteVersions, "settings">;
	onError?: (what: string, error: unknown) => void;
}): NoteDatabases {
	const { db, clock, store, events } = deps;
	const settingsOf = deps.versions ?? createNoteVersions({ db, clock });
	const changeLists = createDbChanges({ db, clock });
	const kept = createDbVersions({
		db,
		clock,
		settings: () => settingsOf.settings(),
	});
	const client = db.$client;
	const cache = new Map<string, Loaded>();

	const row = (id: string) =>
		undamaged("database", id, () =>
			db.select().from(noteDatabase).where(eq(noteDatabase.noteId, id)).get(),
		) ?? fail("NOT_FOUND", "No such database");
	/** Every database, one by one: a damaged one is named. */
	const allRows = () =>
		db
			.select({ id: noteDatabase.noteId })
			.from(noteDatabase)
			.all()
			.map((d) => row(d.id));

	const entryFrom = (r: EntryRow): DbEntry => ({
		id: r.id,
		title: r.title,
		values: storedJson(r.data, "values", r.id),
		sort: r.sort,
		createdAt: r.created_at,
		deletedAt: r.deleted_at,
		pageId: r.page_id,
	});

	const ENTRY_COLUMNS =
		"select id, title, data, sort, created_at, deleted_at, page_id, bytes from note_entry where database_id = ?";
	type StoredEntry = EntryRow & { bytes: number };

	const emptyLoaded = (current: ReturnType<typeof row>): Loaded => ({
		rev: current.rev,
		schema: current.schema as DbSchema,
		entries: new Map(),
		stats: { live: 0, total: 0, bytes: 0 },
	});
	const take = (into: Loaded, rows: StoredEntry[]) => {
		for (const r of rows) {
			into.entries.set(r.id, entryFrom(r));
			into.stats.total++;
			if (r.deleted_at === null) into.stats.live++;
			into.stats.bytes += r.bytes;
		}
	};

	/** Puts one into memory, as the one used last; the oldest one goes out. */
	const remember = (id: string, loaded: Loaded) => {
		cache.delete(id);
		cache.set(id, loaded);
		for (const old of cache.keys()) {
			if (cache.size <= CACHED) break;
			cache.delete(old);
		}
	};

	const warming = new Map<string, Promise<void>>();
	const readSlowly = async (id: string) => {
		const current = row(id);
		if (cache.get(id)?.rev === current.rev) return;
		const found = emptyLoaded(current);
		const order = client
			.prepare("select rowid from note_entry where database_id = ?")
			.pluck()
			.all(id) as number[];
		const slice = client.prepare(
			`${ENTRY_COLUMNS} and rowid in (select value from json_each(?))`,
		);
		for (let i = 0; i < order.length; i += LOAD_SLICE) {
			await new Promise((resolve) => setImmediate(resolve));
			const part = JSON.stringify(order.slice(i, i + LOAD_SLICE));
			take(found, slice.all(id, part) as StoredEntry[]);
		}
		// every change of an entry or of the columns counts the revision up: unchanged, this is one state
		const after = db
			.select({ rev: noteDatabase.rev })
			.from(noteDatabase)
			.where(eq(noteDatabase.noteId, id))
			.get();
		if (after?.rev === found.rev) remember(id, found);
	};
	const warm = (id: string): Promise<void> => {
		let running = warming.get(id);
		if (!running) {
			running = readSlowly(id).finally(() => warming.delete(id));
			warming.set(id, running);
		}
		return running;
	};

	/** The database with all its entries, read from the tables only when its revision is not the one in memory. */
	const load = (id: string): Loaded => {
		const current = row(id);
		let found = cache.get(id);
		if (found?.rev !== current.rev) {
			found = emptyLoaded(current);
			take(found, client.prepare(ENTRY_COLUMNS).all(id) as StoredEntry[]);
		}
		remember(id, found);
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
			.select({
				result: noteDatabaseRequest.result,
				at: noteDatabaseRequest.at,
			})
			.from(noteDatabaseRequest)
			.where(
				and(
					eq(noteDatabaseRequest.databaseId, id),
					eq(noteDatabaseRequest.commandId, commandId),
				),
			)
			.get();
		if (!done || done.at < clock() - REQUEST_KEPT_MS) return undefined;
		// Emptied when an entry was deleted for good: done all the same, and the device reads anew.
		if (done.result.length === 0)
			return {
				rev: row(id).rev,
				inverses: [],
				skipped: [],
				entries: [],
				gone: [],
				reload: true,
			};
		return storedJson<NotesDbApplied>(
			gunzipSync(done.result).toString("utf8"),
			"answer to a request",
			id,
		);
	};

	const listeners = new Map<string, Set<(event: NotesDbEvent) => void>>();
	/** The latest events of each database, without a gap; lost with a restart, and then a device reads anew. */
	const recent = new Map<string, Extract<NotesDbEvent, { rev: number }>[]>();
	const busy = deletingOf(store);
	/** Whether a watched database's own page had text, as of its last change. */
	const texted = new Map<string, boolean>();

	const publish = (id: string, event: NotesDbEvent) => {
		if ("reset" in event) recent.delete(id);
		else {
			const kept = recent.get(id) ?? [];
			const last = kept.at(-1);
			if (last && last.rev !== event.rev - 1) kept.length = 0;
			kept.push(event);
			let held = kept.reduce((sum, e) => sum + e.entries.length, 0);
			while (kept.length > KEPT_EVENTS || held > KEPT_ENTRIES)
				held -= kept.shift()?.entries.length ?? 0;
			recent.set(id, kept);
		}
		for (const listener of [...(listeners.get(id) ?? [])]) listener(event);
	};

	const changedEvent = (
		rev: number,
		entries: DbEntry[],
		device: string | null,
	): NotesDbEvent => ({ rev, commandId: null, device, entries, gone: [] });

	/** Puts changed entries into the tables, outside of a command: the revision grows by one. */
	const writeEntries = (id: string, changed: DbEntry[], device: string) => {
		const loaded = load(id);
		const rev = loaded.rev + 1;
		const now = clock();
		client.transaction(() => {
			changeLists.record(
				id,
				changed.map((e) => {
					const before = loaded.entries.get(e.id)?.title ?? e.title;
					return { entry: e.id, field: "title", before, after: e.title };
				}),
				device,
				true,
			);
			for (const entry of changed)
				upsert.run({
					databaseId: id,
					id: entry.id,
					pageId: entry.pageId,
					title: entry.title,
					data: JSON.stringify(entry.values),
					sort: entry.sort,
					createdAt: entry.createdAt,
					updatedAt: now,
					deletedAt: entry.deletedAt,
					bytes: entryBytes(entry),
				});
			db.update(noteDatabase)
				.set({ rev, updatedAt: now })
				.where(eq(noteDatabase.noteId, id))
				.run();
		})();
		for (const entry of changed) {
			const old = loaded.entries.get(entry.id);
			loaded.stats.bytes += entryBytes(entry) - (old ? entryBytes(old) : 0);
			loaded.entries.set(entry.id, entry);
		}
		loaded.rev = rev;
		publish(id, changedEvent(rev, changed, device || null));
	};

	/** Entry pages renamed on their own (also by an older neod) give their entry the title. */
	const takeTitles = (pageIds: string[] | "all") => {
		const differing = (pages: string[] | "all") =>
			db
				.select({
					databaseId: noteEntry.databaseId,
					entryId: noteEntry.id,
					title: note.title,
					old: noteEntry.title,
				})
				.from(noteEntry)
				.innerJoin(note, eq(note.id, noteEntry.pageId))
				.where(pages === "all" ? undefined : inArray(noteEntry.pageId, pages))
				.all()
				.filter((r) => r.title !== r.old);
		const rows: ReturnType<typeof differing> = [];
		if (pageIds === "all") rows.push(...differing("all"));
		else
			for (let i = 0; i < pageIds.length; i += 500)
				rows.push(...differing(pageIds.slice(i, i + 500)));
		const byDatabase = new Map<string, typeof rows>();
		for (const r of rows) {
			const list = byDatabase.get(r.databaseId);
			if (list) list.push(r);
			else byDatabase.set(r.databaseId, [r]);
		}
		for (const [id, list] of byDatabase) {
			const { entries } = load(id);
			writeEntries(
				id,
				list.flatMap((r) => {
					const entry = entries.get(r.entryId);
					return entry ? [{ ...entry, title: r.title }] : [];
				}),
				"",
			);
		}
	};

	/**
	 * A page under a database that is no entry's page can only be one an older neod restored after its entry was gone. The
	 * tree does not show it there, so it goes beside its database at the next start: moved, never dropped. (Restored by
	 * this neod it goes to the top level, `store.restore`.)
	 */
	const takeStrays = () => {
		const strays = client
			.prepare(
				`select n.id, d.parent_id as beside from note n
					join note_database b on b.note_id = n.parent_id
					join note d on d.id = b.note_id
					where n.kind = 'page' and n.trashed_at is null and d.trashed_at is null
						and not exists (select 1 from note_entry e where e.page_id = n.id)`,
			)
			.all() as { id: string; beside: string | null }[];
		for (const page of strays)
			store.move(page.id, page.beside, Number.MAX_SAFE_INTEGER);
		if (strays.length)
			events.emit({ kind: "tree", ids: strays.map((p) => p.id) });
	};

	const exists = (id: string) =>
		db
			.select({ id: noteDatabase.noteId })
			.from(noteDatabase)
			.where(eq(noteDatabase.noteId, id))
			.get() !== undefined;

	/** Entry pages deleted for good: the tables have let go of them already, what is in memory and the watchers follow. */
	const pagesGone = (ids: ReadonlySet<string>) => {
		for (const id of new Set([...cache.keys(), ...listeners.keys()])) {
			if (!exists(id)) {
				cache.delete(id);
				publish(id, { reset: true });
				continue;
			}
			const known = cache.get(id);
			const { rev } = row(id);
			if (!known) {
				publish(id, { reset: true });
				continue;
			}
			if (known.rev === rev) continue;
			const changed = [...known.entries.values()].flatMap((e) =>
				e.pageId !== null && ids.has(e.pageId) ? [{ ...e, pageId: null }] : [],
			);
			// Something else changed it too: read anew.
			if (rev !== known.rev + changed.length) {
				cache.delete(id);
				publish(id, { reset: true });
				continue;
			}
			for (const e of changed) known.entries.set(e.id, e);
			known.rev = rev;
			publish(id, changedEvent(rev, changed, null));
		}
	};

	/** A database's own page got text, or lost it: whoever has it open reads anew (`hasText`). */
	const ownText = async (id: string) => {
		const blocks = await createNoteContentSource(store).slateJson(id);
		const has = blocks !== null && holdsText(blocks);
		if (texted.get(id) === has) return;
		texted.set(id, has);
		publish(id, { reset: true });
	};

	const follow = (change: NotesChange) => {
		if (change.kind === "content")
			for (const id of change.ids) {
				// A failed read says nothing: the next change of the page tries again.
				if (listeners.has(id)) void ownText(id).catch(() => {});
			}
		else if (change.kind === "tree") takeTitles(change.ids);
		else if (change.kind === "deleted") pagesGone(new Set(change.ids));
		else if (change.kind === "trashed" || change.kind === "restored")
			// What can be done with a database changed: watchers read anew.
			for (const id of change.ids)
				if (listeners.has(id)) publish(id, { reset: true });
	};
	const unfollow = events.subscribe(follow);

	const openPage: NoteDatabases["openPage"] = (id, entryId, device) => {
		row(id);
		if (store.get(id)?.trashedAt !== null)
			fail("CONFLICT", "This database is in the trash. Restore it first.");
		const entry =
			load(id).entries.get(entryId) ??
			fail("NOT_FOUND", "This entry is not there any more.");
		if (entry.deletedAt !== null) fail("CONFLICT", "This entry was deleted.");
		const page = entry.pageId === null ? undefined : store.get(entry.pageId);
		if (page) {
			if (page.trashedAt !== null) {
				if (busy.has(page.id)) fail("CONFLICT", "That page is being deleted");
				events.emit({ kind: "restored", ids: store.restore(page.id) });
			}
			return { pageId: page.id, created: false };
		}
		const pageId = client.transaction(() => {
			const made = store.createEntryPage(id, entry.title).id;
			writeEntries(id, [{ ...entry, pageId: made }], device);
			return made;
		})();
		events.emit({ kind: "tree", ids: [pageId] });
		return { pageId, created: true };
	};

	/** What a change of entries does to their pages; inside the transaction of the change. */
	const followPages = (
		id: string,
		changes: readonly {
			before: DbEntry | undefined;
			after: DbEntry | undefined;
		}[],
		forGood: ReadonlySet<string>,
	) => {
		const emit: NotesChange[] = [];
		const purgePages: string[] = [];
		for (const { before, after } of changes) {
			const pageId = after?.pageId ?? before?.pageId;
			const page = pageId ? store.get(pageId) : undefined;
			if (!page) continue;
			const own = page.parentId === id;
			const trash = () => {
				if (own && page.trashedAt === null)
					emit.push({ kind: "trashed", ids: store.trash(page.id) });
			};
			if (!after) {
				// Gone from the database: a page the owner put elsewhere stays.
				trash();
				if (own && before && forGood.has(before.id)) purgePages.push(page.id);
				continue;
			}
			if (page.title !== after.title) {
				db.update(note)
					.set({ title: after.title, updatedAt: clock() })
					.where(eq(note.id, page.id))
					.run();
				emit.push({ kind: "tree", ids: [page.id] });
			}
			if (after.deletedAt !== null) {
				if (!before || before.deletedAt === null) trash();
			} else if (
				own &&
				page.trashedAt !== null &&
				(!before || before.deletedAt !== null)
			) {
				if (busy.has(page.id)) fail("CONFLICT", "That page is being deleted");
				emit.push({ kind: "restored", ids: store.restore(page.id) });
			}
		}
		return { emit, purgePages };
	};

	const writable = (id: string) => {
		if (store.get(id)?.trashedAt !== null)
			fail("CONFLICT", "This database is in the trash. Restore it first.");
	};

	/**
	 * Keeps the columns as they are before a change of them. When that change takes something away (`takesAway`), a failure stops
	 * it; otherwise a copy is taken by the interval of the settings, and never stops anything.
	 */
	const keepBefore = (
		id: string,
		schema: DbSchema,
		next: DbSchema,
		restore: boolean,
		device: string,
	): string | undefined => {
		const must = restore || takesAway(schema, next);
		const reason: NotesDbVersionReason = restore
			? "restore"
			: must
				? "deletion"
				: "edit";
		try {
			if (!must && !kept.due(id)) return undefined;
			const { schemaAt, schemaDevice } = row(id);
			return kept.save({
				databaseId: id,
				schema,
				at: schemaAt,
				device: schemaDevice || device,
				reason,
			});
		} catch (error) {
			deps.onError?.("a version of a database was not kept", error);
			if (!must) return undefined;
			return fail(
				"UNAVAILABLE",
				"A copy of the columns could not be kept first, so nothing was changed.",
			);
		}
	};

	const apply = (input: NotesDbApplyInput, device: string): NotesDbDone => {
		const { id, commandId } = input;
		const undo = input.undo === true;
		row(id);
		const before = replayed(id, commandId);
		if (before) return { answer: before, audit: [], purgePages: [] };
		writable(id);
		if (input.ifRev !== undefined && input.ifRev !== row(id).rev)
			fail(
				"CONFLICT",
				"The database was changed meanwhile, so nothing was done. Look again.",
			);
		const parsed = parseDbCommands(input.commands);
		if (!parsed.ok) return fail("INVALID", parsed.message);
		return commit(
			id,
			commandId,
			checkPages(id, fromDevice(parsed.value, undo, clock())),
			device,
			{ undo },
		);
	};

	/** Does checked commands: all or none. */
	const commit = (
		id: string,
		commandId: string,
		commands: DbCommand[],
		device: string,
		{ undo = false, restore = false },
	): NotesDbDone => {
		const now = clock();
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
		let { state, inverses } = done;
		const { touched } = done;
		let renumbered: DbRenumbered | undefined;
		// A key of the own order that grew too long: the entries around it get short ones, as part of this change.
		const grown = touched.entries.some((entryId) => {
			const sort = state.entries.get(entryId)?.sort;
			return (
				sort !== undefined &&
				sort.length > LONG_SORT_KEY &&
				sort !== loaded.entries.get(entryId)?.sort
			);
		});
		if (grown) {
			const all = new Map(loaded.entries);
			for (const entryId of touched.entries) {
				const entry = state.entries.get(entryId);
				if (entry) all.set(entryId, entry);
				else all.delete(entryId);
			}
			const short = shortenSorts(all.values(), inverses);
			let entries = state.entries;
			const ids = new Set(touched.entries);
			for (const entry of short.moved) {
				entries = entries.set(entry);
				ids.add(entry.id);
			}
			state = { ...state, entries };
			touched.entries = [...ids];
			inverses = short.inverses;
			renumbered = short.renumbered;
		}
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
		let answer: NotesDbApplied = {
			rev,
			inverses,
			skipped: done.skipped,
			entries,
			gone,
			...(touched.schema ? { schema: state.schema } : {}),
			...(tooMany ? { reload: true as const } : {}),
			...(renumbered ? { renumbered } : {}),
		};

		const skipped = new Set(done.skipped.map((x) => x.index));
		const actions = new Set(
			changed
				? commands.flatMap((c, i) => (skipped.has(i) ? [] : (auditOf(c) ?? [])))
				: [],
		);
		/** Entries the owner deleted for good (not the undo of adding one): nothing of them is to stay behind. */
		const forGood = new Set(
			commands.flatMap((c, i) =>
				c.op === "entry.purge" && c.expect === undefined && !skipped.has(i)
					? [c.entry]
					: [],
			),
		);
		const changes = touched.entries.map((entryId) => ({
			before: loaded.entries.get(entryId),
			after: state.entries.get(entryId),
		}));
		// Before the change, and outside its transaction: a failed insert must not leave half of it behind.
		const keptId = touched.schema
			? keepBefore(
					id,
					loaded.schema,
					state.schema,
					commands.some((c) => c.op === "schema.restore"),
					device,
				)
			: undefined;
		// An undo or a restore can put away what was typed since; the version just kept brings it back.
		if ((undo || restore) && touched.schema) {
			const hidden = hiddenValues(
				loaded.schema,
				state.schema,
				[...loaded.entries.values()].map((e) => state.entries.get(e.id) ?? e),
			);
			if (hidden > 0) answer = { ...answer, hidden };
		}
		if (restore)
			// Undone by restoring `keptId`: the columns do not travel back and forth.
			answer = {
				...answer,
				inverses: [],
				keptId,
				schemaHash: schemaHash(state.schema),
			} as NotesDbRestored;

		const removed = touched.entries.filter((e) => !state.entries.has(e));
		const pages = client.transaction(() => {
			// An entry that is gone takes its list along.
			changeLists.forget(id, removed);
			const gone = new Set(removed);
			changeLists.record(
				id,
				touched.changes.filter((c) => !gone.has(c.entry)),
				device,
				!undo,
			);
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
							? {
									schema: state.schema,
									schemaAt: now,
									schemaDevice: device,
									orphans: forgetSeen(row(id).orphans, state.schema),
								}
							: {}),
					})
					.where(eq(noteDatabase.noteId, id))
					.run();
			forgetRequests();
			// The answers remembered so far may hold values of it. Their ids stay, so that nothing is done twice.
			if (forGood.size > 0)
				db.update(noteDatabaseRequest)
					.set({ result: Buffer.alloc(0) })
					.where(
						and(
							eq(noteDatabaseRequest.databaseId, id),
							eq(noteDatabaseRequest.holdsValues, true),
						),
					)
					.run();
			db.insert(noteDatabaseRequest)
				.values({
					databaseId: id,
					commandId,
					at: now,
					// A restore names no entry.
					holdsValues: !restore,
					// An inverse of "delete for good" holds the whole entry: not stored.
					result: gzipSync(
						JSON.stringify(
							forGood.size > 0 ? { ...answer, inverses: [] } : answer,
						),
						{ level: 1 },
					),
				})
				.run();
			return followPages(id, changes, forGood);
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
		if (changed)
			publish(
				id,
				tooMany
					? { reset: true }
					: {
							rev,
							commandId,
							device,
							...(touched.schema ? { schema: state.schema } : {}),
							entries,
							gone,
							...(renumbered ? { renumbered } : {}),
						},
			);
		for (const change of pages.emit) events.emit(change);
		return { answer, audit: [...actions], purgePages: pages.purgePages };
	};

	const forgetRequests = () => {
		db.delete(noteDatabaseRequest)
			.where(lt(noteDatabaseRequest.at, clock() - REQUEST_KEPT_MS))
			.run();
	};

	let stopped = false;
	let running: Promise<void> | null = null;
	const housekeeping = (): Promise<void> => {
		forgetRequests();
		running ??= tidy().finally(() => {
			running = null;
		});
		return running;
	};
	const tidy = async () => {
		changeLists.prune();
		await kept.thin(() => stopped);
		for (const { id } of db
			.select({ id: noteDatabase.noteId })
			.from(noteDatabase)
			.all()) {
			await new Promise((resolve) => setImmediate(resolve));
			if (stopped) return;
			// One in the trash is left as it is.
			const node = store.get(id);
			if (!node || node.trashedAt !== null) continue;
			try {
				if (!sweepValues({ db, clock, versions: kept }, id)) continue;
				cache.delete(id);
				publish(id, { reset: true });
			} catch (error) {
				deps.onError?.("leftover values of a database stayed", error);
			}
		}
	};

	const history: NotesDbHistory = {
		entry(id, entryId) {
			if (!load(id).entries.has(entryId))
				fail("NOT_FOUND", "This entry is not there any more.");
			return changeLists.list(id, entryId);
		},

		deleted({ id, cursor }) {
			const all = [...load(id).entries.values()]
				.filter((e) => e.deletedAt !== null)
				.sort(newestDeletion);
			// The cursor is the last entry of the page before, as it was then: a restore meanwhile moves nothing.
			const [at, last] = (cursor ?? "").split(",");
			const after =
				cursor === undefined
					? all
					: all.filter(
							(e) =>
								newestDeletion(e, { deletedAt: Number(at), id: last ?? "" }) >
								0,
						);
			const page = after.slice(0, DELETED_PAGE);
			const end = page.at(-1);
			return {
				entries: page,
				next:
					after.length > page.length && end
						? `${end.deletedAt},${end.id}`
						: null,
			};
		},

		versions(id) {
			row(id);
			return kept.list(id);
		},

		versionContent(id, versionId) {
			row(id);
			return {
				...kept.get(id, versionId),
				schema: kept.schema(id, versionId),
			};
		},

		keepVersion({ id, versionId, name }, device) {
			const current = row(id);
			writable(id);
			if (versionId !== undefined) {
				kept.setName(id, versionId, name);
				return kept.get(id, versionId);
			}
			return kept.get(
				id,
				kept.save({
					databaseId: id,
					schema: current.schema as DbSchema,
					at: current.schemaAt,
					device: current.schemaDevice || device,
					reason: "edit",
					...(name === null ? {} : { name }),
				}),
			);
		},

		restoreVersion({ id, versionId, commandId, expect }, device) {
			const current = row(id);
			const before = replayed(id, commandId);
			if (before) return { answer: before as NotesDbRestored, audit: [] };
			writable(id);
			const schema = kept.schema(id, versionId);
			if (
				expect !== undefined &&
				expect !== schemaHash(current.schema as DbSchema)
			)
				fail(
					"CONFLICT",
					"The columns or views were changed meanwhile, so they were left as they are.",
				);
			const { answer } = commit(
				id,
				commandId,
				[{ op: "schema.restore", schema }],
				device,
				{ restore: true },
			);
			return {
				answer: answer as NotesDbRestored,
				audit: ["version.restore"],
			};
		},
	};

	/** What the entries of each database say, made when a search asks and the database changed since. */
	const texts = new Map<string, { rev: number; text: string }>();
	const TEXT_ROWS =
		"select id, title, data from note_entry where database_id = ? and deleted_at is null";
	type TextRow = { id: string; title: string; data: string };
	const textIn = (schema: DbSchema, rows: TextRow[]): string => {
		const parts: string[] = [];
		for (const r of rows) {
			parts.push(r.title);
			const values = storedJson<Record<string, unknown>>(
				r.data,
				"values",
				r.id,
			);
			for (const column of schema.columns) {
				const text = valueText(column, values[column.id]);
				if (text) parts.push(text);
			}
		}
		return searchable(parts.join("\n"));
	};
	const textOf = (id: string, rev: number, schema: DbSchema): string => {
		const known = texts.get(id);
		if (known?.rev === rev) return known.text;
		const rows = client.prepare(TEXT_ROWS).all(id) as TextRow[];
		const text = textIn(schema, rows);
		texts.set(id, { rev, text });
		return text;
	};
	const warmTexts = async () => {
		for (const d of allRows()) {
			if (texts.get(d.noteId)?.rev === d.rev) continue;
			const order = client
				.prepare(
					"select rowid from note_entry where database_id = ? order by rowid",
				)
				.pluck()
				.all(d.noteId) as number[];
			const slice = client.prepare(
				`${TEXT_ROWS} and rowid in (select value from json_each(?))`,
			);
			const parts: string[] = [];
			for (let i = 0; i < order.length; i += LOAD_SLICE) {
				await new Promise((resolve) => setImmediate(resolve));
				const part = JSON.stringify(order.slice(i, i + LOAD_SLICE));
				const rows = slice.all(d.noteId, part) as TextRow[];
				parts.push(textIn(d.schema as DbSchema, rows));
			}
			const after = db
				.select({ rev: noteDatabase.rev })
				.from(noteDatabase)
				.where(eq(noteDatabase.noteId, d.noteId))
				.get();
			if (after?.rev === d.rev)
				texts.set(d.noteId, { rev: d.rev, text: parts.join("\n") });
		}
	};

	// What an older neod renamed while this one was not running.
	takeTitles("all");
	takeStrays();

	return {
		warm,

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
		openPage,
		exists,
		entryByPage(pageId) {
			const found = client
				.prepare(
					"select database_id as id, id as entryId from note_entry where page_id = ?",
				)
				.get(pageId) as { id: string; entryId: string } | undefined;
			return found ?? null;
		},
		history,
		housekeeping,

		watch(id, rev, listener) {
			const current = row(id).rev;
			// In memory, so that a change of an entry's page can be told as one.
			load(id);
			const set = listeners.get(id) ?? new Set();
			set.add(listener);
			listeners.set(id, set);
			const kept = (recent.get(id) ?? []).filter((e) => e.rev > rev);
			const whole =
				rev <= current &&
				kept.length === current - rev &&
				(kept.length === 0 || kept.at(-1)?.rev === current);
			return {
				missed: whole ? kept : [{ reset: true }],
				stop() {
					set.delete(listener);
					if (set.size > 0 || listeners.get(id) !== set) return;
					listeners.delete(id);
					texted.delete(id);
				},
			};
		},

		warmTexts,

		idsWithText(term) {
			const found = new Set<string>();
			const wanted = searchable(term);
			const all = allRows();
			const ids = new Set(all.map((d) => d.noteId));
			for (const id of texts.keys()) if (!ids.has(id)) texts.delete(id);
			for (const d of all)
				if (textOf(d.noteId, d.rev, d.schema as DbSchema).includes(wanted))
					found.add(d.noteId);
			return found;
		},

		stop() {
			stopped = true;
			unfollow();
			listeners.clear();
		},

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

const DELETED_PAGE = 100;

/** Newest deletion first; of two deleted at once the lower id. */
function newestDeletion(
	a: Pick<DbEntry, "id" | "deletedAt">,
	b: Pick<DbEntry, "id" | "deletedAt">,
): number {
	const by = (b.deletedAt ?? 0) - (a.deletedAt ?? 0);
	return by || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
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
