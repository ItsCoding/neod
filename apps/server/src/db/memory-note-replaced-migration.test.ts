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
import { memoryNoteReplaced } from "./schema.js";

// The migration of which running note took the place of which.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;

const TAG = "0161_memory_note_replaced";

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
/** A database as a release without it left it. */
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
const names = (db: Db) =>
	db.$client
		.prepare("select name from pragma_table_info(?)")
		.pluck()
		.all(getTableName(memoryNoteReplaced)) as string[];
const pairs = (db: Db) =>
	db.$client
		.prepare("select note_id, by_id from memory_note_replaced order by 1")
		.raw()
		.all();
/** A project with a computer, one session and these notes of it, the first one replaced by the second. */
const seed = (db: Db) => {
	run(
		db,
		"insert into memory_project (id, name, created_at) values ('p', 'garden-planner', 1)",
	);
	run(
		db,
		"insert into memory_device (id, name, platform, token_id, created_at) values ('d', 'laptop', 'linux', 't', 1)",
	);
	run(
		db,
		"insert into memory_session (id, project_id, device_id, external_id, started_at, last_at) values ('s', 'p', 'd', 'e', 1, 1)",
	);
	for (const id of ["a", "b"])
		run(
			db,
			`insert into memory_running_note (id, project_id, session_id, device_id, made_by, note_id, kind, sealed, at, created_at) values ('${id}', 'p', 's', 'd', 'computer', '${id}', 'found', x'00', 1, 1)`,
		);
	run(
		db,
		"insert into memory_note_replaced (note_id, by_id) values ('a', 'b')",
	);
};

describe("the migration of replaced notes", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBe(1793500161000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("applies on a database without it and twice", () => {
		const db = before();
		expect(names(db)).toEqual([]);
		runMigrations(db);
		const file = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(names(db)).toEqual(
			Object.values(getTableColumns(memoryNoteReplaced)).map((c) => c.name),
		);
	});

	test("takes several newer notes for one earlier, each once", () => {
		const db = fresh();
		seed(db);
		run(
			db,
			"insert into memory_running_note (id, project_id, session_id, device_id, made_by, note_id, kind, sealed, at, created_at) values ('c', 'p', 's', 'd', 'computer', 'c', 'found', x'00', 1, 1)",
		);
		const add = () =>
			run(
				db,
				"insert into memory_note_replaced (note_id, by_id) values ('a', 'c')",
			);
		add();
		expect(add).toThrow(/UNIQUE/);
		expect(pairs(db)).toHaveLength(2);
	});

	test.each([
		["the newer note", "delete from memory_running_note where id = 'b'"],
		["the older note", "delete from memory_running_note where id = 'a'"],
		["their session", "delete from memory_session"],
		["their project", "delete from memory_project"],
	])("deleting %s takes the pair", (_, statement) => {
		const db = fresh();
		seed(db);
		expect(pairs(db)).toEqual([["a", "b"]]);
		run(db, statement);
		expect(pairs(db)).toEqual([]);
	});
});
