import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0047 (API tokens): the `api_token` and `api_token_call` tables.
const TAG = "0047_api_tokens";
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

const insertToken = (
	db: ReturnType<typeof openDb>,
	id: string,
	name: string,
	hash: string,
	revokedAt: number | null = null,
) =>
	db.$client
		.prepare(
			"insert into api_token (id, name, hash, prefix, ceiling, created_at, revoked_at) values (?, ?, ?, 'abcdefgh', 'read', 1, ?)",
		)
		.run(id, name, hash, revokedAt);

describe(`migration ${TAG}`, () => {
	test("is in the journal after 0046 with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0046_auto_update");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(readdirSync(drizzleDir)).toContain(`${TAG}.sql`);
	});

	test("creates both tables with their columns and indexes", () => {
		const db = fresh();
		expect(columns(db, "api_token")).toEqual([
			"id",
			"name",
			"hash",
			"prefix",
			"ceiling",
			"allow_shell",
			"expires_at",
			"created_at",
			"last_used_at",
			"last_source",
			"revoked_at",
			// Added by 0053_drop.
			"kind",
		]);
		expect(columns(db, "api_token_call")).toEqual([
			"id",
			"token_id",
			"at",
			"tool",
			"summary",
			"outcome",
			"reason",
			"source",
		]);
		expect(indexes(db, "api_token")).toEqual(
			expect.arrayContaining([
				"api_token_hash_unique",
				"api_token_name_active_unique",
			]),
		);
		expect(indexes(db, "api_token_call")).toContain("api_token_call_token_idx");
	});

	test("the hash is unique, and the name is unique among tokens that are not revoked", () => {
		const db = fresh();
		insertToken(db, "a", "laptop", "h1");
		expect(() => insertToken(db, "b", "other", "h1")).toThrow(/UNIQUE/);
		expect(() => insertToken(db, "c", "laptop", "h2")).toThrow(/UNIQUE/);
		db.$client
			.prepare("update api_token set revoked_at = 5 where id = 'a'")
			.run();
		insertToken(db, "c", "laptop", "h2");
		// Two revoked tokens may share a name.
		insertToken(db, "d", "old", "h3", 7);
		insertToken(db, "e", "old", "h4", 8);
	});

	test("deleting a token deletes its calls", () => {
		const db = fresh();
		insertToken(db, "a", "laptop", "h1");
		insertToken(db, "b", "phone", "h2");
		const call = db.$client.prepare(
			"insert into api_token_call (token_id, at, tool, summary, outcome) values (?, 1, 'stacks_list', 'stacks_list', 'ran')",
		);
		call.run("a");
		call.run("b");
		db.$client.prepare("delete from api_token where id = 'a'").run();
		expect(
			db.$client.prepare("select token_id from api_token_call").pluck().all(),
		).toEqual(["b"]);
	});

	test("a second run of the migrator is a no-op", () => {
		const db = fresh();
		migrate(db, { migrationsFolder: drizzleDir });
		expect(
			db.$client.prepare("select count(*) from api_token").pluck().get(),
		).toBe(0);
	});
});
