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
import { getTableColumns, getTableName } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { memoryNoteCall, memoryNotePause } from "./schema.js";

// The migration of what computers say of their running notes: numbers and fixed words, no text of a conversation.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;
const TAG = "0155_memory_note_status";
const TABLES = [memoryNoteCall, memoryNotePause];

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
/** A database as a release without them left it. */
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
const count = (db: Db, table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get();
const names = (db: Db, table: string) =>
	db.$client
		.prepare("select name from pragma_table_info(?)")
		.pluck()
		.all(table) as string[];

/** A project and a computer with a call and a pause, and a pause of no project. */
const seed = (db: Db, id: string) => {
	run(
		db,
		`insert into memory_project (id, name, created_at) values ('p-${id}', 'neod', 1)`,
	);
	run(
		db,
		`insert into memory_device (id, name, platform, token_id, created_at) values ('d-${id}', 'laptop', 'linux', 't-${id}', 1)`,
	);
	run(
		db,
		`insert into memory_note_call (device_id, id, project_id, at, input_tokens, output_tokens, plan) values ('d-${id}', 'c', 'p-${id}', 1, 1, 1, 1)`,
	);
	run(
		db,
		`insert into memory_note_pause (device_id, id, project_id, why, since) values ('d-${id}', 'a', 'p-${id}', 'plan', 1)`,
	);
	run(
		db,
		`insert into memory_note_pause (device_id, id, why, since) values ('d-${id}', 'b', 'away', 1)`,
	);
};

describe("the migration of what computers say of their notes", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBe(1793500155000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("applies on a database of notes without it and twice", () => {
		const db = before();
		expect(names(db, "memory_note_call")).toEqual([]);
		runMigrations(db);
		const file = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		for (const table of TABLES)
			expect(names(db, getTableName(table)), getTableName(table)).toEqual(
				Object.values(getTableColumns(table)).map((c) => c.name),
			);
	});

	test.each([
		["its computer", "delete from memory_device where id = 'd-a'", 1, 2],
		// the pause that is of the computer as a whole stays
		["its project", "delete from memory_project where id = 'p-a'", 1, 3],
	])("deleting %s removes its numbers", (_, statement, calls, pauses) => {
		const db = fresh();
		for (const id of ["a", "b"]) seed(db, id);
		run(db, statement);
		expect(count(db, "memory_note_call")).toBe(calls);
		expect(count(db, "memory_note_pause")).toBe(pauses);
	});
});
