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
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0141: the kept versions of Notes pages. Found by tag, so a renumber changes the file name only.

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

interface Entry {
	idx: number;
	tag: string;
	when: number;
	version: string;
	breakpoints: boolean;
}
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: Entry[] };

const TAG = "0141_note_versions";

/** A migrations folder with these entries; `extra` holds the SQL of entries that have no file here. */
function folder(entries: Entry[], extra: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "neo-versions-mig-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "meta"));
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...journal(), entries }),
	);
	for (const e of entries) {
		const sql = extra[e.tag];
		if (sql === undefined)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		else writeFileSync(join(dir, `${e.tag}.sql`), sql);
	}
	return dir;
}

function database() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	const has = (name: string) =>
		db.$client
			.prepare("select count(*) from sqlite_master where name = ?")
			.pluck()
			.get(name) === 1;
	return { db, has };
}

const entry = () => journal().entries.find((e) => e.tag === TAG) as Entry;
const before = () => journal().entries.filter((e) => e.when < entry().when);

describe("0141 note versions", () => {
	test("is in the journal with its own time, after what came before", () => {
		expect(entry().when).toBe(1793500141000);
		const all = journal().entries;
		for (let i = 1; i < all.length; i += 1)
			expect(all[i]?.when).toBeGreaterThan(all[i - 1]?.when ?? 0);
	});

	test("a database from before gets the tables once; deleting a page takes its versions", () => {
		const { db, has } = database();
		migrate(db, { migrationsFolder: folder(before()) });
		expect(has("note_version")).toBe(false);
		runMigrations(db);
		runMigrations(db);
		for (const name of [
			"note_version",
			"note_version_note_idx",
			"note_last_edit",
			"note_version_removed",
		])
			expect(has(name), name).toBe(true);
		expect(
			db.$client
				.prepare("select name from pragma_table_info('note_version')")
				.pluck()
				.all(),
		).toContain("unnamed_at");

		const run = (sql: string) => db.$client.prepare(sql).run();
		run(
			"insert into note (id, kind, title, sort, created_at, updated_at) values ('aaaaaaaaaaaa', 'page', 'P', 0, 1, 1)",
		);
		run(
			"insert into note_version (id, note_id, at, kept_at, device, reason, content, sha256, size, file_ids) values ('v', 'aaaaaaaaaaaa', 1, 1, '', 'edit', x'00', 'x', 1, '[]')",
		);
		run(
			"insert into note_last_edit (note_id, device, at) values ('aaaaaaaaaaaa', 'd', 1)",
		);
		// an older neod only knows the note tables: its delete for good still takes the versions along
		run("delete from note where id = 'aaaaaaaaaaaa'");
		for (const table of ["note_version", "note_last_edit"])
			expect(
				db.$client.prepare(`select count(*) from ${table}`).pluck().get(),
			).toBe(0);
	});

	test("the statements are safe to run again", () => {
		const { db } = database();
		runMigrations(db);
		const sql = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
	});

	describe("beside 0140 of the other branch", () => {
		const width = (): Entry => ({
			...entry(),
			idx: entry().idx,
			tag: "0140_note_view",
			when: 1793500140000,
		});
		const widthSql = {
			"0140_note_view":
				"CREATE TABLE IF NOT EXISTS `note_view_stand_in` (`x` integer);\n",
		};

		test("0140 first, then 0141: both are applied", () => {
			const { db, has } = database();
			migrate(db, {
				migrationsFolder: folder([...before(), width()], widthSql),
			});
			migrate(db, {
				migrationsFolder: folder([...before(), width(), entry()], widthSql),
			});
			expect(has("note_view_stand_in")).toBe(true);
			expect(has("note_version")).toBe(true);
		});

		// The migrator applies an entry only when its `when` is later than the newest one the database has applied. So on a
		// database that ran 0141, a 0140 that arrives later with its own `when` is skipped without a word: the branch that
		// merges second has to take a later `when`.
		test("0141 first, then 0140 with the older time: 0140 is never applied", () => {
			const { db, has } = database();
			migrate(db, { migrationsFolder: folder([...before(), entry()]) });
			migrate(db, {
				migrationsFolder: folder([...before(), width(), entry()], widthSql),
			});
			expect(has("note_view_stand_in")).toBe(false);
		});

		test("0141 first, then 0140 given a later time: it is applied", () => {
			const { db, has } = database();
			migrate(db, { migrationsFolder: folder([...before(), entry()]) });
			const later = { ...width(), when: entry().when + 1000 };
			migrate(db, {
				migrationsFolder: folder([...before(), entry(), later], widthSql),
			});
			expect(has("note_view_stand_in")).toBe(true);
		});
	});
});
