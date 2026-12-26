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
import {
	memoryNoteCounter,
	memoryNoteNumber,
	memoryRunningNote,
} from "./schema.js";

// The migration of the short numbers by which a note or a summary of a project is named, and of the mark of a note that
// holds the developer's words.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;

const TAG = "0162_memory_note_numbers";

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
const columns = (db: Db, table: string) =>
	db.$client
		.prepare("select name from pragma_table_info(?)")
		.pluck()
		.all(table) as string[];
const numbered = (db: Db) =>
	db.$client
		.prepare("select item_id from memory_note_number order by 1")
		.pluck()
		.all();
const counted = (db: Db) =>
	db.$client.prepare("select last from memory_note_counter").pluck().all();

/** A project with a computer, a session, two notes and a summary of it. */
const written = (db: Db) => {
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
		"insert into memory_running_summary (id, project_id, session_id, device_id, made_by, note_id, sealed, at, updated_at) values ('sum', 'p', 's', 'd', 'computer', 'sum', x'00', 1, 1)",
	);
};

/** As `written`, and each note and summary with a number. */
const seed = (db: Db) => {
	written(db);
	for (const [n, id] of ["a", "b", "sum"].entries())
		run(
			db,
			`insert into memory_note_number (project_id, item_id, number) values ('p', '${id}', ${n + 1})`,
		);
	run(db, "insert into memory_note_counter (project_id, last) values ('p', 3)");
};

describe("the migration of note numbers", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBe(1793500162000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("applies on a database without it, and what can run twice does", () => {
		const db = before();
		expect(columns(db, getTableName(memoryNoteNumber))).toEqual([]);
		expect(columns(db, "memory_running_note")).not.toContain("quoted");
		runMigrations(db);
		const file = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		// SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs the file once
		for (const statement of file.split("--> statement-breakpoint"))
			if (!/ADD COLUMN/.test(statement)) db.$client.exec(statement);
		for (const table of [
			memoryNoteCounter,
			memoryNoteNumber,
			memoryRunningNote,
		])
			expect(columns(db, getTableName(table))).toEqual(
				Object.values(getTableColumns(table)).map((c) => c.name),
			);
	});

	test("takes a note written before it as one without the developer's words", () => {
		const db = before();
		written(db);
		runMigrations(db);
		expect(
			db.$client
				.prepare("select quoted from memory_running_note")
				.pluck()
				.all(),
		).toEqual([0, 0]);
	});

	test("gives a number of a project, and an item of it, once", () => {
		const db = fresh();
		seed(db);
		const add = (item: string, number: number) => () =>
			run(
				db,
				`insert into memory_note_number (project_id, item_id, number) values ('p', '${item}', ${number})`,
			);
		expect(add("c", 1)).toThrow(/UNIQUE/);
		expect(add("a", 9)).toThrow(/UNIQUE/);
	});

	test.each([
		["a note", "delete from memory_running_note where id = 'a'", ["b", "sum"]],
		[
			"a summary",
			"delete from memory_running_summary where id = 'sum'",
			["a", "b"],
		],
		["their session", "delete from memory_session", []],
	])("deleting %s takes its numbers, and counts on", (_, statement, left) => {
		const db = fresh();
		seed(db);
		run(db, statement);
		expect(numbered(db)).toEqual(left);
		expect(counted(db)).toEqual([3]);
	});

	test("deleting their project takes numbers and count", () => {
		const db = fresh();
		seed(db);
		run(db, "delete from memory_project");
		expect(numbered(db)).toEqual([]);
		expect(counted(db)).toEqual([]);
	});
});
