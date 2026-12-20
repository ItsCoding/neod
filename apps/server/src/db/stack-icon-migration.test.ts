import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0073: the owner's own icon of a stack.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0073_stack_icon", () => {
	test("is in the journal after 0072 with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0073_stack_icon");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0072_catalog_revision");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the table, empty, and running twice is fine", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		expect(
			db.$client
				.prepare(
					"select name from pragma_table_info('stack_icon') order by cid",
				)
				.pluck()
				.all(),
		).toEqual(["stack_id", "bytes", "kind", "hash", "updated_at"]);
		expect(
			db.$client.prepare("select count(*) from stack_icon").pluck().get(),
		).toBe(0);
	});
});
