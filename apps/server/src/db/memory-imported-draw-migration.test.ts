import {
	cpSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { memoryImportedDraw, memoryImportedFact } from "./schema.js";

// The migration of facts drawn from imported notes: which notes were read, and the note each fact came from.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;
const TAG = "0158_memory_imported_draw";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

const open = () => {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	return db;
};
type Db = ReturnType<typeof open>;
const fresh = () => {
	const db = open();
	runMigrations(db);
	return db;
};
/** A database as a release without the tables left it. */
const before = () => {
	const folder = mkdtempSync(join(tmpdir(), "neo-migration-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	cpSync(drizzleDir, folder, { recursive: true });
	const all = journal();
	const at = all.entries.findIndex((e) => e.tag === TAG);
	writeFileSync(
		join(folder, "meta", "_journal.json"),
		JSON.stringify({ ...all, entries: all.entries.slice(0, at) }),
	);
	const db = open();
	migrate(db, { migrationsFolder: folder });
	return db;
};

const run = (db: Db, sql: string) => db.$client.prepare(sql).run();
const ids = (db: Db, sql: string) => db.$client.prepare(sql).pluck().all();
const names = (db: Db, table: string) =>
	ids(db, `select name from pragma_table_info('${table}')`) as string[];
const columns = (table: Parameters<typeof getTableColumns>[0]) =>
	Object.values(getTableColumns(table)).map((c) => c.name);

describe("the migration of facts drawn from imported notes", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBe(1793500158000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
	});

	test("applies on a database without it and twice", () => {
		const db = before();
		expect(names(db, "memory_imported_draw")).toEqual([]);
		runMigrations(db);
		const file = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(names(db, "memory_imported_draw")).toEqual(
			columns(memoryImportedDraw),
		);
		expect(names(db, "memory_imported_fact")).toEqual(
			columns(memoryImportedFact),
		);
	});

	test("a mark goes with its note; the link of a fact goes with the fact, not with the note", () => {
		const db = fresh();
		run(
			db,
			"insert into memory_project (id, name, created_at) values ('p', 'neod', 1)",
		);
		run(
			db,
			"insert into memory_imported (id, project_id, device_id, external_session, import_key, type, sealed, at, created_at) values ('i', 'p', 'd', '', 'k', 'note', x'00', 1, 1)",
		);
		run(
			db,
			"insert into memory_fact (id, project_id, kind, level, state, origin, sealed, hash, happened_at, created_at, updated_at) values ('f', 'p', 'fact', 'guess', 'current', 'import', x'00', 'h', 1, 1, 1)",
		);
		run(db, "insert into memory_imported_draw values ('i', 1)");
		run(db, "insert into memory_imported_fact values ('f', 'i')");
		run(db, "delete from memory_imported where id = 'i'");
		expect(ids(db, "select imported_id from memory_imported_draw")).toEqual([]);
		expect(ids(db, "select fact_id from memory_imported_fact")).toEqual(["f"]);
		run(db, "delete from memory_fact where id = 'f'");
		expect(ids(db, "select fact_id from memory_imported_fact")).toEqual([]);
	});
});
