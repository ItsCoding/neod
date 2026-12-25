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

// The side table that marks a session made over plain http from another machine. Found by tag, so a renumber changes the
// file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const { entries } = journal;
const at = entries.findIndex((e) => e.tag.endsWith("_session_transport"));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** A database as an install before this migration has it. */
function dbBefore() {
	const dir = mkdtempSync(join(tmpdir(), "neo-before-transport-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const old = entries.slice(0, at);
	mkdirSync(join(dir, "meta"));
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...journal, entries: old }),
	);
	for (const e of old)
		copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	migrate(db, { migrationsFolder: dir });
	db.$client
		.prepare(
			"insert into owner (id, password_hash, created_at) values ('owner', 'h', 1)",
		)
		.run();
	return db;
}

describe("migration session_transport", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag === "0131_signin_provider"),
		);
		expect(entries[at]?.idx).toBe(at);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("the sessions that were there stay, without a mark; a second run changes nothing", () => {
		const db = dbBefore();
		db.$client
			.prepare(
				`insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at, ip)
				 values ('s1', 'h', 'owner', 1, 1, 2, '192.168.1.20')`,
			)
			.run();
		runMigrations(db);
		runMigrations(db);
		expect(db.$client.prepare("select id from session").all()).toEqual([
			{ id: "s1" },
		]);
		expect(db.$client.prepare("select * from session_transport").all()).toEqual(
			[],
		);
	});

	test("a mark goes with its session", () => {
		const db = dbBefore();
		runMigrations(db);
		db.$client
			.prepare(
				`insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at, ip)
				 values ('s1', 'h', 'owner', 1, 1, 2, '192.168.1.20')`,
			)
			.run();
		db.$client
			.prepare("insert into session_transport (session_id) values ('s1')")
			.run();
		db.$client.prepare("delete from session where id = 's1'").run();
		expect(db.$client.prepare("select * from session_transport").all()).toEqual(
			[],
		);
	});
});
