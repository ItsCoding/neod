import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import {
	appAssistantAccess,
	appAssistantRequest,
	appGrant,
	appPerson,
} from "./schema.js";

// The migration of the Assistant's leave for one app: the leave, its requests and the third holder of a grant. Found by
// tag, so a renumber changes the file name and the journal.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = entries.findIndex((e) => e.tag.endsWith("_assistant_access"));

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

describe("the migration of the Assistant's leave", () => {
	test("is in the journal after the guests' with a later `when`", () => {
		expect(at).toBeGreaterThan(0);
		const before = entries[at - 1];
		expect(before?.tag.endsWith("_guest_columns")).toBe(true);
		expect(entries[at]?.when).toBeGreaterThan(before?.when ?? Infinity);
	});

	test("can run twice and keeps the record of a leave when its grants go", () => {
		const db = migrated();
		runMigrations(db);
		db.insert(appAssistantAccess)
			.values({
				id: "a1",
				clientId: "c",
				sessionId: "s",
				chatId: "chat",
				name: "Immich",
				host: "immich.lab.example.net",
				upstream: "{}",
				passkey: false,
				createdAt: 1,
				expiresAt: 2,
			})
			.run();
		db.insert(appAssistantRequest)
			.values({ accessId: "a1", at: 1, method: "GET", path: "/" })
			.run();
		const owner = db
			.select()
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get();
		db.insert(appGrant)
			.values({
				id: "g1",
				tokenHash: "h",
				kind: "login",
				personId: owner?.id as string,
				sessionId: null,
				assistantAccessId: "a1",
				routeId: "r",
				host: "immich.lab.example.net",
				subject: "s",
				network: "lan",
				createdAt: 1,
				expiresAt: 2,
				lastSeenAt: 1,
			})
			.run();
		db.delete(appGrant).run();
		expect(db.select().from(appAssistantRequest).all()).toMatchObject([
			{ accessId: "a1", status: null },
		]);
		// and a leave that is deleted takes its requests with it
		db.delete(appAssistantAccess).run();
		expect(db.select().from(appAssistantRequest).all()).toEqual([]);
	});
});
