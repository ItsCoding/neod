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

// Migration 0043 (Network flows): four tables, nothing else touched. 0042 (assistant web) comes first.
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

describe("migration 0043_netflows", () => {
	test("is in the journal right after 0042, with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0043_netflows");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.when).toBeGreaterThan(1793500042000);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at - 1]?.tag).toBe("0042_assistant_web");
	});

	test("creates the four tables with their columns", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		expect(columns(db, "flow_bucket")).toEqual([
			"bucket",
			"owner",
			"direction",
			"peer_ip",
			"port",
			"proto",
			"owner_label",
			"owner_kind",
			"peer_name",
			"name_source",
			"scope",
			"bytes_in",
			"bytes_out",
			"connections",
			"first_seen",
			"last_seen",
			"country",
			"as_org",
			"lat",
			"lon",
			"lossy",
		]);
		expect(columns(db, "flow_daily")).toContain("day");
		expect(columns(db, "flow_daily")).toContain("scope");
		expect(columns(db, "flow_seen")).toEqual([
			"owner",
			"key",
			"basis",
			"first_seen",
			"last_seen",
			"learned",
			"dismissed",
		]);
		expect(columns(db, "flow_alert")).toEqual(["owner", "updated_at"]);
	});

	test("the bucket key is the minute, owner, direction, peer, port and protocol, and the indexes exist", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const names = db.$client
			.prepare("select name from sqlite_master where type = 'index'")
			.pluck()
			.all() as string[];
		for (const n of [
			"flow_bucket_owner_idx",
			"flow_bucket_peer_idx",
			"flow_daily_owner_idx",
			"flow_daily_peer_idx",
			"flow_seen_last_idx",
			"flow_seen_first_idx",
		])
			expect(names).toContain(n);
		const insert = db.$client.prepare(
			"insert into flow_bucket (bucket, owner, direction, peer_ip, port, proto, owner_label, owner_kind, peer_name, name_source, scope, first_seen, last_seen) values (1, 'unit:neo', 'out', '1.1.1.1', 443, 'tcp', 'neo', 'unit', 'x', 'ip', 'internet', 1, 1)",
		);
		insert.run();
		expect(() => insert.run()).toThrow(/UNIQUE|PRIMARY/);
	});

	test("a database at 0042 takes 0043 and keeps its data; running twice changes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0042-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const all = journal();
		const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0042");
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
		expect(sql.prepare("select count(*) from flow_bucket").pluck().get()).toBe(
			0,
		);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.length);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});
});
