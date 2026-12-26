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
import { migrateUpTo } from "../../test/notes-today.js";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0062 (passkeys): the `passkey` table, `login_approval.method`, the two account flags of `owner`. 0061 comes first.
const BEFORE_REQUESTS = "0158_memory_imported_draw";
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

/** A database migrated up to and including 0061, as an install before this feature has it. */
function dbAt0061() {
	const dir = mkdtempSync(join(tmpdir(), "neo-at-0061-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const all = journal();
	const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0061");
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
	return { db, all };
}

describe("migration 0062_passkeys", () => {
	test("is in the journal right after 0061, with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0062_passkeys");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBe(1793500062000);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at - 1]?.tag).toBe("0061_apps");
	});

	test("a database at 0061 with an owner and a waiting approval: the new columns and table appear, the rows read their defaults", () => {
		const { db, all } = dbAt0061();
		const sql = db.$client;
		sql
			.prepare(
				"insert into owner (id, password_hash, created_at) values ('o1', 'x', 1)",
			)
			.run();
		sql
			.prepare(
				"insert into login_approval (id, challenge_hash, ip_hash, device_name, network, via, created_at, expires_at) values (1, 'c', 'i', 'Safari on macOS', 'lan', 'button', 1, 2)",
			)
			.run();

		// 0159 empties the waiting approval, so only up to there
		migrateUpTo(db, BEFORE_REQUESTS);
		migrateUpTo(db, BEFORE_REQUESTS);

		expect(columns(db, "passkey")).toEqual([
			"id",
			"credential_id",
			"public_key",
			"counter",
			"transports",
			"device_type",
			"backed_up",
			"rp_id",
			"name",
			"created_at",
			"last_used_at",
			"last_used_network",
			"counter_alert_at",
		]);
		expect(
			sql
				.prepare(
					"select method, passkey_id, with_code from login_approval where id = 1",
				)
				.get(),
		).toEqual({ method: "password", passkey_id: null, with_code: 0 });
		expect(
			sql
				.prepare(
					"select passwordless, code_with_passkey as codeWithPasskey from owner where id = 'o1'",
				)
				.get(),
		).toEqual({ passwordless: 0, codeWithPasskey: 0 });
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.findIndex((e) => e.tag === BEFORE_REQUESTS) + 1);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});

	test("the last row of one audit action is read through an index, not a scan", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const plan = db.$client
			.prepare(
				"explain query plan select ts from audit where action = 'passkey.code-off' order by ts desc limit 1",
			)
			.all() as Array<{ detail: string }>;
		expect(plan.map((p) => p.detail).join(" ")).toMatch(/audit_action_ts_idx/);
		expect(plan.map((p) => p.detail).join(" ")).not.toMatch(/SCAN audit/);
	});

	test("a credential id is unique", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const insert = db.$client.prepare(
			"insert into passkey (id, credential_id, public_key, device_type, backed_up, rp_id, name, created_at) values (?, 'same', x'0102', 'singleDevice', 0, 'example.test', 'MacBook', 1)",
		);
		insert.run("p1");
		expect(() => insert.run("p2")).toThrow(/UNIQUE/i);
	});

	test("a new passkey starts with counter 0 and no use", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.$client
			.prepare(
				"insert into passkey (id, credential_id, public_key, device_type, backed_up, rp_id, name, created_at) values ('p1', 'c1', x'0102', 'multiDevice', 1, 'example.test', 'iPhone', 5)",
			)
			.run();
		expect(
			db.$client
				.prepare(
					"select counter, last_used_at as lastUsedAt, last_used_network as lastUsedNetwork, counter_alert_at as counterAlertAt, transports from passkey where id = 'p1'",
				)
				.get(),
		).toEqual({
			counter: 0,
			lastUsedAt: null,
			lastUsedNetwork: null,
			counterAlertAt: null,
			transports: null,
		});
	});
});
