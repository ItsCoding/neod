import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migrations 0083 and 0084: what a job left on another box, and what is known of it.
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

describe("migration 0083_box_leftovers", () => {
	test("is in the journal after the box machines migration with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0083_box_leftovers");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0082_box_machines");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("0084 follows 0083 in the journal with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0084_box_leftover_care");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0083_box_leftovers");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the table, empty, and running twice is fine", () => {
		const db = fresh();
		runMigrations(db);
		const columns = db.$client
			.prepare(
				"select name from pragma_table_info('box_leftover') order by cid",
			)
			.pluck()
			.all();
		expect(columns).toEqual([
			"id",
			"box_id",
			"kind",
			"pool",
			"name",
			"uuid",
			"job_id",
			"created_at",
			"attempts",
			"last_error",
			// 0084
			"stamp",
			"ended_at",
			"held",
		]);
		expect(
			db.$client.prepare("select count(*) from box_leftover").pluck().get(),
		).toBe(0);
	});

	test("a thing is in the table once", () => {
		const db = fresh();
		const insert = db.$client.prepare(
			"insert into box_leftover (box_id, kind, pool, name, job_id, created_at) values (?, 'volume', 'neo-vms', ?, 'j', 1)",
		);
		insert.run("box-00000001", "a.qcow2");
		expect(() => insert.run("box-00000001", "a.qcow2")).toThrow();
		insert.run("box-00000001", "b.qcow2");
		insert.run("box-00000002", "a.qcow2");
	});
});
