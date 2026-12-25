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

describe("migration 0144_note_mentions", () => {
	test("is in the journal under its number, after the one before it", () => {
		const { entries } = JSON.parse(
			readFileSync(`${drizzleDir}/meta/_journal.json`, "utf8"),
		) as { entries: { idx: number; tag: string; when: number }[] };
		const at = entries.findIndex((e) => e.tag === "0144_note_mentions");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]).toMatchObject({ idx: at, when: 1793500144000 });
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
	});

	test("can run again, and its rows go with their page", () => {
		const db = migrated();
		db.prepare(
			"insert into note (id, kind, title, sort, created_at, updated_at) values ('aaaaaaaaaaaa', 'page', 'A', 0, 1, 1)",
		).run();
		db.prepare(
			"insert into note_mention (note_id, kind, ref, snippet) values ('aaaaaaaaaaaa', 'stack', 's1', 'x')",
		).run();
		db.prepare(
			"insert into note_mention_page (note_id, seq) values ('aaaaaaaaaaaa', 3)",
		).run();
		const sql = readFileSync(`${drizzleDir}/0144_note_mentions.sql`, "utf8");
		for (const statement of sql.split("--> statement-breakpoint"))
			db.exec(statement);
		expect(db.prepare("select count(*) n from note_mention").get()).toEqual({
			n: 1,
		});
		db.prepare("delete from note where id = 'aaaaaaaaaaaa'").run();
		for (const table of ["note_mention", "note_mention_page"])
			expect(db.prepare(`select count(*) n from ${table}`).get()).toEqual({
				n: 0,
			});
	});
});
