import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0046 (auto-update): the `auto_update_item` and `auto_update_run` tables.
const TAG = "0046_auto_update";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const columns = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}') order by cid`)
		.pluck()
		.all();

describe(`migration ${TAG}`, () => {
	test("is in the journal after 0045 with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0045_image_projects");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("the journal is sequential, increasing, and every tag has a file", () => {
		const { entries } = journal();
		const files = new Set(readdirSync(drizzleDir));
		entries.forEach((e, i) => {
			expect(e.idx).toBe(i);
			expect(files.has(`${e.tag}.sql`)).toBe(true);
			if (i > 0) expect(e.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
		});
	});

	test("creates both tables with their columns and the run index", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		expect(columns(db, "auto_update_item")).toEqual([
			"id",
			"kind",
			"ref",
			"name",
			"overrides",
			"hold_reason",
			"held_at",
			"sudo_check",
			"last_run_id",
			"last_run_at",
			"next_due",
			"created_at",
			"updated_at",
		]);
		expect(columns(db, "auto_update_run")).toEqual([
			"id",
			"item_id",
			"job_id",
			"started_at",
			"finished_at",
			"outcome",
			"steps",
			"held",
			"safety",
			"summary",
			"level",
			"reboot_waiting",
			"seen",
		]);
		expect(
			db.$client
				.prepare(
					"select name from pragma_index_list('auto_update_run') order by name",
				)
				.pluck()
				.all(),
		).toContain("auto_update_run_item_idx");
	});

	test("a second run of the migrator is a no-op", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		migrate(db, { migrationsFolder: drizzleDir });
		expect(
			db.$client.prepare("select count(*) from auto_update_item").pluck().get(),
		).toBe(0);
	});
});
