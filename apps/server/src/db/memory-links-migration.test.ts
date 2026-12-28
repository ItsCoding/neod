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
	memoryFact,
	memoryFactApart,
	memoryFactTopic,
	memoryProject,
	memoryTopic,
} from "./schema.js";

// The migration of memory connections: groups of facts, topics, fading and "Keep to itself".
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;

const TAG = "0164_memory_links";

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
const count = (db: Db, table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get();

/** A project with two facts as an older release writes them. */
const written = (db: Db) => {
	run(
		db,
		"insert into memory_project (id, name, created_at) values ('p', 'garden-planner', 1)",
	);
	for (const id of ["a", "b"])
		run(
			db,
			`insert into memory_fact (id, project_id, kind, level, state, origin, sealed, hash, happened_at, created_at, updated_at) values ('${id}', 'p', 'fact', 'seen', 'current', 'session', x'00', '${id}', 1, 1, 1)`,
		);
};

describe("the migration of memory connections", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBe(1793500164000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("applies on a database without it, and what can run twice does", () => {
		const db = before();
		expect(columns(db, getTableName(memoryTopic))).toEqual([]);
		written(db);
		runMigrations(db);
		const file = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		// SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs the file once
		for (const statement of file.split("--> statement-breakpoint"))
			if (!/ADD COLUMN/.test(statement)) db.$client.exec(statement);
		for (const table of [
			memoryFact,
			memoryFactApart,
			memoryFactTopic,
			memoryProject,
			memoryTopic,
		])
			expect(columns(db, getTableName(table)).sort()).toEqual(
				Object.values(getTableColumns(table))
					.map((c) => c.name)
					.sort(),
			);
		expect(
			db.$client.prepare("select apart from memory_project").pluck().all(),
		).toEqual([0]);
		expect(
			db.$client
				.prepare("select count(*) from memory_fact where same_as is null")
				.pluck()
				.get(),
		).toBe(2);
	});

	test("an older release still writes its rows after it", () => {
		const db = fresh();
		written(db);
		expect(count(db, "memory_fact")).toBe(2);
	});

	test("deleting a fact or a project takes its links", () => {
		const db = fresh();
		written(db);
		run(
			db,
			"insert into memory_topic (id, sealed, hash, own_project, created_at) values ('mine', x'00', 'h', 'p', 1)",
		);
		run(
			db,
			"insert into memory_topic (id, sealed, hash, created_at) values ('shared', x'00', 'h', 1)",
		);
		for (const [fact, topic] of [
			["a", "mine"],
			["a", "shared"],
			["b", "shared"],
		])
			run(
				db,
				`insert into memory_fact_topic (fact_id, topic_id, by) values ('${fact}', '${topic}', 'neod')`,
			);
		run(db, "insert into memory_fact_apart (a, b) values ('a', 'b')");

		run(db, "delete from memory_fact where id = 'a'");
		expect(count(db, "memory_fact_apart")).toBe(0);
		expect(count(db, "memory_fact_topic")).toBe(1);

		run(db, "delete from memory_project");
		expect(count(db, "memory_fact_topic")).toBe(0);
		expect(
			db.$client.prepare("select id from memory_topic").pluck().all(),
		).toEqual(["shared"]);
	});
});
