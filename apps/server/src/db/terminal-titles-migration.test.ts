import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0093: whether the owner named a terminal session, and the Git repository around its folder. Found by tag, so a
// renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const entries = (
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] }
).entries;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration terminal_titles", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		const at = entries.findIndex((e) => e.tag.endsWith("_terminal_titles"));
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag === "0092_stack_box"),
		);
		expect(entries[at]?.idx).toBe(at);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("adds two empty columns, and a second run of the migrations changes nothing", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		db.$client
			.prepare(
				`insert into terminal_session (id, name, target, user, cwd, created_at, last_activity_at, scrollback_lines)
				 values ('aaaaaaaaaa', 'build', 'host', 'user', '/home/user', 1, 1, 5000)`,
			)
			.run();
		// NULL: a session from before, whose name says whether the owner gave it
		expect(
			db.$client.prepare("select named, repo from terminal_session").get(),
		).toEqual({ named: null, repo: null });
	});
});
