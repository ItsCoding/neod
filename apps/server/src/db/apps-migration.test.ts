import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0061 (apps): five columns on `image_project`, nothing else touched. It does not depend on 0059 (the sign-in
// migration of another branch), so the test does not say what comes right before it.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const TAG = "0061_apps";
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const open = () => {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	return db;
};

describe("migration 0061_apps", () => {
	test("is in the journal after 0058 with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		const lan = entries.findIndex((e) => e.tag === "0058_lan");
		expect(lan).toBeGreaterThan(0);
		expect(at).toBeGreaterThan(lan);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the five columns to image_project and keeps the old ones", () => {
		const db = open();
		runMigrations(db);
		expect(
			db.$client
				.prepare("select name from pragma_table_info('image_project')")
				.pluck()
				.all(),
		).toEqual([
			"id",
			"name",
			"dockerfile",
			"build_args",
			"created_at",
			"updated_at",
			"folder",
			"app_template",
			"app_state",
			"offload_share",
			"last_activity_at",
		]);
	});

	test("an existing project is not an app: folder and template null, state local, no activity", () => {
		const db = open();
		runMigrations(db);
		db.$client
			.prepare(
				"insert into image_project (id, name, created_at, updated_at) values ('p1', 'hello', 1, 1)",
			)
			.run();
		expect(
			db.$client
				.prepare(
					"select folder, app_template, app_state, offload_share, last_activity_at from image_project",
				)
				.get(),
		).toEqual({
			folder: null,
			app_template: null,
			app_state: "local",
			offload_share: null,
			last_activity_at: null,
		});
	});
});
