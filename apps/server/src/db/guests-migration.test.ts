import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import {
	appAccess,
	appGrant,
	appInvite,
	appPasskey,
	appPerson,
	appSession,
} from "./schema.js";

// The migrations of guests (`app-login`): their invitations, passkeys, sessions and which app each may open, the user
// handle of a person and the guest session of a grant. Found by tag, so a renumber changes the file name and the journal.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = (suffix: string) => entries.findIndex((e) => e.tag.endsWith(suffix));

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
type Db = ReturnType<typeof migrated>;

const PERSON = "a".repeat(32);

/** A guest with one of everything. */
function guest(db: Db) {
	db.insert(appPerson)
		.values({
			id: PERSON,
			kind: "guest",
			shortName: "robin",
			email: "robin@example.com",
			state: "active",
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
	db.insert(appInvite)
		.values({
			id: "i1",
			personId: PERSON,
			secretHash: "h",
			createdAt: 1,
			expiresAt: 2,
		})
		.run();
	db.insert(appPasskey)
		.values({
			id: "p1",
			personId: PERSON,
			credentialId: "c",
			publicKey: Buffer.from([1]),
			counter: 0,
			rpId: "example.net",
			name: "Phone",
			createdAt: 1,
		})
		.run();
	db.insert(appSession)
		.values({
			id: "s1",
			tokenHash: "t",
			personId: PERSON,
			passkeyId: "p1",
			network: "lan",
			createdAt: 1,
			expiresAt: 2,
		})
		.run();
	db.insert(appAccess)
		.values({
			personId: PERSON,
			ownerKind: "stack",
			ownerRef: "immich",
			createdAt: 1,
		})
		.run();
	db.insert(appGrant)
		.values({
			id: "g1",
			tokenHash: "g",
			kind: "login",
			personId: PERSON,
			sessionId: null,
			guestSessionId: "s1",
			routeId: "r",
			host: "immich.lab.example.net",
			subject: PERSON,
			network: "lan",
			createdAt: 1,
			expiresAt: 2,
			lastSeenAt: 1,
		})
		.run();
}

const rows = (db: Db) => ({
	invites: db.select().from(appInvite).all().length,
	passkeys: db.select().from(appPasskey).all().length,
	sessions: db.select().from(appSession).all().length,
	grants: db.select().from(appGrant).all().length,
	access: db.select().from(appAccess).all().length,
});

describe("the migrations of guests", () => {
	test("are in the journal in order", () => {
		const tables = at("_guests");
		const columns = at("_guest_columns");
		expect(tables).toBeGreaterThan(0);
		expect(columns).toBe(tables + 1);
		const [before, first, second] = entries.slice(tables - 1, columns + 1);
		expect(first?.when).toBeGreaterThan(before?.when ?? 0);
		expect(second?.when).toBeGreaterThan(first?.when ?? 0);
		expect(second?.idx).toBe((first?.idx ?? 0) + 1);
	});

	test("add the tables and can run twice", () => {
		const db = migrated();
		guest(db);
		const sql = readFileSync(
			join(drizzleDir, `${entries[at("_guests")]?.tag}.sql`),
			"utf8",
		);
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(rows(db)).toEqual({
			invites: 1,
			passkeys: 1,
			sessions: 1,
			grants: 1,
			access: 1,
		});
		expect(
			db.select({ handle: appPerson.userHandle }).from(appPerson).all(),
		).toContainEqual({ handle: null });
	});

	test("removing a person takes invitation, passkeys, sessions, grants and access with it", () => {
		const db = migrated();
		guest(db);
		db.delete(appPerson).where(eq(appPerson.id, PERSON)).run();
		expect(rows(db)).toEqual({
			invites: 0,
			passkeys: 0,
			sessions: 0,
			grants: 0,
			access: 0,
		});
	});

	test("removing a passkey takes its sessions and their grants", () => {
		const db = migrated();
		guest(db);
		db.delete(appPasskey).run();
		expect(rows(db)).toEqual({
			invites: 1,
			passkeys: 0,
			sessions: 0,
			grants: 0,
			access: 1,
		});
	});

	test("a secret, a credential and a token are there once only", () => {
		const db = migrated();
		guest(db);
		expect(() =>
			db
				.insert(appInvite)
				.values({
					id: "i2",
					personId: PERSON,
					secretHash: "h",
					createdAt: 1,
					expiresAt: 2,
				})
				.run(),
		).toThrow(/UNIQUE/);
		expect(() =>
			db
				.insert(appSession)
				.values({
					id: "s2",
					tokenHash: "t",
					personId: PERSON,
					passkeyId: "p1",
					network: "lan",
					createdAt: 1,
					expiresAt: 2,
				})
				.run(),
		).toThrow(/UNIQUE/);
		expect(() =>
			db
				.insert(appPasskey)
				.values({
					id: "p2",
					personId: PERSON,
					credentialId: "c",
					publicKey: Buffer.from([1]),
					counter: 0,
					rpId: "example.net",
					name: "Laptop",
					createdAt: 1,
				})
				.run(),
		).toThrow(/UNIQUE/);
	});
});
