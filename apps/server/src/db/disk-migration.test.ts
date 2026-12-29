import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0048 (the Disk app): the `disk_scan` table.
const TAG = "0048_disk_scan";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function fresh() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
}

describe(`migration ${TAG}`, () => {
	test("is in the journal after 0047 with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0047_api_tokens");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(readdirSync(drizzleDir)).toContain(`${TAG}.sql`);
	});

	test("creates the table with the columns of the spec and an index on the root", () => {
		const db = fresh();
		expect(
			db.$client
				.prepare("select name from pragma_table_info('disk_scan') order by cid")
				.pluck()
				.all(),
		).toEqual([
			"id",
			"root",
			"kind",
			"started_at",
			"finished_at",
			"state",
			"total_disk",
			"total_size",
			"files",
			"dirs",
			"unreadable",
			"tree",
			"error",
			"skipped",
			"origin",
			// migration 0168
			"box",
		]);
		expect(
			db.$client
				.prepare("select name from pragma_index_list('disk_scan')")
				.pluck()
				.all(),
		).toContain("disk_scan_root_idx");
	});

	test("a row can be made with the four things a running scan knows, and its numbers start at zero", () => {
		const db = fresh();
		db.$client
			.prepare(
				"insert into disk_scan (root, kind, started_at, state) values ('/', 'local', 5, 'running')",
			)
			.run();
		expect(db.$client.prepare("select * from disk_scan").get()).toMatchObject({
			id: 1,
			root: "/",
			kind: "local",
			started_at: 5,
			finished_at: null,
			state: "running",
			total_disk: 0,
			total_size: 0,
			files: 0,
			dirs: 0,
			unreadable: 0,
			tree: null,
			error: null,
			skipped: null,
			origin: "manual",
		});
	});

	test("a second run of the migrator is a no-op", () => {
		const db = fresh();
		migrate(db, { migrationsFolder: drizzleDir });
		expect(
			db.$client.prepare("select count(*) from disk_scan").pluck().get(),
		).toBe(0);
	});
});
