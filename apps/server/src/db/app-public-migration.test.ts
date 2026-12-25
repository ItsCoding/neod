import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { appPublic, publicHostname } from "./schema.js";

// Migration 0129: what neod keeps about a public name behind Cloudflare Access. Found by tag, so a renumber changes the
// file name only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("0129 app public", () => {
	test("is in the journal after the pass keys", () => {
		const tags = journal.entries.map((e) => e.tag);
		const at = tags.findIndex((t) => t.endsWith("_app_public"));
		expect(at).toBeGreaterThan(
			tags.findIndex((t) => t.endsWith("_app_pass_key")),
		);
		expect(journal.entries[at]?.when).toBeGreaterThan(
			journal.entries[at - 1]?.when ?? 0,
		);
	});

	test("adds a row per public name that goes with the name, and can run twice", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		const tag = journal.entries.find((e) => e.tag.endsWith("_app_public"))?.tag;
		db.$client.exec(readFileSync(join(drizzleDir, `${tag}.sql`), "utf8"));
		db.insert(publicHostname)
			.values({
				id: "h1",
				kind: "stack",
				stackId: "s1",
				hostname: "music.example.com",
				zone: "example.com",
				service: "web",
				port: 80,
				enabled: true,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		db.insert(appPublic).values({ hostnameId: "h1" }).run();
		expect(db.select().from(appPublic).get()).toEqual({
			hostnameId: "h1",
			tellApp: false,
			confirmedTarget: null,
			passAudience: null,
			accessAppId: null,
			accessAud: null,
		});
		db.delete(publicHostname).where(eq(publicHostname.id, "h1")).run();
		expect(db.select().from(appPublic).all()).toEqual([]);
	});
});
