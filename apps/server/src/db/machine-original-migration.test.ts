import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0085: the original of a machine that was moved to another box.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const fresh = () => {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
};

describe("migration 0085_machine_original", () => {
	test("follows 0084 in the journal with a `when` greater than every earlier one", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0085_machine_original");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0084_box_leftovers");
		const when = entries[at]?.when ?? 0;
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the table, empty, and running twice is fine", () => {
		const db = fresh();
		runMigrations(db);
		const columns = db.$client
			.prepare(
				"select name from pragma_table_info('machine_original') order by cid",
			)
			.pluck()
			.all();
		expect(columns).toEqual([
			"uuid",
			"name",
			"from_box",
			"to_box",
			"xml",
			"volumes",
			"bytes",
			"moved_at",
			"state",
			"job_id",
			"start_after",
			"autostart",
			"target_created",
			"firmware_before",
		]);
		expect(
			db.$client.prepare("select count(*) from machine_original").pluck().get(),
		).toBe(0);
	});

	test("a machine and a name are in the table once", () => {
		const db = fresh();
		const insert = db.$client.prepare(
			"insert into machine_original (uuid, name, from_box, to_box, moved_at) values (?, ?, 'local', 'box-00000002', 1)",
		);
		insert.run("11111111-1111-4111-8111-111111111111", "dev");
		expect(() =>
			insert.run("11111111-1111-4111-8111-111111111111", "other"),
		).toThrow();
		expect(() =>
			insert.run("22222222-2222-4222-8222-222222222222", "dev"),
		).toThrow();
	});
});
