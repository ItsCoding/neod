import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0094: the notes of single backups, and the moment from which the clean-up looks at who started a backup. Found by
// tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = entries.findIndex((e) => e.tag.endsWith("_backup_notes"));

describe("migration backup_notes", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag === "0093_terminal_titles"),
		);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("makes the table and stamps the time once; a second run changes nothing", () => {
		const db = openDb(":memory:");
		const before = Date.now();
		runMigrations(db);
		const stamp = () =>
			db.$client
				.prepare("select value from setting where key = 'backup.keep-since'")
				.get() as { value: string };
		const first = stamp();
		expect(Number(first.value)).toBeGreaterThan(before - 2000);
		expect(Number(first.value)).toBeLessThanOrEqual(Date.now());
		// the statements themselves are idempotent too
		const sql = readFileSync(
			join(drizzleDir, `${entries[at]?.tag}.sql`),
			"utf8",
		);
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		runMigrations(db);
		expect(stamp()).toEqual(first);
		expect(
			db.$client
				.prepare("select name from pragma_table_info('backup_note')")
				.all()
				.map((c) => (c as { name: string }).name),
		).toEqual(["run_id", "item_id", "note", "keep", "updated_at"]);
		db.$client.close();
	});
});
