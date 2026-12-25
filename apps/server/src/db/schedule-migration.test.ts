import { afterEach, describe, expect, test } from "vitest";
import { migrateUpTo } from "../../test/notes-today.js";
import { runMigrations } from "./migrate.js";
import { type Db, openDb } from "./open.js";

const cleanup: Db[] = [];
afterEach(() => {
	for (const db of cleanup.splice(0)) db.$client.close();
});

describe("migration 0143_schedule", () => {
	test("adds the table of the scheduler, can run again and leaves the rest", () => {
		const db = openDb(":memory:");
		cleanup.push(db);
		migrateUpTo(db, "0142_notes_databases");
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values ('k', '1', 1)",
			)
			.run();
		runMigrations(db);
		runMigrations(db);
		const run = () =>
			db.$client
				.prepare(
					"insert into schedule_item (kind, key, at, payload) values ('k', 'a', 1, '{}')",
				)
				.run();
		run();
		// one row per kind and key: what was claimed cannot be added again
		expect(run).toThrow(/UNIQUE/);
		expect(db.$client.prepare("select * from schedule_item").all()).toEqual([
			{
				kind: "k",
				key: "a",
				at: 1,
				payload: "{}",
				claimed_at: null,
				result: null,
			},
		]);
		expect(
			db.$client.prepare("select count(*) from setting").pluck().get(),
		).toBeGreaterThan(0);
	});
});
