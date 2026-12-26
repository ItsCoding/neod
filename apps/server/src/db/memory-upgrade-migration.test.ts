import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { migrateUpTo } from "../../test/notes-today.js";
import { type Db, openDb } from "./open.js";

// An installation of neod before Memory (its last migration is 0144) is upgraded to the one with it: what it holds stays
// as it is, Memory's tables come empty, and the database is the same as a new one's.

const cleanup: Db[] = [];
afterEach(() => {
	for (const db of cleanup.splice(0)) db.$client.close();
});
const open = () => {
	const db = openDb(":memory:");
	cleanup.push(db);
	return db;
};

/** Every table and index with the SQL that made it, by name. */
const shape = (db: Db) =>
	db.$client
		.prepare(
			"select type, name, sql from sqlite_master where name not like 'sqlite_%' order by type, name",
		)
		.all() as { type: string; name: string; sql: string | null }[];
const rows = (db: Db, table: string) =>
	db.$client.prepare(`select * from "${table}"`).all();

const LAST = "0158_memory_imported_draw";
const BEFORE = [
	"insert into setting (key, value, updated_at) values ('k', '\"kept\"', 1)",
	"insert into note (id, parent_id, kind, title, sort, plain_text, created_at, updated_at) values ('f', null, 'folder', 'House', 0, '', 1, 1)",
	"insert into note (id, parent_id, kind, title, sort, plain_text, created_at, updated_at) values ('n', 'f', 'page', 'Garden', 0, 'the beds', 2, 3)",
	"insert into note_mention (note_id, kind, ref, snippet) values ('n', 'page', 'f', 'see House')",
	"insert into note_mention_page (note_id, seq) values ('n', 1)",
	"insert into schedule_item (kind, key, at, payload) values ('k', 'a', 1, '{}')",
];
const TOUCHED = [
	"setting",
	"note",
	"note_mention",
	"note_mention_page",
	"schedule_item",
];

const journal = () =>
	(
		JSON.parse(
			readFileSync(
				new URL("../../drizzle/meta/_journal.json", import.meta.url),
				"utf8",
			),
		) as { entries: { idx: number; tag: string; when: number }[] }
	).entries;

describe("the migrations of Memory, after those of the new Notes", () => {
	test("stand in the journal in number order", () => {
		const entries = journal();
		expect(entries.map((e) => e.idx)).toEqual(entries.map((_, i) => i));
		expect(entries.map((e) => e.tag)).toEqual(
			entries.map((e) => e.tag).toSorted(),
		);
		expect(entries.map((e) => e.when)).toEqual(
			entries.map((e) => e.when).toSorted((a, b) => a - b),
		);
		const tags = entries.map((e) => e.tag);
		const last = tags.indexOf(LAST);
		expect(tags.slice(last - 10, last + 1)).toEqual([
			"0143_schedule",
			"0144_note_mentions",
			"0150_memory",
			"0151_memory_facts",
			"0152_memory_activity",
			"0153_memory_agent_file",
			"0154_memory_notes",
			"0155_memory_note_status",
			"0156_memory_pages",
			"0157_memory_imported",
			"0158_memory_imported_draw",
		]);
	});

	test("upgrade an installation with data in it", () => {
		const db = open();
		migrateUpTo(db, "0144_note_mentions");
		for (const sql of BEFORE) db.$client.prepare(sql).run();
		const kept = TOUCHED.map((table) => [table, rows(db, table)]);
		const had = new Set(shape(db).map((o) => o.name));

		migrateUpTo(db, LAST);
		migrateUpTo(db, LAST);

		expect(TOUCHED.map((table) => [table, rows(db, table)])).toEqual(kept);
		expect(db.$client.pragma("foreign_key_check")).toEqual([]);
		const added = shape(db).filter(
			(o) => o.type === "table" && !had.has(o.name),
		);
		expect(added.length).toBeGreaterThan(20);
		for (const { name } of added) {
			expect(name).toMatch(/^memory_/);
			expect(rows(db, name), name).toEqual([]);
		}
		const fresh = open();
		migrateUpTo(fresh, LAST);
		expect(shape(db)).toEqual(shape(fresh));
	});
});
