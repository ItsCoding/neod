import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { appPassKey } from "./schema.js";

// Migration 0125: the public half of the keys that sign the pass. Found by tag, so a renumber changes the file name only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("0125 app pass key", () => {
	test("is in the journal after the app client ports", () => {
		const tags = journal.entries.map((e) => e.tag);
		const at = tags.findIndex((t) => t.endsWith("_app_pass_key"));
		expect(at).toBeGreaterThan(
			tags.findIndex((t) => t.endsWith("_app_client_ports")),
		);
		expect(journal.entries[at]?.when).toBeGreaterThan(
			journal.entries[at - 1]?.when ?? 0,
		);
	});

	test("adds a table for public keys and can run twice", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		const tag = journal.entries.find((e) =>
			e.tag.endsWith("_app_pass_key"),
		)?.tag;
		db.$client.exec(readFileSync(join(drizzleDir, `${tag}.sql`), "utf8"));
		db.insert(appPassKey)
			.values({ id: "k1", publicJwk: "{}", createdAt: 1, signsFrom: 1 })
			.run();
		expect(db.select().from(appPassKey).get()?.retiredAt).toBeNull();
	});
});
