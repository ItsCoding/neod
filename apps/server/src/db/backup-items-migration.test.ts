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

// Migration 0063 (backup items): `backup_item` (seeded with neo), `backup_run`, `docker_backup_run.trigger`. 0062 comes first.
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

/** A database migrated up to and including 0062, as an install before this feature has it. */
function dbAt0062() {
	const dir = mkdtempSync(join(tmpdir(), "neo-at-0062-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const all = journal();
	const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0062");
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

describe("migration 0063_backup_items", () => {
	test("is in the journal right after 0062, with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0063_backup_items");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBe(1793500063000);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at - 1]?.tag).toBe("0062_passkeys");
	});

	test("a fresh database has the tables, the neod row, and is idempotent", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		expect(columns(db, "backup_item")).toEqual([
			"id",
			"kind",
			"ref",
			"name",
			"enabled",
			"schedule",
			"config",
			"created_at",
			"updated_at",
		]);
		expect(columns(db, "backup_run")).toEqual([
			"id",
			"item_id",
			"kind",
			"trigger",
			"started_at",
			"finished_at",
			"result",
			"bytes",
			"added_bytes",
			"snapshot_id",
			"consistency",
			"verified_at",
			"error",
			"pruned",
			"job_id",
			// 0067 (space used per run)
			"kept_bytes",
			// 0071 (files a run could not read)
			"warnings",
		]);
		expect(columns(db, "docker_backup_run")).toContain("trigger");
		const rows = db.$client.prepare("select * from backup_item").all() as {
			id: string;
			kind: string;
			enabled: number;
			schedule: string | null;
			config: string;
		}[];
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: "neo",
			kind: "neo",
			enabled: 1,
			schedule: null,
			config: "{}",
		});
	});

	test("a database at 0062 with VM and Docker history keeps every row; the new things appear around it", () => {
		const db = dbAt0062();
		const sql = db.$client;
		sql
			.prepare(
				"insert into vm_backup (id, machine_uuid, machine_name, mount, path, kind, state, started_at, finished_at, bytes, firmware_encrypted, format) values ('b1', 'u1', 'web', 'nas', 'f/m/20260101-000000', 'scheduled', 'succeeded', 10, 20, 5, 0, 'folder')",
			)
			.run();
		sql
			.prepare(
				"insert into backup_schedule (machine_uuid, enabled, schedule, retention, target, updated_at) values ('u1', 1, '{}', '{}', '{}', 1)",
			)
			.run();
		sql
			.prepare(
				"insert into backup_stack (stack_id, config, updated_at) values ('s1', '{}', 1)",
			)
			.run();
		sql
			.prepare(
				"insert into docker_backup_run (id, job_id, stack_id, kind, at, result, snapshot_id, bytes_added) values ('r1', 'job1', 's1', 'backup', 100, 'succeeded', 'abcd', 7)",
			)
			.run();
		sql
			.prepare(
				"insert into docker_backup_run (id, job_id, kind, at, result) values ('r2', 'job2', 'maintain', 200, 'running')",
			)
			.run();

		runMigrations(db);
		runMigrations(db);

		expect(sql.prepare("select count(*) from vm_backup").pluck().get()).toBe(1);
		expect(
			sql.prepare("select count(*) from backup_schedule").pluck().get(),
		).toBe(1);
		expect(sql.prepare("select count(*) from backup_stack").pluck().get()).toBe(
			1,
		);
		// the old Docker rows read as before, with no trigger
		expect(
			sql
				.prepare(
					"select id, result, snapshot_id, bytes_added, trigger from docker_backup_run order by at",
				)
				.all(),
		).toEqual([
			{
				id: "r1",
				result: "succeeded",
				snapshot_id: "abcd",
				bytes_added: 7,
				trigger: null,
			},
			{
				id: "r2",
				result: "running",
				snapshot_id: null,
				bytes_added: null,
				trigger: null,
			},
		]);
		// nothing moved into the new tables except the neo item
		expect(sql.prepare("select count(*) from backup_run").pluck().get()).toBe(
			0,
		);
		expect(sql.prepare("select id from backup_item").pluck().all()).toEqual([
			"neo",
		]);
	});

	test("a neod row the owner changed is not overwritten by a second run", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.$client
			.prepare("update backup_item set enabled = 0 where id = 'neo'")
			.run();
		runMigrations(db);
		expect(
			db.$client
				.prepare("select enabled from backup_item where id = 'neo'")
				.pluck()
				.get(),
		).toBe(0);
	});
});
