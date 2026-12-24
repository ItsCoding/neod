import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { owner, session } from "./schema.js";

// Migration 0097: when a session was proven with a passkey. Found by tag, so a renumber changes the file name only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("0097 session passkey", () => {
	test("is in the journal after the app-login tables", () => {
		const tags = journal.entries.map((e) => e.tag);
		const at = tags.findIndex((t) => t.endsWith("_session_passkey_at"));
		expect(at).toBeGreaterThan(tags.findIndex((t) => t.endsWith("_app_login")));
		expect(journal.entries[at]?.when).toBeGreaterThan(
			journal.entries[at - 1]?.when ?? 0,
		);
	});

	test("adds a column that is empty for a session made without a passkey", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		db.insert(owner)
			.values({ id: "owner", passwordHash: "x", createdAt: 1 })
			.run();
		db.insert(session)
			.values({
				id: "s1",
				tokenHash: "h",
				ownerId: "owner",
				createdAt: 1,
				lastSeenAt: 1,
				expiresAt: 2,
			})
			.run();
		expect(db.select().from(session).get()?.passkeyAt).toBeNull();
	});
});
