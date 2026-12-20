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

// Migration 0058 (Network app): two tables and three indexes, nothing else touched. 0057 (speed test) comes first.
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

describe("migration 0058_lan", () => {
	test("is in the journal right after 0057, with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0058_lan");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at - 1]?.tag).toBe("0057_speedtest");
	});

	test("creates both tables with their columns and indexes", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		expect(columns(db, "lan_device")).toEqual([
			"mac",
			"name",
			"auto_name",
			"auto_source",
			"maker",
			"kind",
			"note",
			"pinned",
			"manual",
			"known",
			"private_mac",
			"first_seen",
			"last_seen",
			"last_ipv4",
			"ipv6",
			"graph_x",
			"graph_y",
			"names_checked_at",
		]);
		expect(columns(db, "lan_presence")).toEqual(["id", "mac", "from", "to"]);
		const names = db.$client
			.prepare("select name from sqlite_master where type = 'index'")
			.pluck()
			.all() as string[];
		expect(names).toContain("lan_device_last_seen_idx");
		expect(names).toContain("lan_presence_mac_from_idx");
	});

	test("a database at 0057 takes 0058 and keeps its data; running twice changes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0057-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const all = journal();
		const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0057");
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
		expect(sql.prepare("select count(*) from lan_device").pluck().get()).toBe(
			0,
		);
		expect(sql.prepare("select count(*) from lan_presence").pluck().get()).toBe(
			0,
		);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.length);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});
});
