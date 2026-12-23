import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0081: the boxes and their adoptions.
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

describe("migration 0081_boxes", () => {
	test("is in the journal after the signed-update migration with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0081_boxes");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0080_neo_update_signed");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds both tables, empty, and running twice is fine", () => {
		const db = fresh();
		runMigrations(db);
		const columns = (table: string) =>
			db.$client
				.prepare(`select name from pragma_table_info('${table}') order by cid`)
				.pluck()
				.all();
		expect(columns("box")).toEqual([
			"id",
			"name",
			"color",
			"address",
			"port",
			"host_key",
			"machine_id",
			"mac",
			"release",
			"terminal_enabled",
			"created_at",
			"last_seen_at",
		]);
		expect(columns("box_adoption")).toEqual([
			"id",
			"secret_hash",
			"expires_at",
			"used_at",
			"name",
			"color",
			"control_public",
			"terminal_public",
			"release_file",
			"release_sha256",
			"script",
			"state",
			"failure",
			"created_at",
		]);
		expect(db.$client.prepare("select count(*) from box").pluck().get()).toBe(
			0,
		);
	});

	test("a name is unique whatever its case, and so is a machine id", () => {
		const db = fresh();
		const insert = db.$client.prepare(
			"insert into box (id, name, color, address, port, host_key, machine_id, created_at) values (?, ?, 'blue', '192.168.1.20', 22, 'ssh-ed25519 AAAA', ?, 1)",
		);
		insert.run("box-00000001", "Box-2", "a".repeat(32));
		expect(() => insert.run("box-00000002", "box-2", "b".repeat(32))).toThrow();
		expect(() => insert.run("box-00000003", "other", "a".repeat(32))).toThrow();
	});
});
