import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function migrated() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db.$client;
}

describe("migration 0099_note_view", () => {
	test("is in the journal under its number, after the one before it", () => {
		const { entries } = JSON.parse(
			readFileSync(`${drizzleDir}/meta/_journal.json`, "utf8"),
		) as { entries: { idx: number; tag: string; when: number }[] };
		const at = entries.findIndex((e) => e.tag === "0099_note_view");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]).toMatchObject({ idx: at, when: 1793500099000 });
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
	});

	test("the statement can run again and leaves the rows", () => {
		const db = migrated();
		db.prepare(
			"insert into note (id, kind, title, sort, created_at, updated_at) values ('aaaaaaaaaaaa', 'page', 'A', 0, 1, 1)",
		).run();
		db.prepare(
			"insert into note_view (note_id, full_width) values ('aaaaaaaaaaaa', 1)",
		).run();
		db.exec(readFileSync(`${drizzleDir}/0099_note_view.sql`, "utf8"));
		expect(db.prepare("select * from note_view").all()).toEqual([
			{ note_id: "aaaaaaaaaaaa", full_width: 1 },
		]);
	});

	test("a row needs its note and goes with it; the note table is unchanged", () => {
		const db = migrated();
		expect(() =>
			db
				.prepare(
					"insert into note_view (note_id, full_width) values ('zzzzzzzzzzzz', 1)",
				)
				.run(),
		).toThrow(/FOREIGN KEY/);
		db.prepare(
			"insert into note (id, kind, title, sort, created_at, updated_at) values ('aaaaaaaaaaaa', 'page', 'A', 0, 1, 1)",
		).run();
		db.prepare(
			"insert into note_view (note_id, full_width) values ('aaaaaaaaaaaa', 0)",
		).run();
		// what an older neod does when it deletes a page
		db.prepare("delete from note where id = 'aaaaaaaaaaaa'").run();
		expect(db.prepare("select count(*) from note_view").pluck().get()).toBe(0);
		expect(
			db
				.prepare("select name from pragma_table_info('note') order by cid")
				.pluck()
				.all(),
		).not.toContain("full_width");
	});
});
