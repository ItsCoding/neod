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
	memoryChatDraw,
	memoryDraw,
	memoryFact,
	memoryPending,
	memoryPendingSeen,
} from "./schema.js";

// The migration of Memory's facts: facts, their drawing state and the waiting rows of "Only facts". No text of a fact or of a row stands in a
// column: it is sealed, or in a sealed file.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;

const TABLES = [
	memoryFact,
	memoryDraw,
	memoryPending,
	memoryPendingSeen,
	memoryChatDraw,
];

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
const beforeFacts = () => {
	const folder = mkdtempSync(join(tmpdir(), "neo-migration-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	cpSync(drizzleDir, folder, { recursive: true });
	const all = journal();
	const at = all.entries.findIndex((e) => e.tag === "0151_memory_facts");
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
const project = (db: Db, id: string) =>
	run(
		db,
		"insert into memory_project (id, name, created_at) values (?, 'neod', 1)",
		id,
	);
const fact = (db: Db, id: string, projectId: string | null) =>
	run(
		db,
		"insert into memory_fact (id, project_id, kind, level, state, origin, sealed, hash, happened_at, created_at, updated_at) values (?, ?, 'fact', 'owner', 'current', 'app', x'00', 'h', 1, 1, 1)",
		id,
		projectId,
	);

describe("the migration of Memory's facts", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0151_memory_facts");
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBeGreaterThanOrEqual(1793500151000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("applies on a database of Memory without facts and twice", () => {
		const db = beforeFacts();
		expect(names(db, "memory_fact")).toEqual([]);
		project(db, "p");
		runMigrations(db);
		const file = readFileSync(
			join(drizzleDir, "0151_memory_facts.sql"),
			"utf8",
		);
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		for (const table of TABLES)
			expect(names(db, getTableName(table)), getTableName(table)).toEqual(
				Object.values(getTableColumns(table)).map((c) => c.name),
			);
		expect(count(db, "memory_project")).toBe(1);
	});

	test("no table has a plain text column for a fact", () => {
		const db = fresh();
		for (const table of TABLES)
			for (const name of names(db, getTableName(table)))
				expect(name, getTableName(table)).not.toMatch(
					/^(text|quote|title|content|body|row|line)$/,
				);
		expect(names(db, "memory_fact")).toContain("sealed");
	});

	test("starts a fact unpinned and lets a note be taken in once", () => {
		const db = fresh();
		fact(db, "a", null);
		fact(db, "b", null);
		expect(db.select().from(memoryFact).get()).toMatchObject({
			pinned: false,
			projectId: null,
			noteId: null,
			endedAt: null,
		});
		run(db, "update memory_fact set note_id = 'n' where id = 'a'");
		expect(() =>
			run(db, "update memory_fact set note_id = 'n' where id = 'b'"),
		).toThrow(/UNIQUE/);
	});

	test("deleting a project row removes its facts and waiting rows", () => {
		const db = fresh();
		for (const id of ["p", "q"]) {
			project(db, id);
			fact(db, `f-${id}`, id);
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
				id,
				`d-${id}`,
			);
			run(db, "insert into memory_draw (session_id) values (?)", `s-${id}`);
			run(
				db,
				"insert into memory_pending (id, project_id, device_id, external_id, first_at, last_at) values (?, ?, ?, 'e', 1, 1)",
				`w-${id}`,
				id,
				`d-${id}`,
			);
			run(
				db,
				"insert into memory_pending_seen (pending_id, uuid) values (?, 'u')",
				`w-${id}`,
			);
		}
		fact(db, "f-none", null);
		run(db, "delete from memory_project where id = 'p'");
		expect(count(db, "memory_fact")).toBe(2);
		for (const table of [
			"memory_draw",
			"memory_pending",
			"memory_pending_seen",
		])
			expect(count(db, table), table).toBe(1);
		expect(() =>
			run(
				db,
				"insert into memory_pending (id, project_id, device_id, external_id, first_at, last_at) values ('x', 'q', 'd-q', 'e', 1, 1)",
			),
		).toThrow(/UNIQUE/);
	});

	test("a deleted chat takes how far it was drawn", () => {
		const db = fresh();
		run(
			db,
			"insert into assistant_chat (id, title, model, level, created_at, updated_at) values ('c', 't', 'claude-sonnet-5-5', 'normal', 1, 1)",
		);
		run(db, "insert into memory_chat_draw (chat_id) values ('c')");
		run(db, "delete from assistant_chat where id = 'c'");
		expect(count(db, "memory_chat_draw")).toBe(0);
	});
});
