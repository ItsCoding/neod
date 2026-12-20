import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0064 (other servers over SSH): `backup_server`. 0063 comes first.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const columns = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}') order by cid`)
		.pluck()
		.all();

function dbAt0063() {
	const dir = mkdtempSync(join(tmpdir(), "neo-at-0063-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const all = journal();
	const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0063");
	mkdirSync(join(dir, "meta"));
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...all, entries: old }),
	);
	for (const e of old)
		copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	migrate(db, { migrationsFolder: dir });
	return db;
}

describe("migration 0064_backup_servers", () => {
	test("is in the journal right after 0063, with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0064_backup_servers");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at - 1]?.tag).toBe("0063_backup_items");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
	});

	test("a fresh database has the table, and running again changes nothing", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		expect(columns(db, "backup_server")).toEqual([
			"id",
			"name",
			"address",
			"port",
			"user",
			"host_key_type",
			"host_key_fingerprint",
			"host_key",
			"system",
			"rights",
			"last_test",
			"created_at",
			"updated_at",
			// 0066 (the scan of other servers)
			"last_scan",
			"scan_ignored",
		]);
	});

	test("an install at 0063 keeps its items and gets the table; names are unique ignoring case", () => {
		const db = dbAt0063();
		db.$client
			.prepare(
				"insert into backup_item (id, kind, name, config, created_at, updated_at) values ('fld-1', 'host-folders', 'etc', '{}', 1, 1)",
			)
			.run();
		runMigrations(db);
		expect(
			db.$client.prepare("select count(*) from backup_item").pluck().get(),
		).toBe(2);
		const insert = db.$client.prepare(
			"insert into backup_server (id, name, address, port, user, created_at, updated_at) values (?, ?, 'example.org', 22, 'backup', 1, 1)",
		);
		insert.run("srv-000000000001", "Example");
		expect(() => insert.run("srv-000000000002", "example")).toThrow(/UNIQUE/);
	});
});
