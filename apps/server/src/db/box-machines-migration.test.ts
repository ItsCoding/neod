import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0082: the last list of the machines of each box.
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

describe("migration 0082_box_machines", () => {
	test("is in the journal after the boxes migration with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0082_box_machines");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0081_boxes");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the table, empty, and running twice is fine", () => {
		const db = fresh();
		runMigrations(db);
		const columns = db.$client
			.prepare("select name from pragma_table_info('box_machine') order by cid")
			.pluck()
			.all();
		expect(columns).toEqual(["box_id", "machines", "seen_at"]);
		expect(
			db.$client.prepare("select count(*) from box_machine").pluck().get(),
		).toBe(0);
	});

	test("a box has one row", () => {
		const db = fresh();
		const insert = db.$client.prepare(
			"insert into box_machine (box_id, machines, seen_at) values (?, '[]', 1)",
		);
		insert.run("box-00000001");
		expect(() => insert.run("box-00000001")).toThrow();
	});
});
