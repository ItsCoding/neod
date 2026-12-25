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
import { memoryRunningNote, memoryRunningSummary } from "./schema.js";

// The migration of Memory's running notes: the notes and the summary of a session. No word of either stands in a column:
// it is all sealed. (`memory_note` is another thing, the owner's own note on the timeline.)
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;

const TABLES = [memoryRunningNote, memoryRunningSummary];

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
const beforeNotes = () => {
	const folder = mkdtempSync(join(tmpdir(), "neo-migration-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	cpSync(drizzleDir, folder, { recursive: true });
	const all = journal();
	const at = all.entries.findIndex((e) => e.tag === "0154_memory_notes");
	writeFileSync(
		join(folder, "meta", "_journal.json"),
		JSON.stringify({ ...all, entries: all.entries.slice(0, at) }),
	);
	const db = open();
	migrate(db, { migrationsFolder: folder });
	return db;
};

const run = (db: Db, sql: string, ...values: unknown[]) =>
	db.$client.prepare(sql).run(...values);
const count = (db: Db, table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get();
const names = (db: Db, table: string) =>
	db.$client
		.prepare("select name from pragma_table_info(?)")
		.pluck()
		.all(table) as string[];
/** A project with a computer and one session of it. */
const session = (db: Db, id: string) => {
	run(
		db,
		"insert into memory_project (id, name, created_at) values (?, 'neod', 1)",
		`p-${id}`,
	);
	run(
		db,
		"insert into memory_device (id, name, platform, token_id, created_at) values (?, 'laptop', 'linux', ?, 1)",
		`d-${id}`,
		`t-${id}`,
	);
	run(
		db,
		"insert into memory_session (id, project_id, device_id, external_id, started_at, last_at) values (?, ?, ?, 'e', 1, 1)",
		`s-${id}`,
		`p-${id}`,
		`d-${id}`,
	);
};
const note = (db: Db, id: string, of: string, noteId = id) =>
	run(
		db,
		"insert into memory_running_note (id, project_id, session_id, device_id, made_by, note_id, kind, sealed, at, created_at) values (?, ?, ?, ?, 'computer', ?, 'found', x'00', 1, 1)",
		id,
		`p-${of}`,
		`s-${of}`,
		`d-${of}`,
		noteId,
	);
const summary = (db: Db, id: string, of: string) =>
	run(
		db,
		"insert into memory_running_summary (id, project_id, session_id, device_id, made_by, note_id, sealed, at, updated_at) values (?, ?, ?, ?, 'computer', ?, x'00', 1, 1)",
		id,
		`p-${of}`,
		`s-${of}`,
		`d-${of}`,
		id,
	);

describe("the migration of Memory's running notes", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0154_memory_notes");
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBe(1793500154000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("applies on a database of Memory without notes and twice", () => {
		const db = beforeNotes();
		expect(names(db, "memory_running_note")).toEqual([]);
		session(db, "a");
		runMigrations(db);
		const file = readFileSync(
			join(drizzleDir, "0154_memory_notes.sql"),
			"utf8",
		);
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		for (const table of TABLES)
			expect(names(db, getTableName(table)), getTableName(table)).toEqual(
				Object.values(getTableColumns(table)).map((c) => c.name),
			);
		expect(count(db, "memory_session")).toBe(1);
	});

	test("no table has a plain text column for a note", () => {
		const db = fresh();
		for (const table of TABLES) {
			for (const name of names(db, getTableName(table)))
				expect(name, getTableName(table)).not.toMatch(
					/^(text|title|content|body|files?|asked|done|learned|next)$/,
				);
			expect(names(db, getTableName(table))).toContain("sealed");
		}
	});

	test("takes one note for each subagent of a session, and any number without one", () => {
		const db = fresh();
		session(db, "a");
		session(db, "b");
		for (const id of ["n1", "n2"]) note(db, id, "a");
		const of = (id: string, agent: string) =>
			run(
				db,
				"update memory_running_note set agent = ? where id = ?",
				agent,
				id,
			);
		of("n1", "agent-1");
		expect(() => of("n2", "agent-1")).toThrow(/UNIQUE/);
		note(db, "n3", "b");
		of("n3", "agent-1");
	});

	test("takes a computer's note id once, and one summary for a session", () => {
		const db = fresh();
		session(db, "a");
		session(db, "b");
		note(db, "n1", "a", "made");
		// the same id from another computer is another note
		note(db, "n2", "b", "made");
		expect(() => note(db, "n3", "a", "made")).toThrow(/UNIQUE/);
		summary(db, "m1", "a");
		expect(() => summary(db, "m2", "a")).toThrow(/UNIQUE/);
	});

	test.each([
		["its session", "delete from memory_session where id = 's-a'"],
		["its project", "delete from memory_project where id = 'p-a'"],
	])("deleting %s removes notes and summary", (_, statement) => {
		const db = fresh();
		for (const id of ["a", "b"]) {
			session(db, id);
			note(db, `n-${id}`, id);
			summary(db, `m-${id}`, id);
		}
		run(db, statement);
		for (const table of ["memory_running_note", "memory_running_summary"])
			expect(count(db, table), table).toBe(1);
	});
});
