import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0066 (the scan of other servers): two columns on `backup_server`, both empty for the servers that exist.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0066_server_scan", () => {
	test("is in the journal after 0065 with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0066_server_scan");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0065_notifications");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the two columns, empty, and a server row made before it keeps working", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		const columns = db.$client
			.prepare(
				"select name from pragma_table_info('backup_server') order by cid",
			)
			.pluck()
			.all();
		expect(columns.slice(-2)).toEqual(["last_scan", "scan_ignored"]);
		db.$client
			.prepare(
				"insert into backup_server (id, name, address, port, user, created_at, updated_at) values ('srv-a', 'a', 'a.example', 22, 'u', 1, 1)",
			)
			.run();
		expect(
			db.$client
				.prepare("select last_scan, scan_ignored from backup_server")
				.get(),
		).toEqual({ last_scan: null, scan_ignored: null });
	});
});
