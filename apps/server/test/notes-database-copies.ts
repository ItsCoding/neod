import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbCommand, DbEntry, NotesBackupStatus } from "@neo/shared";
import { afterEach } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { type Db, openDb } from "../src/db/open.js";
import {
	createDatabaseCopies,
	type DatabaseCopiesDeps,
} from "../src/notes/database-copies.js";
import {
	readDatabaseFile,
	readHistoryFile,
} from "../src/notes/database-format.js";
import { createNoteDatabases } from "../src/notes/databases.js";
import { createNotesEvents } from "../src/notes/events.js";
import { createNoteTreeReader } from "../src/notes/readers.js";
import type { NotesRoot } from "../src/notes/storage.js";
import { createNotesStore } from "../src/notes/store.js";

// Notes databases with the writer of their copies: a real database and a real folder.

export const NOW = 1_800_000_000_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

let counter = 0;
export const nid = () => `c${String(++counter).padStart(11, "0")}`;

export const entry = (title: string, more: Partial<DbEntry> = {}): DbEntry => ({
	id: nid(),
	title,
	values: {},
	sort: `m${String(counter).padStart(6, "0")}1`,
	createdAt: 0,
	deletedAt: null,
	pageId: null,
	...more,
});

export function setup(more: Partial<DatabaseCopiesDeps> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "neo-database-copies-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "root");
	mkdirSync(root);
	const clock = { now: NOW };
	const files = new Map<
		string,
		{ name: string; storedName: string; mime?: string }
	>();
	const backup: NotesBackupStatus = {
		lastOk: null,
		lastError: null,
		pending: 0,
	};
	const storage = {
		resolved: { kind: "local", root } as NotesRoot,
		asked: 0,
	};
	const errors: unknown[] = [];

	/** neod on one database file: the store, the databases and the writer of their copies, as after a start. */
	const start = (db: Db) => {
		const store = createNotesStore(db, { clock: () => clock.now });
		const make = () => {
			const copies = createDatabaseCopies({
				db,
				tree: createNoteTreeReader(store),
				files: { lookup: (id) => files.get(id) ?? null },
				deleted: { has: (id) => store.wasDeleted(id) },
				root: async () => {
					storage.asked += 1;
					return storage.resolved;
				},
				backup: { status: () => backup },
				clock: () => clock.now,
				onError: (_what, error) => errors.push(error),
				...more,
			});
			cleanup.push(() => void copies.stop());
			return copies;
		};
		const copies = make();
		const databases = createNoteDatabases({
			db,
			clock: () => clock.now,
			store,
			events: createNotesEvents(),
		});
		cleanup.push(() => databases.stop());
		const create = (title = "Jobs", parentId: string | null = null) =>
			databases.create({ parentId, title, template: "empty" }, "dev").id;
		const apply = (id: string, ...commands: DbCommand[]) =>
			databases.apply(
				{ id, commandId: `command-${++counter}`, commands },
				"dev",
			);
		const add = (id: string, title: string, more?: Partial<DbEntry>) => {
			const made = entry(title, more);
			apply(id, { op: "entry.add", entry: made });
			return made.id;
		};
		const column = (id: string, type: string, name = type) => {
			const def = { id: nid(), name, type };
			apply(id, { op: "column.add", column: def });
			return def.id;
		};
		return { db, store, databases, copies, make, create, apply, add, column };
	};

	const open = (path = ":memory:") => {
		const db = openDb(path);
		runMigrations(db);
		cleanup.push(() => {
			if (db.$client.open) db.$client.close();
		});
		return db;
	};

	const folder = join(root, ".databases");
	const names = () =>
		existsSync(folder) ? readdirSync(folder).sort() : ([] as string[]);
	const path = (id: string) => join(folder, `${id}.json`);
	const historyPath = (id: string) => join(folder, `${id}.history.json.gz`);
	const read = (id: string) => {
		const result = readDatabaseFile(readFileSync(path(id)));
		if (!result.ok) throw new Error(result.reason);
		return result.file;
	};
	const history = (id: string) => {
		const result = readHistoryFile(readFileSync(historyPath(id)));
		if (!result.ok) throw new Error(result.reason);
		return result.file;
	};
	/** What was set aside, as `name -> content`. */
	const aside = (at = root) => {
		const found: Record<string, string> = {};
		const orphaned = join(at, ".orphaned");
		if (!existsSync(orphaned)) return found;
		for (const stamp of readdirSync(orphaned)) {
			const inside = join(orphaned, stamp, ".databases");
			if (!existsSync(inside)) continue;
			for (const name of readdirSync(inside))
				found[name] = readFileSync(join(inside, name), "latin1");
		}
		return found;
	};

	return {
		...start(open()),
		start,
		open,
		dir,
		root,
		folder,
		clock,
		files,
		backup,
		storage,
		errors,
		names,
		path,
		historyPath,
		read,
		history,
		aside,
	};
}
