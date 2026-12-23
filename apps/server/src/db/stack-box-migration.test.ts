import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0087: which box a stack is on, which box a job and an audit row are about, and that a box carries a job out. It comes
// after 0086_box_docker and before whatever comes later: drizzle runs only entries whose `when` is greater than the last one a
// database has run.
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

const column = (db: ReturnType<typeof fresh>, table: string, name: string) =>
	db.$client
		.prepare(
			"select type, \"notnull\" as required, dflt_value as fallback from pragma_table_info(?) where name = ?",
		)
		.get(table, name);

describe("migration 0087_stack_box", () => {
	test("is in the journal after 0086 and before what comes later", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0087_stack_box");
		const before = entries.findIndex((e) => e.tag === "0086_box_docker");
		expect(before).toBeGreaterThan(0);
		expect(at).toBeGreaterThan(before);
		const when = entries[at]?.when ?? 0;
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the four columns, and a second run of the migrations changes nothing", () => {
		const db = fresh();
		runMigrations(db);
		expect(column(db, "stack", "box")).toEqual({
			type: "TEXT",
			required: 1,
			fallback: "'local'",
		});
		for (const [table, name] of [
			["job", "box"],
			["job", "remote"],
			["audit", "box"],
		])
			expect(column(db, table as string, name as string)).toEqual({
				type: "TEXT",
				required: 0,
				fallback: null,
			});
	});

	test("a stack that was there is on this server", () => {
		const db = fresh();
		db.$client
			.prepare(
				`insert into stack (id, name, source_kind, source, tags, auto_deploy, restart_policy, hooks, limits, created_at, updated_at)
				 values ('a', 'web', 'inline', '{}', '[]', '{}', 'compose', '{}', '{}', 1, 1)`,
			)
			.run();
		expect(db.$client.prepare("select box from stack").pluck().get()).toBe(
			"local",
		);
	});
});
