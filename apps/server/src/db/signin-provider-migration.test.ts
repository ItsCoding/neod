import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import {
	appPerson,
	oidcClient,
	oidcClientAccess,
	oidcKey,
	oidcRecord,
} from "./schema.js";

// Migration 0131: what neod keeps for the sign-in from outside. Found by tag, so a renumber changes the file name only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function migrated() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
}

describe("0131 sign-in provider", () => {
	test("is in the journal, after what was there before", () => {
		const at = journal.entries.findIndex((e) =>
			e.tag.endsWith("_signin_provider"),
		);
		expect(at).toBeGreaterThan(
			journal.entries.findIndex((e) => e.tag.endsWith("_app_pass_key")),
		);
		expect(journal.entries[at]?.when).toBeGreaterThan(
			journal.entries[at - 1]?.when ?? 0,
		);
	});

	test("adds the four tables and can run twice", () => {
		const db = migrated();
		runMigrations(db);
		const tag = journal.entries.find((e) =>
			e.tag.endsWith("_signin_provider"),
		)?.tag;
		const sql = readFileSync(join(drizzleDir, `${tag}.sql`), "utf8");
		db.$client.exec(sql.replaceAll("--> statement-breakpoint", ""));
		db.insert(oidcClient)
			.values({ id: "c", name: "App", redirectUris: [], createdAt: 1 })
			.run();
		db.insert(oidcRecord)
			.values({ model: "Session", idHash: "h", payload: {}, expiresAt: 2 })
			.run();
		db.insert(oidcKey)
			.values({ id: "k", publicJwk: "{}", createdAt: 1, signsFrom: 1 })
			.run();
		expect(db.select().from(oidcRecord).get()?.consumedAt).toBeNull();
		expect(db.select().from(oidcKey).get()?.retiredAt).toBeNull();
	});

	test("removing a client or a person takes the access rows", () => {
		const db = migrated();
		db.insert(appPerson)
			.values({
				id: "guest-robin",
				kind: "guest",
				shortName: "robin",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		for (const id of ["one", "two"]) {
			db.insert(oidcClient)
				.values({ id, name: id, redirectUris: [], createdAt: 1 })
				.run();
			db.insert(oidcClientAccess)
				.values({ clientId: id, personId: "guest-robin", createdAt: 1 })
				.run();
		}
		db.$client.exec("delete from oidc_client where id = 'one'");
		expect(db.select().from(oidcClientAccess).all()).toHaveLength(1);
		db.$client.exec("delete from app_person where id = 'guest-robin'");
		expect(db.select().from(oidcClientAccess).all()).toEqual([]);
	});
});
