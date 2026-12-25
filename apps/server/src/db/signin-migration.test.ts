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

// Migration 0059 (sign-in per network): session columns, `login_device`, `login_approval`; every live session ends. 0058 comes first.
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

/** A database migrated up to and including 0058, as an install before this feature has it. */
function dbAt0058() {
	const dir = mkdtempSync(join(tmpdir(), "neo-at-0058-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const all = journal();
	const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0058");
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

describe("migration 0059_signin", () => {
	test("is in the journal right after 0058, with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0059_signin");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at - 1]?.tag).toBe("0058_lan");
	});

	test("adds the session columns and creates both tables", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const session = columns(db, "session");
		expect(session).toEqual(
			expect.arrayContaining([
				"network",
				"device_id",
				"critical_at",
				// 0060
				"ended_by",
			]),
		);
		expect(columns(db, "login_device")).toEqual([
			"id",
			"token_hash",
			"name",
			"created_at",
			"approved_at",
			"approved_via",
			"last_seen_at",
			"last_network",
			"revoked_at",
			// 0159
			"approved_by",
		]);
		expect(columns(db, "login_approval")).toEqual([
			"id",
			"challenge_hash",
			"ip_hash",
			"device_name",
			"network",
			"via",
			"created_at",
			"expires_at",
			"approved_at",
			"approved_via",
			// 0062
			"method",
			"passkey_id",
			"with_code",
		]);
	});

	test("a database at 0058 with two live sessions: both end, the rest stays; running twice changes nothing", () => {
		const { db, all } = dbAt0058();
		const sql = db.$client;
		sql
			.prepare(
				"insert into owner (id, password_hash, created_at) values ('o1', 'x', 1)",
			)
			.run();
		const insert = sql.prepare(
			"insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at, revoked_at) values (?, ?, 'o1', 1, 1, 99999999999999, ?)",
		);
		insert.run("live1", "h1", null);
		insert.run("live2", "h2", null);
		insert.run("old", "h3", 1234);
		sql
			.prepare(
				"insert into setting (key, value, updated_at) values ('k', '1', 5)",
			)
			.run();
		const before = Date.now();

		runMigrations(db);
		runMigrations(db);

		const rows = sql
			.prepare("select id, revoked_at as revokedAt from session order by id")
			.all() as { id: string; revokedAt: number }[];
		expect(rows.map((r) => r.id)).toEqual(["live1", "live2", "old"]);
		for (const r of rows.filter((x) => x.id !== "old")) {
			expect(r.revokedAt).toBeGreaterThanOrEqual(before - 2000);
			expect(r.revokedAt).toBeLessThanOrEqual(Date.now() + 2000);
		}
		// A session that had ended keeps its own time.
		expect(rows.find((r) => r.id === "old")?.revokedAt).toBe(1234);
		// The old rows have no network and no device: they could never validate.
		expect(
			sql
				.prepare(
					"select count(*) from session where network is not null or device_id is not null or critical_at is not null",
				)
				.pluck()
				.get(),
		).toBe(0);
		expect(
			sql.prepare("select value from setting where key = 'k'").get(),
		).toEqual({ value: "1" });
		expect(sql.prepare("select count(*) from login_device").pluck().get()).toBe(
			0,
		);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.length);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});

	test("a second login_approval row is refused", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const insert = db.$client.prepare(
			"insert into login_approval (id, challenge_hash, ip_hash, device_name, network, via, created_at, expires_at) values (?, 'c', 'i', 'Safari on macOS', 'lan', 'button', 1, 2)",
		);
		insert.run(1);
		expect(() => insert.run(2)).toThrow(/CHECK|constraint/i);
		expect(() => insert.run(1)).toThrow(/UNIQUE|constraint/i);
	});

	test("a login_device cookie hash is unique", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const insert = db.$client.prepare(
			"insert into login_device (id, token_hash, name, created_at, approved_at, approved_via) values (?, 'same', 'Browser', 1, 1, 'cli')",
		);
		insert.run("d1");
		expect(() => insert.run("d2")).toThrow(/UNIQUE/i);
	});
});
