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
import { openDb } from "./open.js";

// The code of a waiting approval, in its own table. Found by tag, so a renumber changes the file name and the journal only.
const BEFORE_REQUESTS = "0158_memory_imported_draw";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const { entries } = journal;
const at = entries.findIndex((e) => e.tag.endsWith("_login_approval_code"));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** A database as an install before this migration has it. */
function dbBefore() {
	const dir = mkdtempSync(join(tmpdir(), "neo-before-code-"));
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
	return db;
}

describe("migration login_approval_code", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag === "0132_session_transport"),
		);
		expect(entries[at]?.idx).toBe(at);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("an approval that was waiting stays, without a code; a second run changes nothing", () => {
		const db = dbBefore();
		db.$client
			.prepare(
				`insert into login_approval (id, challenge_hash, ip_hash, device_name, network, via, created_at, expires_at)
				 values (1, 'c', 'i', 'Browser', 'lan', 'cli', 1, 2)`,
			)
			.run();
		// 0159 empties the table, so only up to there
		migrateUpTo(db, BEFORE_REQUESTS);
		migrateUpTo(db, BEFORE_REQUESTS);
		expect(db.$client.prepare("select id from login_approval").all()).toEqual([
			{ id: 1 },
		]);
		expect(
			db.$client.prepare("select * from login_approval_mark").all(),
		).toEqual([]);
	});
});
