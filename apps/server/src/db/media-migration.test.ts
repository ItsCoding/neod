import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0052 (TV versions for Jellyfin): the `media_item` table.
const TAG = "0052_media";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function fresh() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
}

describe(`migration ${TAG}`, () => {
	test("is in the journal with a later `when` than its predecessor and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(readdirSync(drizzleDir)).toContain(`${TAG}.sql`);
	});

	test("its `when` is above every migration of the other branches (drizzle skips an entry whose `when` is not above the newest applied one)", () => {
		// the highest `when` on feat/state-encryption (0056_vm_backup_repo_dir, renumbered from 0051 when main was merged in) and feat/drop (0053_drop)
		const OTHER_BRANCHES_MAX = 1793500051000;
		const entry = journal().entries.find((e) => e.tag === TAG);
		expect(entry?.when).toBeGreaterThan(OTHER_BRANCHES_MAX);
	});

	test("creates the table with its columns and a unique index on the path", () => {
		const db = fresh();
		expect(
			db.$client
				.prepare(
					"select name from pragma_table_info('media_item') order by cid",
				)
				.pluck()
				.all(),
		).toEqual([
			"id",
			"stack",
			"bind_host",
			"rel_path",
			"size",
			"mtime_ms",
			"probe_json",
			"verdict_json",
			"status",
			"status_detail",
			"progress",
			"queued_at",
			"part_job",
			"updated_at",
		]);
		const insert = db.$client.prepare(
			"insert into media_item (id, stack, bind_host, rel_path, size, mtime_ms, probe_json, verdict_json, status, updated_at) values (?, 'jf', '/m', 'a/b.mkv', 1, 2, '{}', '{}', 'needs', 3)",
		);
		insert.run("one");
		expect(() => insert.run("two")).toThrow(/UNIQUE/);
	});
});
