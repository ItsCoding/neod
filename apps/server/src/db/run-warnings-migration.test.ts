import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0071 (files a backup run could not read): `warnings` on `backup_run`, 0 for every run that was there before.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0071_run_warnings", () => {
	test("is in the journal after 0070 with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0071_run_warnings");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0070_stack_sleep");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the column with 0, twice over, and a run made before it keeps working", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		db.$client
			.prepare(
				"insert into backup_run (id, item_id, kind, trigger, started_at, result) values ('r1', 'neo', 'backup', 'manual', 1, 'succeeded')",
			)
			.run();
		expect(
			db.$client.prepare("select warnings from backup_run").pluck().get(),
		).toBe(0);
	});
});
