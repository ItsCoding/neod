import {
	cpSync,
	mkdtempSync,
	readdirSync,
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

// Migration 0053 (neo Drop): the Drop tables and the `kind` column of `api_token`.
const TAG = "0053_drop";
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

const indexes = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_index_list('${table}') order by name`)
		.pluck()
		.all();

function fresh() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
}

describe(`migration ${TAG}`, () => {
	test("is in the journal after 0052 with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0052_media");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(readdirSync(drizzleDir)).toContain(`${TAG}.sql`);
	});

	test("creates every table with its columns", () => {
		const db = fresh();
		expect(columns(db, "drop_item")).toEqual([
			"id",
			"kind",
			"name",
			"size",
			"rel_path",
			"text",
			"origin_by",
			"origin_device_id",
			"origin_room_id",
			"origin_link_id",
			"origin_label",
			"created_at",
			"kept",
			"expires_at",
			"deleted_at",
			"file_count",
			"hidden",
		]);
		expect(columns(db, "drop_device")).toEqual([
			"id",
			"session_id",
			"name",
			"user_agent",
			"created_at",
			"last_seen_at",
		]);
		expect(columns(db, "drop_upload")).toEqual([
			"id",
			"owner",
			"kind",
			"name",
			"declared_size",
			"received",
			"rel_paths",
			"staging_dir",
			"created_at",
			"committed_at",
			"item_id",
		]);
		expect(columns(db, "drop_link")).toEqual([
			"id",
			"token_hash",
			"kind",
			"item_id",
			"title",
			"password_hash",
			"expires_at",
			"cap_bytes",
			"used_bytes",
			"uses",
			"last_used_at",
			"revoked_at",
			"created_at",
		]);
		expect(columns(db, "drop_room")).toEqual([
			"id",
			"token_hash",
			"title",
			"password_hash",
			"expires_at",
			"cap_bytes",
			"used_bytes",
			"direct_allowed",
			"closed_at",
			"created_at",
		]);
		expect(columns(db, "drop_room_member")).toEqual([
			"id",
			"room_id",
			"label",
			"joined_at",
			"last_seen_at",
		]);
	});

	test("has the indexes", () => {
		const db = fresh();
		expect(indexes(db, "drop_item")).toEqual(
			expect.arrayContaining([
				"drop_item_created_idx",
				"drop_item_expires_idx",
			]),
		);
		expect(indexes(db, "drop_link")).toContain("drop_link_token_hash_unique");
		expect(indexes(db, "drop_room")).toContain("drop_room_token_hash_unique");
		expect(indexes(db, "drop_device")).toContain("drop_device_session_unique");
	});

	test("token hashes and device sessions are unique", () => {
		const db = fresh();
		const link = db.$client.prepare(
			"insert into drop_link (id, token_hash, kind, title, expires_at, created_at) values (?, ?, 'upload', 't', 9, 1)",
		);
		link.run("a", "h1");
		expect(() => link.run("b", "h1")).toThrow(/UNIQUE/);
		const device = db.$client.prepare(
			"insert into drop_device (id, session_id, name, user_agent, created_at, last_seen_at) values (?, ?, 'x', 'ua', 1, 1)",
		);
		device.run("d1", "s1");
		expect(() => device.run("d2", "s1")).toThrow(/UNIQUE/);
	});

	test("an api_token gets a kind, and rows that existed before are 'mcp'", () => {
		// A database at 0052 (a copy of the folder with a journal that stops there), a token, then the whole journal.
		const old = mkdtempSync(join(tmpdir(), "neo-mig-"));
		cleanup.push(() => rmSync(old, { recursive: true, force: true }));
		cpSync(drizzleDir, old, { recursive: true });
		const meta = JSON.parse(
			readFileSync(join(old, "meta", "_journal.json"), "utf8"),
		) as { entries: { tag: string }[] };
		// the old copy ends before the Drop migration: it and every later entry (the state-lock migrations 0054 to 0056 follow it) are cut off, because drizzle
		// skips an entry whose `when` is not above the newest applied one
		meta.entries = meta.entries.filter((e) => e.tag < TAG);
		writeFileSync(join(old, "meta", "_journal.json"), JSON.stringify(meta));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: old });
		expect(columns(db, "api_token")).not.toContain("kind");
		db.$client
			.prepare(
				"insert into api_token (id, name, hash, prefix, ceiling, created_at) values ('a', 'laptop', 'h', 'abcdefgh', 'read', 1)",
			)
			.run();
		migrate(db, { migrationsFolder: drizzleDir });
		expect(columns(db, "api_token")).toContain("kind");
		expect(db.$client.prepare("select kind from api_token").pluck().get()).toBe(
			"mcp",
		);
	});

	test("a second run of the migrator is a no-op", () => {
		const db = fresh();
		migrate(db, { migrationsFolder: drizzleDir });
		expect(
			db.$client.prepare("select count(*) from drop_item").pluck().get(),
		).toBe(0);
	});
});
