import { randomInt } from "node:crypto";
import {
	NeoError,
	NOTES_LIMITS,
	type NoteKind,
	type NoteNode,
	NoteTags,
	NoteTitle,
	normaliseTag,
} from "@neo/shared";
import {
	and,
	asc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	ne,
	sql,
} from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	note,
	noteDatabase,
	noteDeleted,
	noteEntry,
	noteSnapshot,
	noteTag,
	noteUpdate,
	noteView,
	setting,
} from "../db/schema.js";
import { databasesInCopies } from "./database-copy-names.js";
import { namedInCopies } from "./version-copy-names.js";

/** Folders inside folders: a note at the top level is level 1. */
export const MAX_DEPTH = 32;
/** The most words one search takes into account. */
const MAX_TERMS = 8;
const MAX_RESULTS = 200;
/** The setting that holds the last width choice; a new page starts with it. */
const FULL_WIDTH_KEY = "notes.fullWidth";
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

const fail = (code: NeoError["code"], message: string): never => {
	throw new NeoError(code, message);
};

const newNoteId = (): string => {
	let id = "";
	for (let i = 0; i < 12; i += 1) id += ID_ALPHABET[randomInt(36)];
	return id;
};

export interface NotesStoreOptions {
	clock?: () => number;
	/** Tests only. */
	newId?: () => string;
}

/** The persisted state of a page's Yjs document: the snapshot (if any) and the updates accepted after it. */
export interface NoteDocState {
	snapshot: Uint8Array | null;
	/** The newest update the snapshot contains (0 without a snapshot). */
	upToSeq: number;
	updates: { seq: number; bytes: Uint8Array }[];
}

export interface NotesStore {
	/** Every folder and page, trashed ones included, in sibling order. */
	tree(): NoteNode[];
	get(id: string): NoteNode | undefined;
	create(input: {
		parentId: string | null;
		kind: NoteKind;
		title: string;
	}): NoteNode;
	rename(id: string, title: string): NoteNode;
	/** Puts the note (with its subtree) under a folder (null: top level) at `index` among the siblings; past the end is last. */
	move(id: string, parentId: string | null, index: number): NoteNode;
	/** Trashes the note and what is under it. Returns the ids that were trashed now. */
	trash(id: string): string[];
	/** Brings the note back with what was trashed together with it. Returns the ids restored. */
	restore(id: string): string[];
	/** Removes a trashed note for good, with its subtree, tags, updates and snapshot. Returns the ids removed. */
	deleteForever(id: string): string[];
	/** Whether this id was removed by `deleteForever` (and the record is still kept). */
	wasDeleted(id: string): boolean;
	/** Forgets the deletions older than `before` (epoch ms); returns how many. */
	pruneDeleted(before: number): number;
	setTags(id: string, tags: string[]): NoteNode;
	/** Sets one page's width and remembers it for new pages. The note itself (and its date) is not touched. */
	setWidth(id: string, fullWidth: boolean): NoteNode;
	/** Words that must all be found in the title, the tags or the text; `tag` narrows to notes that have it. Trash is left out. */
	search(
		query: string,
		tag?: string,
		/** Further notes that hold a word, beside title, tags and text. */
		alsoHolds?: (term: string) => ReadonlySet<string> | undefined,
	): NoteNode[];
	/** A page below a database, for one of its entries (`create` only puts notes into folders). */
	createEntryPage(databaseId: string, title: string): NoteNode;
	/**
	 * As `createEntryPage` for many new pages at once, each with its content already in its stored form. Returns their ids.
	 * For a new list of up to a thousand: a few statements a page, so that the transaction around it stays short.
	 */
	createEntryPages(
		databaseId: string,
		pages: readonly { title: string; bytes: Uint8Array; text: string }[],
	): string[];
	/** Appends one Yjs update; refuses one longer than `maxBytes`. Returns its seq, which only grows per note. */
	appendUpdate(id: string, bytes: Uint8Array, maxBytes?: number): number;
	loadDoc(id: string): NoteDocState;
	/** Replaces the updates up to `upToSeq` with the snapshot and stores the text for the search, in one transaction. */
	saveSnapshot(
		id: string,
		bytes: Uint8Array,
		upToSeq: number,
		plainText: string,
	): void;
	/**
	 * Stores the text for the search alone, without a snapshot (the page is indexed while its updates still wait to be folded).
	 * A page that is gone is left alone: this runs from a timer.
	 */
	setPlainText(id: string, plainText: string): void;
	/**
	 * The pages (trashed ones included) that still hold updates not folded into a snapshot, at most `limit`, by id. Before P-114 their
	 * text for the search was only stored when a snapshot was taken, so it may be missing or old; folding a page empties this list
	 * of it.
	 */
	pagesWithUnfoldedUpdates(limit: number): string[];
}

type Row = typeof note.$inferSelect;

export function createNotesStore(
	db: Db,
	options: NotesStoreOptions = {},
): NotesStore {
	const clock = options.clock ?? Date.now;
	const newId = options.newId ?? newNoteId;
	type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
	/** A query runner: the database or a transaction of it. */
	type Q = Db | Tx;

	const toNode = (
		row: Row,
		tags: string[],
		fullWidth: boolean,
		database: boolean,
		entryOf: string | undefined,
	): NoteNode => ({
		id: row.id,
		parentId: row.parentId,
		kind: row.kind,
		title: row.title,
		sort: row.sort,
		tags,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		trashedAt: row.trashedAt,
		fullWidth,
		...(database ? { database: true as const } : {}),
		// Only while the page is where the entry's page belongs: moved elsewhere it is a page like any other.
		...(entryOf !== undefined && entryOf === row.parentId ? { entryOf } : {}),
	});

	const widthOf = (q: Q, id: string): boolean =>
		q.select().from(noteView).where(eq(noteView.noteId, id)).get()?.fullWidth ??
		false;

	const entryOfPage = (q: Q, id: string): string | undefined =>
		q
			.select({ databaseId: noteEntry.databaseId })
			.from(noteEntry)
			.where(eq(noteEntry.pageId, id))
			.get()?.databaseId;

	const isDatabase = (q: Q, id: string): boolean =>
		q
			.select({ id: noteDatabase.noteId })
			.from(noteDatabase)
			.where(eq(noteDatabase.noteId, id))
			.get() !== undefined;

	/** The row with everything that lies in other tables. */
	const fullNode = (q: Q, row: Row): NoteNode =>
		toNode(
			row,
			tagsOf(q, row.id),
			widthOf(q, row.id),
			isDatabase(q, row.id),
			entryOfPage(q, row.id),
		);

	const tagsOf = (q: Q, id: string): string[] =>
		q
			.select({ tag: noteTag.tag })
			.from(noteTag)
			.where(eq(noteTag.noteId, id))
			.orderBy(asc(noteTag.tag))
			.all()
			.map((r) => r.tag);

	const nodeOf = (q: Q, id: string): NoteNode => {
		const row = q.select().from(note).where(eq(note.id, id)).get();
		if (!row) return fail("NOT_FOUND", "No such note");
		return fullNode(q, row);
	};

	/** The text as the search reads it: cut to the limit, lower case. */
	const searchText = (text: string): string =>
		text.slice(0, NOTES_LIMITS.maxSearchTextChars).toLowerCase();

	const anyRow = (q: Q, id: string): Row =>
		q.select().from(note).where(eq(note.id, id)).get() ??
		fail("NOT_FOUND", "No such note");

	/** The note, unless it is missing or in the trash. */
	const liveRow = (q: Q, id: string): Row => {
		const row = anyRow(q, id);
		return row.trashedAt === null ? row : fail("NOT_FOUND", "No such note");
	};

	/** Levels from the top down to this note (a top-level note is 1). */
	const depthOf = (q: Q, id: string): number => {
		const row = q.get<{ d: number | null }>(sql`
			with recursive up(id, parent_id, d) as (
				select id, parent_id, 1 from note where id = ${id}
				union all
				select n.id, n.parent_id, up.d + 1 from note n join up on n.id = up.parent_id where up.d < 100
			)
			select max(d) as d from up`);
		return row?.d ?? 0;
	};

	/** Levels of the subtree under this note, itself included. */
	const heightOf = (q: Q, id: string): number => {
		const row = q.get<{ d: number | null }>(sql`
			with recursive sub(id, d) as (
				select id, 1 from note where id = ${id}
				union all
				select n.id, sub.d + 1 from note n join sub on n.parent_id = sub.id where sub.d < 100
			)
			select max(d) as d from sub`);
		return row?.d ?? 0;
	};

	/** The ids of the subtree, the note itself first; `through` limits the walk to notes whose trash time it accepts. */
	const subtree = (
		q: Q,
		id: string,
		through: "all" | "live" | number,
	): string[] => {
		const filter =
			through === "all"
				? sql``
				: through === "live"
					? sql`and n.trashed_at is null`
					: sql`and n.trashed_at = ${through}`;
		return q
			.all<{ id: string }>(sql`
				with recursive sub(id, d) as (
					select id, 1 from note where id = ${id}
					union all
					select n.id, sub.d + 1 from note n join sub on n.parent_id = sub.id where sub.d < 100 ${filter}
				)
				select id from sub order by d`)
			.map((r) => r.id);
	};

	const siblings = (q: Q, parentId: string | null) =>
		q
			.select()
			.from(note)
			.where(
				and(
					parentId === null
						? isNull(note.parentId)
						: eq(note.parentId, parentId),
					isNull(note.trashedAt),
				),
			)
			.orderBy(asc(note.sort), asc(note.createdAt), asc(note.id));

	const nextSort = (q: Q, parentId: string | null): number => {
		const last = siblings(q, parentId).all().at(-1);
		return last ? last.sort + 1 : 0;
	};

	const chunks = <T>(items: T[], size = 400): T[][] => {
		const out: T[][] = [];
		for (let i = 0; i < items.length; i += size)
			out.push(items.slice(i, i + size));
		return out;
	};

	const validTitle = (title: string): string => {
		const parsed = NoteTitle.safeParse(title);
		if (!parsed.success)
			return fail("INVALID", parsed.error.issues[0]?.message ?? "Bad title");
		return parsed.data;
	};

	/** The folder a note is put under: it must exist, not be in the trash and be a folder. */
	const folderRow = (q: Q, id: string): Row => {
		const parent = liveRow(q, id);
		if (parent.kind !== "folder")
			return fail("INVALID", "Notes can only be put into a folder");
		return parent;
	};

	const allNodes = (): NoteNode[] => {
		const rows = db
			.select()
			.from(note)
			.orderBy(asc(note.sort), asc(note.createdAt), asc(note.id))
			.all();
		const byNote = new Map<string, string[]>();
		for (const t of db.select().from(noteTag).orderBy(asc(noteTag.tag)).all()) {
			const list = byNote.get(t.noteId);
			if (list) list.push(t.tag);
			else byNote.set(t.noteId, [t.tag]);
		}
		const wide = new Set(
			db
				.select()
				.from(noteView)
				.where(eq(noteView.fullWidth, true))
				.all()
				.map((v) => v.noteId),
		);
		const databases = new Set(
			db
				.select({ id: noteDatabase.noteId })
				.from(noteDatabase)
				.all()
				.map((d) => d.id),
		);
		const entries = new Map(
			db
				.select({ pageId: noteEntry.pageId, databaseId: noteEntry.databaseId })
				.from(noteEntry)
				.where(isNotNull(noteEntry.pageId))
				.all()
				.map((e) => [e.pageId, e.databaseId]),
		);
		return rows.map((row) =>
			toNode(
				row,
				byNote.get(row.id) ?? [],
				wide.has(row.id),
				databases.has(row.id),
				entries.get(row.id),
			),
		);
	};

	return {
		tree: allNodes,

		get(id) {
			const row = db.select().from(note).where(eq(note.id, id)).get();
			return row ? fullNode(db, row) : undefined;
		},

		create(input) {
			const title = validTitle(input.title);
			return db.transaction((tx) => {
				if (input.parentId !== null) {
					folderRow(tx, input.parentId);
					if (depthOf(tx, input.parentId) + 1 > MAX_DEPTH)
						fail("INVALID", "Folders are nested too deeply");
				}
				const now = clock();
				const id = newId();
				tx.insert(note)
					.values({
						id,
						parentId: input.parentId,
						kind: input.kind,
						title,
						sort: nextSort(tx, input.parentId),
						createdAt: now,
						updatedAt: now,
					})
					.run();
				const last = tx
					.select()
					.from(setting)
					.where(eq(setting.key, FULL_WIDTH_KEY))
					.get();
				if (input.kind === "page" && last?.value === true)
					tx.insert(noteView).values({ noteId: id, fullWidth: true }).run();
				return nodeOf(tx, id);
			});
		},

		createEntryPages(databaseId, pages) {
			const insertNote = db.$client.prepare(
				`insert into note (id, parent_id, kind, title, sort, created_at, updated_at, plain_text)
					values (?, ?, 'page', ?, ?, ?, ?, ?)`,
			);
			// As if its one update had been folded into the snapshot.
			const insertSnapshot = db.$client.prepare(
				"insert into note_snapshot (note_id, bytes, up_to_seq) values (?, ?, 1)",
			);
			return db.transaction((tx) => {
				liveRow(tx, databaseId);
				const now = clock();
				const first =
					tx.get<{ s: number }>(
						sql`select coalesce(max(sort) + 1, 0) as s from note where parent_id = ${databaseId} and trashed_at is null`,
					)?.s ?? 0;
				return pages.map((page, i) => {
					const id = newId();
					insertNote.run(
						id,
						databaseId,
						validTitle(page.title),
						first + i,
						now,
						now,
						searchText(page.text),
					);
					insertSnapshot.run(id, Buffer.from(page.bytes));
					return id;
				});
			});
		},

		createEntryPage(databaseId, title) {
			const clean = validTitle(title);
			return db.transaction((tx) => {
				liveRow(tx, databaseId);
				const now = clock();
				const id = newId();
				tx.insert(note)
					.values({
						id,
						parentId: databaseId,
						kind: "page",
						title: clean,
						// Asked of the table: reading all the pages before for each of 1,000 new ones takes seconds.
						sort:
							tx.get<{ s: number }>(
								sql`select coalesce(max(sort) + 1, 0) as s from note where parent_id = ${databaseId} and trashed_at is null`,
							)?.s ?? 0,
						createdAt: now,
						updatedAt: now,
					})
					.run();
				return nodeOf(tx, id);
			});
		},

		rename(id, title) {
			const clean = validTitle(title);
			return db.transaction((tx) => {
				liveRow(tx, id);
				tx.update(note)
					.set({ title: clean, updatedAt: clock() })
					.where(eq(note.id, id))
					.run();
				return nodeOf(tx, id);
			});
		},

		move(id, parentId, index) {
			return db.transaction((tx) => {
				liveRow(tx, id);
				let base = 0;
				if (parentId !== null) {
					folderRow(tx, parentId);
					// Into itself or into something below itself.
					if (subtree(tx, id, "all").includes(parentId))
						fail("INVALID", "A folder cannot be moved into itself");
					base = depthOf(tx, parentId);
				}
				if (base + heightOf(tx, id) > MAX_DEPTH)
					fail("INVALID", "Folders are nested too deeply");
				const others = siblings(tx, parentId)
					.all()
					.filter((row) => row.id !== id);
				const at = Math.min(Math.max(0, index), others.length);
				const order = [...others.map((row) => row.id)];
				order.splice(at, 0, id);
				tx.update(note)
					.set({ parentId, sort: at, updatedAt: clock() })
					.where(eq(note.id, id))
					.run();
				for (const [position, noteId] of order.entries()) {
					if (noteId === id) continue;
					tx.update(note)
						.set({ sort: position })
						.where(and(eq(note.id, noteId), ne(note.sort, position)))
						.run();
				}
				return nodeOf(tx, id);
			});
		},

		trash(id) {
			return db.transaction((tx) => {
				const row = anyRow(tx, id);
				if (row.trashedAt !== null)
					return fail("CONFLICT", "Already in the trash");
				const ids = subtree(tx, id, "live");
				const now = clock();
				for (const part of chunks(ids))
					tx.update(note)
						.set({ trashedAt: now })
						.where(and(inArray(note.id, part), isNull(note.trashedAt)))
						.run();
				return ids;
			});
		},

		restore(id) {
			return db.transaction((tx) => {
				const row = anyRow(tx, id);
				const trashedAt = row.trashedAt;
				if (trashedAt === null) return fail("CONFLICT", "Not in the trash");
				let parentId = row.parentId;
				if (parentId !== null) {
					const parent = anyRow(tx, parentId);
					// Its folder is still in the trash: it comes back at the top level.
					if (parent.trashedAt !== null) parentId = null;
					// The page of an entry that is gone: under its database nobody would find it.
					else if (
						parent.kind === "page" &&
						!tx
							.select({ id: noteEntry.id })
							.from(noteEntry)
							.where(eq(noteEntry.pageId, id))
							.get()
					)
						parentId = null;
				}
				const ids = subtree(tx, id, trashedAt);
				for (const part of chunks(ids))
					tx.update(note)
						.set({ trashedAt: null })
						.where(inArray(note.id, part))
						.run();
				tx.update(note)
					.set({
						parentId,
						sort: nextSortExcluding(tx, parentId, id),
						updatedAt: clock(),
					})
					.where(eq(note.id, id))
					.run();
				return ids;
			});
		},

		deleteForever(id) {
			return db.transaction((tx) => {
				const row = anyRow(tx, id);
				if (row.trashedAt === null)
					return fail("CONFLICT", "Move it to the trash first");
				const ids = subtree(tx, id, "all");
				// Recorded in the same transaction: the JSON backup of an id may be deleted only if this row exists.
				for (const gone of ids)
					tx.insert(noteDeleted)
						.values({ id: gone, deletedAt: clock() })
						.onConflictDoUpdate({
							target: noteDeleted.id,
							set: { deletedAt: clock() },
						})
						.run();
				// The foreign keys take the descendants, tags, updates and snapshot along.
				tx.delete(note).where(eq(note.id, id)).run();
				return ids;
			});
		},

		wasDeleted(id) {
			return (
				db
					.select({ id: noteDeleted.id })
					.from(noteDeleted)
					.where(eq(noteDeleted.id, id))
					.get() !== undefined
			);
		},

		pruneDeleted(before) {
			// Not a page whose versions, or a database whose copy, a storage still has (a share that has been away).
			const listed = new Set([
				...namedInCopies(db).pages,
				...databasesInCopies(db),
			]);
			const forgotten = db
				.select({ id: noteDeleted.id })
				.from(noteDeleted)
				.where(lt(noteDeleted.deletedAt, before))
				.all()
				.map((row) => row.id)
				.filter((id) => !listed.has(id));
			for (let i = 0; i < forgotten.length; i += 400)
				db.delete(noteDeleted)
					.where(inArray(noteDeleted.id, forgotten.slice(i, i + 400)))
					.run();
			return forgotten.length;
		},

		setTags(id, tags) {
			const parsed = NoteTags.safeParse(tags);
			if (!parsed.success)
				return fail("INVALID", parsed.error.issues[0]?.message ?? "Bad tags");
			return db.transaction((tx) => {
				liveRow(tx, id);
				tx.delete(noteTag).where(eq(noteTag.noteId, id)).run();
				for (const tag of parsed.data)
					tx.insert(noteTag).values({ noteId: id, tag }).run();
				tx.update(note)
					.set({ updatedAt: clock() })
					.where(eq(note.id, id))
					.run();
				return nodeOf(tx, id);
			});
		},

		setWidth(id, fullWidth) {
			return db.transaction((tx) => {
				if (liveRow(tx, id).kind !== "page")
					return fail("INVALID", "Only a page has a width");
				tx.insert(noteView)
					.values({ noteId: id, fullWidth })
					.onConflictDoUpdate({ target: noteView.noteId, set: { fullWidth } })
					.run();
				const now = clock();
				tx.insert(setting)
					.values({ key: FULL_WIDTH_KEY, value: fullWidth, updatedAt: now })
					.onConflictDoUpdate({
						target: setting.key,
						set: { value: fullWidth, updatedAt: now },
					})
					.run();
				return nodeOf(tx, id);
			});
		},

		search(query, tag, alsoHolds) {
			const terms = [
				...new Set(query.toLowerCase().split(/\s+/).filter(Boolean)),
			].slice(0, MAX_TERMS);
			const wanted = tag === undefined ? undefined : normaliseTag(tag);
			if (terms.length === 0 && wanted === undefined) return [];
			const live = allNodes().filter((n) => n.trashedAt === null);
			// The text lives in SQL (lowercased); `instr` compares literally, so `%` and `_` mean themselves.
			const inText = terms.map(
				(term) =>
					new Set([
						...db
							.all<{ id: string }>(
								sql`select id from note where trashed_at is null and instr(plain_text, ${term}) > 0`,
							)
							.map((r) => r.id),
						...(alsoHolds?.(term) ?? []),
					]),
			);
			const hits: { node: NoteNode; inTitle: number }[] = [];
			for (const node of live) {
				if (wanted !== undefined && !node.tags.includes(wanted)) continue;
				const title = node.title.toLowerCase();
				let inTitle = 0;
				let all = true;
				for (const [i, term] of terms.entries()) {
					const titleHit = title.includes(term);
					if (titleHit) inTitle += 1;
					if (
						!titleHit &&
						!node.tags.some((t) => t.includes(term)) &&
						!inText[i]?.has(node.id)
					) {
						all = false;
						break;
					}
				}
				if (all) hits.push({ node, inTitle });
			}
			hits.sort(
				(a, b) =>
					b.inTitle - a.inTitle ||
					b.node.updatedAt - a.node.updatedAt ||
					a.node.id.localeCompare(b.node.id),
			);
			return hits.slice(0, MAX_RESULTS).map((h) => h.node);
		},

		appendUpdate(id, bytes, maxBytes) {
			if (bytes.byteLength === 0) fail("INVALID", "Empty update");
			if (maxBytes !== undefined && bytes.byteLength > maxBytes)
				fail("INVALID", "Update too large");
			return db.transaction((tx) => {
				anyRow(tx, id);
				const seq = lastSeq(tx, id) + 1;
				tx.insert(noteUpdate)
					.values({ noteId: id, seq, bytes: Buffer.from(bytes) })
					.run();
				tx.update(note)
					.set({ updatedAt: clock() })
					.where(eq(note.id, id))
					.run();
				return seq;
			});
		},

		loadDoc(id) {
			return db.transaction((tx) => {
				anyRow(tx, id);
				const snap = tx
					.select()
					.from(noteSnapshot)
					.where(eq(noteSnapshot.noteId, id))
					.get();
				const upToSeq = snap?.upToSeq ?? 0;
				const updates = tx
					.select({ seq: noteUpdate.seq, bytes: noteUpdate.bytes })
					.from(noteUpdate)
					.where(eq(noteUpdate.noteId, id))
					.orderBy(asc(noteUpdate.seq))
					.all()
					.filter((u) => u.seq > upToSeq);
				return { snapshot: snap?.bytes ?? null, upToSeq, updates };
			});
		},

		setPlainText(id, plainText) {
			db.update(note)
				.set({ plainText: searchText(plainText) })
				.where(eq(note.id, id))
				.run();
		},

		pagesWithUnfoldedUpdates(limit) {
			return db
				.all<{ id: string }>(
					sql`select n.id as id from note n
						where n.kind = 'page'
						and exists (
							select 1 from note_update u
							where u.note_id = n.id
							and u.seq > coalesce((select s.up_to_seq from note_snapshot s where s.note_id = n.id), 0)
						)
						order by n.id limit ${Math.max(0, Math.floor(limit))}`,
				)
				.map((r) => r.id);
		},

		saveSnapshot(id, bytes, upToSeq, plainText) {
			db.transaction((tx) => {
				anyRow(tx, id);
				const current =
					tx
						.select({ upToSeq: noteSnapshot.upToSeq })
						.from(noteSnapshot)
						.where(eq(noteSnapshot.noteId, id))
						.get()?.upToSeq ?? 0;
				if (
					!Number.isInteger(upToSeq) ||
					upToSeq < current ||
					upToSeq > lastSeq(tx, id)
				)
					fail("INVALID", "The snapshot does not fit the updates");
				const body = Buffer.from(bytes);
				tx.insert(noteSnapshot)
					.values({ noteId: id, bytes: body, upToSeq })
					.onConflictDoUpdate({
						target: noteSnapshot.noteId,
						set: { bytes: body, upToSeq },
					})
					.run();
				tx.delete(noteUpdate)
					.where(and(eq(noteUpdate.noteId, id), lte(noteUpdate.seq, upToSeq)))
					.run();
				tx.update(note)
					.set({
						plainText: searchText(plainText),
					})
					.where(eq(note.id, id))
					.run();
			});
		},
	};

	/** The newest seq handed out for a note: an update's, or the snapshot's when the updates were folded into it. */
	function lastSeq(q: Q, id: string): number {
		const update = q.get<{ s: number | null }>(
			sql`select max(seq) as s from note_update where note_id = ${id}`,
		)?.s;
		const snapshot = q.get<{ s: number | null }>(
			sql`select up_to_seq as s from note_snapshot where note_id = ${id}`,
		)?.s;
		return Math.max(update ?? 0, snapshot ?? 0);
	}

	/** The next sort after the live siblings, not counting the note itself (it is being put back). */
	function nextSortExcluding(
		q: Q,
		parentId: string | null,
		self: string,
	): number {
		const last = siblings(q, parentId)
			.all()
			.filter((row) => row.id !== self)
			.at(-1);
		return last ? last.sort + 1 : 0;
	}
}
