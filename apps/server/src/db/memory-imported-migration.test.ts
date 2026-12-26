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
import { memoryImported } from "./schema.js";

// The migration of what is imported from claude-mem: notes and summaries without a conversation of their own. No word of one
// stands in a column: it is all sealed.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;
const TAG = "0157_memory_imported";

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
/** A database as a release without the table left it. */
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

const run = (db: Db, sql: string, ...values: unknown[]) =>
	db.$client.prepare(sql).run(...values);
const names = (db: Db) =>
	db.$client
		.prepare("select name from pragma_table_info('memory_imported')")
		.pluck()
		.all() as string[];
const project = (db: Db, id: string) =>
	run(
		db,
		"insert into memory_project (id, name, created_at) values (?, 'neod', 1)",
		id,
	);
const imported = (db: Db, id: string, of: string, key: string) =>
	run(
		db,
		"insert into memory_imported (id, project_id, device_id, external_session, import_key, type, sealed, at, created_at) values (?, ?, 'd', '', ?, 'note', x'00', 1, 1)",
		id,
		of,
		key,
	);

describe("the migration of what is imported from claude-mem", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBe(1793500157000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
	});

	test("applies on a database without it and twice", () => {
		const db = before();
		expect(names(db)).toEqual([]);
		project(db, "p1");
		runMigrations(db);
		const file = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(names(db)).toEqual(
			Object.values(getTableColumns(memoryImported)).map((c) => c.name),
		);
		expect(
			db.$client.prepare("select count(*) from memory_project").pluck().get(),
		).toBe(1);
	});

	test("no column holds a word of a note in plain text", () => {
		const columns = names(fresh());
		for (const name of columns)
			expect(name).not.toMatch(
				/^(text|title|content|body|files?|asked|done|learned|next)$/,
			);
		expect(columns).toContain("sealed");
	});

	test("takes a key once, whoever sends it", () => {
		const db = fresh();
		project(db, "p1");
		imported(db, "i1", "p1", "k1");
		expect(() => imported(db, "i2", "p1", "k1")).toThrow(/UNIQUE/);
		imported(db, "i3", "p1", "k2");
	});

	test("deleting a project removes what was imported into it", () => {
		const db = fresh();
		project(db, "p1");
		project(db, "p2");
		imported(db, "i1", "p1", "k1");
		imported(db, "i2", "p2", "k2");
		run(db, "delete from memory_project where id = 'p1'");
		expect(
			db.$client.prepare("select id from memory_imported").pluck().all(),
		).toEqual(["i2"]);
	});
});
