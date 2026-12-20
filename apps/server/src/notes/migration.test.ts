import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0024_note_file", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	test("a database from before has no note_file; the table is created once and keeps rows", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0024-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx < 24);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		const exists = () =>
			db.$client
				.prepare("select count(*) from sqlite_master where name = 'note_file'")
				.pluck()
				.get();
		expect(exists()).toBe(0);

		runMigrations(db);
		runMigrations(db);
		expect(exists()).toBe(1);
		db.$client
			.prepare(
				"insert into note_file (id, note_id, name, mime, size, sha256, stored_name, created_at) values ('abcdefghijkl', 'nnnnnnnnnnnn', 'a.png', 'image/png', 3, 'x', 'y.png', 1)",
			)
			.run();
		expect(
			db.$client.prepare("select name, size from note_file").get(),
		).toEqual({ name: "a.png", size: 3 });
		// the id is the primary key
		expect(() =>
			db.$client
				.prepare(
					"insert into note_file (id, note_id, name, mime, size, sha256, stored_name, created_at) values ('abcdefghijkl', 'n', 'b', 'image/png', 1, 'x', 'z.png', 1)",
				)
				.run(),
		).toThrow();
		// the note index exists
		expect(
			db.$client
				.prepare(
					"select count(*) from sqlite_master where name = 'note_file_note_idx'",
				)
				.pluck()
				.get(),
		).toBe(1);
	});
});

describe("migration 0025_note_deleted and the numbering after main's 0022", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
	const journal = () =>
		JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string; when: number }[] };

	test("the notes migrations come after main's 0022_desktop_app_icon_favicon, in order, with later timestamps", () => {
		const entries = journal().entries;
		// the notes migrations are 0023 to 0025; later migrations (0026 and on) are not this test's business
		const notes = entries.filter((e) => e.idx >= 23 && e.idx <= 25);
		expect(notes.map((e) => e.tag)).toEqual([
			"0023_notes",
			"0024_note_file",
			"0025_note_deleted",
		]);
		expect(notes.map((e) => e.idx)).toEqual([23, 24, 25]);
		const mainsLastWhen = 1793500022000; // 0022_desktop_app_icon_favicon on main
		for (const e of notes) expect(e.when).toBeGreaterThan(mainsLastWhen);
		const whens = entries.map((e) => e.when);
		expect(whens).toEqual([...whens].sort((a, b) => a - b));
		expect(new Set(whens).size).toBe(whens.length);
	});

	test("a database that already ran main's 0022 (and none of the notes ones) gets all three", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-main-0022-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const upTo21 = journal().entries.filter((e) => e.idx <= 21);
		// main's 0022 is another branch's file; only its journal entry (tag, timestamp) matters for the ones that follow
		const main22 = {
			idx: 22,
			version: "6",
			when: 1793500022000,
			tag: "0022_desktop_app_icon_favicon",
			breakpoints: true,
		};
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({
				version: "7",
				dialect: "sqlite",
				entries: [...upTo21, main22],
			}),
		);
		for (const e of upTo21)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		writeFileSync(
			join(dir, "0022_desktop_app_icon_favicon.sql"),
			"select 1;\n",
		);
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		const has = (name: string) =>
			db.$client
				.prepare("select count(*) from sqlite_master where name = ?")
				.pluck()
				.get(name);
		expect(has("note")).toBe(0);
		runMigrations(db);
		runMigrations(db);
		for (const table of ["note", "note_file", "note_deleted"])
			expect(has(table), table).toBe(1);
	});

	test("the tombstone table keeps one row per id", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const run = (sql: string) => db.$client.prepare(sql).run();
		run("insert into note_deleted (id, deleted_at) values ('aaaaaaaaaaaa', 1)");
		expect(() =>
			run(
				"insert into note_deleted (id, deleted_at) values ('aaaaaaaaaaaa', 2)",
			),
		).toThrow();
	});
});
