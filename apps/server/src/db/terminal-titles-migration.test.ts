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

// Migration 0093: whether the owner named a terminal session, the Git repository around its folder and the session’s number.
// Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const { entries } = journal;
const at = entries.findIndex((e) => e.tag.endsWith("_terminal_titles"));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** A database as an install before this migration has it. */
function dbBefore() {
	const dir = mkdtempSync(join(tmpdir(), "neo-before-titles-"));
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

describe("migration terminal_titles", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag === "0092_stack_box"),
		);
		expect(entries[at]?.idx).toBe(at);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("a session that was there stays, with the new columns empty; a second run changes nothing", () => {
		const db = dbBefore();
		db.$client
			.prepare(
				`insert into terminal_session (id, name, target, user, cwd, created_at, last_activity_at, scrollback_lines)
				 values ('aaaaaaaaaa', 'build', 'host', 'user', '/home/user', 1, 1, 5000)`,
			)
			.run();
		runMigrations(db);
		runMigrations(db);
		// NULL: a session from before, its name says who gave it, its number comes with the next listing
		expect(
			db.$client
				.prepare("select name, named, repo, number from terminal_session")
				.all(),
		).toEqual([{ name: "build", named: null, repo: null, number: null }]);
	});

	// no listing ever shows them: without a number each would be the plain machine name
	test("sessions that had ended get their numbers, per target, oldest first, behind those that still run", () => {
		const db = dbBefore();
		const insert = db.$client.prepare(
			`insert into terminal_session (id, name, target, user, cwd, created_at, last_activity_at, scrollback_lines, state)
			 values (?, 'x', ?, 'user', '/home/user', ?, 1, 5000, ?)`,
		);
		insert.run("ended-new", "host", 30, "ended");
		insert.run("running-1", "host", 40, "running");
		insert.run("ended-old", "host", 10, "ended");
		insert.run("elsewhere", "0123456789ab", 20, "ended");
		runMigrations(db);
		expect(
			db.$client
				.prepare("select id, number from terminal_session order by id")
				.all(),
		).toEqual([
			{ id: "elsewhere", number: 1 },
			{ id: "ended-new", number: 3 },
			{ id: "ended-old", number: 2 },
			{ id: "running-1", number: null },
		]);
	});
});
