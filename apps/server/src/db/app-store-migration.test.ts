import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0068 (App Store): the catalog and what each installed stack came from.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0068_app_store", () => {
	test("is in the journal after 0067 with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0068_app_store");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0067_space_used");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the three tables, empty", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		const columns = (table: string) =>
			db.$client
				.prepare(`select name from pragma_table_info('${table}') order by cid`)
				.pluck()
				.all();
		expect(columns("catalog_source")).toEqual([
			"source",
			"commit",
			"fetched_at",
			"error",
			"failed",
		]);
		expect(columns("catalog_app")).toEqual([
			"key",
			"source",
			"manifest",
			"first_seen",
			"removed",
			"upstream_commit",
		]);
		expect(columns("stack_origin")).toEqual([
			"stack_id",
			"key",
			"source_hash",
			"converter_version",
			"upstream_commit",
			"compose",
			"installed_at",
		]);
		db.$client
			.prepare("insert into catalog_source (source) values ('coolify')")
			.run();
		expect(
			db.$client.prepare("select failed from catalog_source").pluck().get(),
		).toBe("[]");
	});
});
