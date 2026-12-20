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

// Migration 0057 (speed test): one table and one index, nothing else touched. 0056 (VM backup repo dir) comes first.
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

describe("migration 0057_speedtest", () => {
	test("is in the journal right after 0056, with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0057_speedtest");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at - 1]?.tag).toBe("0056_vm_backup_repo_dir");
	});

	test("creates the table with its columns and the started_at index", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		expect(columns(db, "speedtest_run")).toEqual([
			"id",
			"started_at",
			"finished_at",
			"trigger",
			"status",
			"error",
			"down_bps",
			"up_bps",
			"latency_ms",
			"jitter_ms",
			"latency_down_ms",
			"jitter_down_ms",
			"latency_up_ms",
			"jitter_up_ms",
			"loss",
			"loss_reason",
			"ip_version",
			"colo",
			"colo_city",
			"colo_lat",
			"colo_lon",
			"city",
			"country",
			"asn",
			"public_ip",
			"client_lat",
			"client_lon",
			"bytes_down",
			"bytes_up",
			"scores",
			"points",
		]);
		const names = db.$client
			.prepare("select name from sqlite_master where type = 'index'")
			.pluck()
			.all() as string[];
		expect(names).toContain("speedtest_run_started_idx");
	});

	test("a database at 0056 takes 0057 and keeps its data; running twice changes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0056-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const all = journal();
		const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0056");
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
		sql
			.prepare(
				"insert into setting (key, value, updated_at) values ('k', '1', 5)",
			)
			.run();

		runMigrations(db);
		runMigrations(db);

		expect(
			sql.prepare("select value from setting where key = 'k'").get(),
		).toEqual({ value: "1" });
		expect(
			sql.prepare("select count(*) from speedtest_run").pluck().get(),
		).toBe(0);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.length);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});
});
