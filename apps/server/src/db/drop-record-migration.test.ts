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

// What Drop remembers of a send to a device and of a link's downloads.
// Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const { entries } = journal;
const at = entries.findIndex((e) => e.tag.endsWith("_drop_record"));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** A database as an install before this migration has it. */
function dbBefore() {
	const dir = mkdtempSync(join(tmpdir(), "neo-before-drop-record-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const old = entries.slice(0, at);
	mkdirSync(join(dir, "meta"));
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...journal, entries: old }),
	);
	for (const e of old)
		copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	migrate(db, { migrationsFolder: dir });
	return db;
}

describe("migration drop_record", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(entries.findIndex((e) => e.tag === "0053_drop"));
		expect(entries[at]?.idx).toBeGreaterThan(entries[at - 1]?.idx ?? -1);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("adds its tables to an install that has links, and can run again", () => {
		const db = dbBefore();
		db.$client
			.prepare(
				`insert into drop_link (id, token_hash, kind, title, expires_at, created_at)
				 values ('l1', 'h', 'upload', 'Photos', 10, 1)`,
			)
			.run();
		runMigrations(db);
		const sql = readFileSync(
			join(drizzleDir, `${entries[at]?.tag}.sql`),
			"utf8",
		);
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(db.$client.prepare("select id from drop_link").all()).toEqual([
			{ id: "l1" },
		]);
		const columns = (table: string) =>
			(
				db.$client.prepare(`pragma table_info(${table})`).all() as {
					name: string;
				}[]
			).map((c) => c.name);
		expect(columns("drop_send")).toEqual([
			"item_id",
			"device_id",
			"device_name",
			"from_id",
			"from_name",
			"sent_at",
			"arrived_at",
		]);
		expect(columns("drop_link_stat")).toEqual([
			"link_id",
			"downloads",
			"last_download_at",
		]);
		expect(columns("drop_copy_source")).toEqual(["copy_id", "item_id"]);
	});
});
