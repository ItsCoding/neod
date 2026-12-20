import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0067 (space used per item and per run): a table of the current value per item and `kept_bytes` on the three run tables.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0067_space_used", () => {
	test("is in the journal after 0066 with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0067_space_used");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0066_server_scan");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the table and the three columns, empty, and runs made before it keep working", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		const columns = (table: string) =>
			db.$client
				.prepare(`select name from pragma_table_info('${table}') order by cid`)
				.pluck()
				.all();
		expect(columns("backup_item_space")).toEqual(["item_id", "bytes", "at"]);
		for (const table of ["backup_run", "docker_backup_run", "vm_backup"])
			expect(columns(table)).toContain("kept_bytes");
		db.$client
			.prepare(
				"insert into backup_run (id, item_id, kind, trigger, started_at, result) values ('r1', 'neo', 'backup', 'manual', 1, 'succeeded')",
			)
			.run();
		expect(
			db.$client.prepare("select kept_bytes from backup_run").pluck().get(),
		).toBeNull();
	});
});
