import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { appClient } from "./schema.js";

// Migration 0122: the owner's word about ports neod cannot see. Found by tag, so a renumber changes the file name only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("0122 app client ports", () => {
	test("is in the journal after the app-login tables", () => {
		const tags = journal.entries.map((e) => e.tag);
		const at = tags.findIndex((t) => t.endsWith("_app_client_ports"));
		expect(at).toBeGreaterThan(tags.findIndex((t) => t.endsWith("_app_login")));
		expect(journal.entries[at]?.when).toBeGreaterThan(
			journal.entries[at - 1]?.when ?? 0,
		);
	});

	test("adds a column that says nothing was confirmed", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		db.insert(appClient)
			.values({
				id: "c1",
				ownerKind: "app",
				ownerRef: "a1",
				name: "Device",
				policy: {},
				enabled: true,
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		expect(db.select().from(appClient).get()?.portsConfirmed).toBe(false);
	});
});
