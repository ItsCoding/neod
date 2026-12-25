import { afterEach, describe, expect, test } from "vitest";
import { migrateUpTo } from "../../test/notes-today.js";
import { runMigrations } from "./migrate.js";
import { type Db, openDb } from "./open.js";

const cleanup: Db[] = [];
afterEach(() => {
	for (const db of cleanup.splice(0)) db.$client.close();
});

const TABLES = [
	"note_database",
	"note_entry",
	"note_entry_change",
	"note_database_version",
	"note_database_request",
];

const page = (db: Db, id: string, parent: string | null = null) =>
	db.$client
		.prepare(
			"insert into note (id, parent_id, kind, title, sort, created_at, updated_at) values (?, ?, 'page', 'P', 0, 1, 1)",
		)
		.run(id, parent);
const count = (db: Db, table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get();

describe("migration 0142_notes_databases", () => {
	test("adds the tables, can run again and leaves the notes as they were", () => {
		const db = openDb(":memory:");
		cleanup.push(db);
		migrateUpTo(db, "0141_note_versions");
		page(db, "aaaaaaaaaaaa");
		const before = db.$client.prepare("select * from note").all();
		runMigrations(db);
		runMigrations(db);
		for (const table of TABLES) expect(count(db, table)).toBe(0);
		expect(db.$client.prepare("select * from note").all()).toEqual(before);
		const columns = (table: string) =>
			db.$client
				.prepare(`select name from pragma_table_info('${table}')`)
				.pluck()
				.all();
		// for the housekeeping of values and for "stop keeping" of a version
		expect(columns("note_database")).toContain("orphans");
		expect(columns("note_database_version")).toContain("unnamed_at");
		// for dropping the answers that may hold values of a deleted entry
		expect(columns("note_database_request")).toContain("holds_values");
	});

	test("deleting the database's page takes everything along; an entry's page only lets go", () => {
		const db = openDb(":memory:");
		cleanup.push(db);
		runMigrations(db);
		page(db, "aaaaaaaaaaaa");
		page(db, "bbbbbbbbbbbb", "aaaaaaaaaaaa");
		page(db, "cccccccccccc");
		const run = (query: string) => db.$client.prepare(query).run();
		run(
			"insert into note_database (note_id, schema, schema_at, updated_at) values ('aaaaaaaaaaaa', '{}', 1, 1)",
		);
		for (const [id, pageId] of [
			["e1", "'bbbbbbbbbbbb'"],
			["e2", "'cccccccccccc'"],
			["e3", "null"],
			["e4", "null"],
		])
			run(
				`insert into note_entry (database_id, id, page_id, title, data, sort, created_at, updated_at, bytes) values ('aaaaaaaaaaaa', '${id}', ${pageId}, 't', '{}', 'a', 1, 1, 2)`,
			);
		run(
			"insert into note_entry_change (database_id, entry_id, at, what) values ('aaaaaaaaaaaa', 'e1', 1, '{}')",
		);
		run(
			"insert into note_database_version (id, database_id, at, kept_at, reason, content, sha256, size) values ('v', 'aaaaaaaaaaaa', 1, 1, 'edit', x'00', '', 1)",
		);
		run(
			"insert into note_database_request (database_id, command_id, at, result) values ('aaaaaaaaaaaa', 'c', 1, x'00')",
		);

		run("delete from note where id = 'cccccccccccc'");
		expect(
			db.$client
				.prepare("select page_id from note_entry where id = 'e2'")
				.get(),
		).toEqual({ page_id: null });

		run("delete from note where id = 'aaaaaaaaaaaa'");
		for (const table of TABLES) expect(count(db, table)).toBe(0);
		expect(count(db, "note")).toBe(0);
		expect(db.$client.pragma("foreign_key_check")).toEqual([]);
	});
});
