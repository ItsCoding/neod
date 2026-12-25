import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { signinFailure } from "./schema.js";

// Migration 0124: the sign-in attempts counted for the account. Found by tag, so a renumber changes the file name only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("0124 signin failure", () => {
	test("is in the journal after the one before", () => {
		const at = journal.entries.findIndex((e) =>
			e.tag.endsWith("_signin_failure"),
		);
		expect(at).toBeGreaterThan(0);
		expect(journal.entries[at]?.when).toBeGreaterThan(
			journal.entries[at - 1]?.when ?? 0,
		);
	});

	test("adds a table and can run twice", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		const sql = readFileSync(
			join(
				drizzleDir,
				`${journal.entries.find((e) => e.tag.endsWith("_signin_failure"))?.tag}.sql`,
			),
			"utf8",
		);
		db.$client.exec(sql);
		db.insert(signinFailure)
			.values({ key: "network:lan", failures: 3, lastAt: 5 })
			.run();
		expect(db.select().from(signinFailure).all()).toEqual([
			{ key: "network:lan", failures: 3, lastAt: 5 },
		]);
	});
});
