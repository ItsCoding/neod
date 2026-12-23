import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0086: the last Docker lists of each box. It comes after 0085_machine_original and before whatever comes later.
// drizzle runs only entries whose `when` is greater than the last one a database has run.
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

describe("migration 0086_box_docker", () => {
	test("is in the journal after 0085 and before what comes later", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0086_box_docker");
		const before = entries.findIndex((e) => e.tag === "0085_machine_original");
		expect(before).toBeGreaterThan(0);
		expect(at).toBeGreaterThan(before);
		const when = entries[at]?.when ?? 0;
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the table, empty, and running it again is fine", () => {
		const db = fresh();
		runMigrations(db);
		const sql = readFileSync(join(drizzleDir, "0086_box_docker.sql"), "utf8");
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		const columns = db.$client
			.prepare("select name from pragma_table_info('box_docker') order by cid")
			.pluck()
			.all();
		expect(columns).toEqual([
			"box_id",
			"containers",
			"images",
			"volumes",
			"networks",
			"seen_at",
		]);
		expect(
			db.$client.prepare("select count(*) from box_docker").pluck().get(),
		).toBe(0);
	});

	test("a box has one row", () => {
		const db = fresh();
		const insert = db.$client.prepare(
			"insert into box_docker (box_id, seen_at) values (?, 1)",
		);
		insert.run("box-00000001");
		expect(() => insert.run("box-00000001")).toThrow();
	});
});
