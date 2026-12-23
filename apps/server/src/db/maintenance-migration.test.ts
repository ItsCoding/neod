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

// Migration 0039 (Maintenance M1): the VM check table. Written with IF NOT EXISTS, so running it again keeps every row.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0039_maintenance_vm", () => {
	test("is in the journal right after 0038 with a later `when`, and idx is its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0039_maintenance_vm");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0038_assistant");
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
	});

	test("creates maint_vm_check with its columns", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		expect(
			db.$client
				.prepare(
					"select name from pragma_table_info('maint_vm_check') order by cid",
				)
				.pluck()
				.all(),
		).toEqual([
			"machine_id",
			"collected_at",
			"data_at",
			"status",
			"reason",
			"os_release",
			"lists_age_ms",
			"updates",
			"reboot_required",
			"dpkg_status",
		]);
	});

	test("a database at exactly 0038, with rows in it, takes 0039 and keeps its rows; rerunning changes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0038-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const all = journal();
		const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0038");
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
		const sql = db.$client;
		const tables = () =>
			sql
				.prepare("select name from sqlite_master where type = 'table'")
				.pluck()
				.all() as string[];
		expect(tables()).not.toContain("maint_vm_check");
		sql
			.prepare(
				"insert into setting (key, value, updated_at) values ('keep', '\"me\"', 1)",
			)
			.run();
		const kept = sql.prepare("select * from setting").all();

		runMigrations(db);
		runMigrations(db);

		expect(tables()).toContain("maint_vm_check");
		// the one row an upgrade writes by itself (0094); what was there stays as it was
		expect(sql.prepare("select * from setting").all()).toEqual([
			...kept,
			{
				key: "backup.keep-since",
				value: expect.stringMatching(/^\d{13}$/),
				updated_at: expect.any(Number),
			},
		]);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.length);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});

	test("the SQL can run again on a database that has the table, keeping its rows", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.$client
			.prepare(
				"insert into maint_vm_check (machine_id, collected_at, status) values ('m', 1, 'ok')",
			)
			.run();
		const sql = readFileSync(
			join(drizzleDir, "0039_maintenance_vm.sql"),
			"utf8",
		);
		db.$client.exec(sql.replaceAll("--> statement-breakpoint", ""));
		expect(
			db.$client.prepare("select count(*) from maint_vm_check").pluck().get(),
		).toBe(1);
	});
});
