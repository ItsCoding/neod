import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0082: the history of the hardware checks.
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

describe("migration 0082_hw_check", () => {
	test("is in the journal after the boxes migration with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0082_hw_check");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0081_boxes");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the table, empty, with its index, and running twice is fine", () => {
		const db = fresh();
		runMigrations(db);
		const columns = db.$client
			.prepare("select name from pragma_table_info('hw_check') order by cid")
			.pluck()
			.all();
		expect(columns).toEqual([
			"id",
			"box",
			"box_name",
			"state",
			"parts",
			"disk",
			"verdict",
			"result",
			"message",
			"actor",
			"started_at",
			"ended_at",
		]);
		expect(
			db.$client.prepare("select count(*) from hw_check").pluck().get(),
		).toBe(0);
		const indexes = db.$client
			.prepare("select name from pragma_index_list('hw_check')")
			.pluck()
			.all();
		expect(indexes).toContain("hw_check_box_started");
	});

	test("a row survives with no box row behind it (a removed box keeps its history)", () => {
		const db = fresh();
		db.$client
			.prepare(
				"insert into hw_check (id, box, box_name, state, parts, disk, started_at) values (?, ?, ?, 'running', '[]', 'quick', 1)",
			)
			.run("0123456789abcdef", "box-00000001", "box-2");
		expect(
			db.$client.prepare("select box_name from hw_check").pluck().get(),
		).toBe("box-2");
		expect(() =>
			db.$client
				.prepare(
					"insert into hw_check (id, box, box_name, state, parts, disk, started_at) values (?, 'local', 'x', 'running', '[]', 'quick', 2)",
				)
				.run("0123456789abcdef"),
		).toThrow();
	});
});
