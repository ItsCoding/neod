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
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { appClient, appGrant, appPerson } from "./schema.js";

// Migration 0096: the people who sign in to apps with neod, the addresses that ask for it and the grants (`app-login`).
// Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const { entries } = journal;
const at = entries.findIndex((e) => e.tag.endsWith("_app_login"));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function memoryDb() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	return db;
}

/** A database as an install before this migration has it. */
function dbBefore() {
	const dir = mkdtempSync(join(tmpdir(), "neo-before-app-login-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const old = entries.slice(0, at);
	mkdirSync(join(dir, "meta"));
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...journal, entries: old }),
	);
	for (const e of old)
		copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	const db = memoryDb();
	migrate(db, { migrationsFolder: dir });
	return db;
}

const migrated = () => {
	const db = memoryDb();
	runMigrations(db);
	return db;
};

type Db = ReturnType<typeof migrated>;

const people = (db: Db) => db.select().from(appPerson).all();
const ownerRow = (db: Db) => {
	const [row] = people(db);
	if (!row) throw new Error("no owner");
	return row;
};

const person = (
	db: Db,
	over: Partial<typeof appPerson.$inferInsert> & { id: string },
) =>
	db
		.insert(appPerson)
		.values({
			kind: "guest",
			shortName: over.id,
			state: "invited",
			createdAt: 1,
			updatedAt: 1,
			...over,
		})
		.run();

const client = (
	db: Db,
	id: string,
	over: Partial<typeof appClient.$inferInsert> = {},
) =>
	db
		.insert(appClient)
		.values({
			id,
			ownerKind: "stack",
			ownerRef: "photos",
			name: "Photos",
			policy: { require: "session" },
			createdAt: 1,
			updatedAt: 1,
			...over,
		})
		.run();

describe("migration app_login", () => {
	test("is 0096, in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(entries[at]).toMatchObject({
			idx: at,
			tag: "0096_app_login",
			when: 1793500096000,
		});
		// the upgrade of every test below starts where the last release of main ends
		expect(entries[at - 1]?.tag).toBe("0095_vm_backup_parts");
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("an install that is signed in keeps its session through the upgrade, without a passkey proof", () => {
		const db = dbBefore();
		db.$client.exec(
			`insert into owner (id, password_hash, created_at) values ('owner', 'x', 1);
			 insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at)
			 values ('s1', 'h1', 'owner', 1, 1, 9);`,
		);
		runMigrations(db);
		expect(
			db.$client.prepare("select id, passkey_at from session").all(),
		).toEqual([{ id: "s1", passkey_at: null }]);
	});

	test("an install gets the owner's row and nobody else; a second run changes nothing", () => {
		const db = dbBefore();
		runMigrations(db);
		const first = people(db);
		runMigrations(db);
		expect(people(db)).toEqual(first);
		expect(first).toEqual([
			{
				id: expect.stringMatching(/^[0-9a-f]{32}$/),
				kind: "owner",
				shortName: "owner",
				email: null,
				displayName: "",
				state: "active",
				createdAt: expect.any(Number),
				// 0: the short name has not been set by anything yet
				updatedAt: 0,
				userHandle: null,
				restoredAt: null,
			},
		]);
	});

	test("the statements can run again without harm", () => {
		const db = migrated();
		const sql = readFileSync(join(drizzleDir, "0096_app_login.sql"), "utf8");
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(people(db)).toHaveLength(1);
	});

	test("there is exactly one owner: no second one, none deleted, none turned into a guest or switched off", () => {
		const db = migrated();
		const owner = ownerRow(db);
		expect(() =>
			person(db, { id: "second", kind: "owner", state: "active" }),
		).toThrow(/owner/);
		person(db, { id: "guest1" });
		const byId = eq(appPerson.id, owner.id);
		expect(() =>
			db
				.update(appPerson)
				.set({ kind: "owner", state: "active" })
				.where(eq(appPerson.id, "guest1"))
				.run(),
		).toThrow(/kind/);
		expect(() => db.delete(appPerson).where(byId).run()).toThrow(/owner/);
		expect(() =>
			db.update(appPerson).set({ kind: "guest" }).where(byId).run(),
		).toThrow(/kind/);
		expect(() =>
			db.update(appPerson).set({ state: "off" }).where(byId).run(),
		).toThrow(/CHECK/);
		// INSERT OR REPLACE removes the row in its way without asking a delete trigger
		for (const [id, kind, name] of [
			["other", "owner", "other"],
			[owner.id, "guest", "other"],
			["other", "guest", "Owner"],
		])
			expect(() =>
				db.$client
					.prepare(
						`insert or replace into app_person (id, kind, short_name, state, created_at, updated_at)
						 values (?, ?, ?, 'active', 1, 1)`,
					)
					.run(id, kind, name),
			).toThrow(/owner/);
		expect(ownerRow(db)).toEqual(owner);
	});

	test("short names and e-mails are unique without regard to case, also those of removed people", () => {
		const db = migrated();
		person(db, {
			id: "g1",
			shortName: "user",
			email: "User@example.com",
			state: "removed",
		});
		expect(() => person(db, { id: "g2", shortName: "USER" })).toThrow(/UNIQUE/);
		expect(() => person(db, { id: "g2", email: "user@EXAMPLE.com" })).toThrow(
			/UNIQUE/,
		);
		// any number of people without an e-mail
		person(db, { id: "g3" });
		person(db, { id: "g4" });
	});

	test("a kind or state that does not exist is refused", () => {
		const db = migrated();
		expect(() => person(db, { id: "g1", state: "gone" as never })).toThrow(
			/CHECK/,
		);
		expect(() => person(db, { id: "g1", kind: "admin" as never })).toThrow(
			/CHECK/,
		);
	});

	test("an address has one client, by owner kind, ref and slot; it starts switched off", () => {
		const db = migrated();
		client(db, "c1");
		expect(() => client(db, "c2")).toThrow(/UNIQUE/);
		client(db, "c3", { ownerSlot: "second" });
		client(db, "c4", { ownerKind: "machine" });
		expect(db.select().from(appClient).all()[0]).toMatchObject({
			ownerSlot: "",
			enabled: false,
		});
	});

	test("a grant is stored once by its hash, and goes with its session, its client and its person", () => {
		const db = migrated();
		db.$client.exec(
			`insert into owner (id, password_hash, created_at) values ('owner', 'x', 1);
			 insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at)
			 values ('s1', 'h1', 'owner', 1, 1, 9);`,
		);
		client(db, "c1");
		person(db, { id: "g1" });
		const grant = (
			id: string,
			over: Partial<typeof appGrant.$inferInsert> = {},
		) =>
			db
				.insert(appGrant)
				.values({
					id,
					tokenHash: id,
					kind: "login",
					personId: ownerRow(db).id,
					sessionId: "s1",
					routeId: "routerouter1",
					clientId: "c1",
					host: "photos.lab.example.com",
					subject: ownerRow(db).id,
					network: "lan",
					createdAt: 1,
					expiresAt: 9,
					lastSeenAt: 1,
					...over,
				})
				.run();
		const ids = () =>
			db
				.select()
				.from(appGrant)
				.all()
				.map((g) => g.id);

		grant("of-session", { clientId: null, kind: "desktop" });
		grant("of-client", { sessionId: null });
		grant("of-person", { sessionId: null, clientId: null, personId: "g1" });
		expect(() => grant("twice", { tokenHash: "of-person" })).toThrow(/UNIQUE/);
		expect(() => grant("nobody", { personId: "nobody" })).toThrow(/FOREIGN/);
		expect(() => grant("odd", { kind: "other" as never })).toThrow(/CHECK/);

		db.$client.exec("delete from session where id = 's1'");
		expect(ids()).toEqual(["of-client", "of-person"]);
		db.delete(appClient).where(eq(appClient.id, "c1")).run();
		expect(ids()).toEqual(["of-person"]);
		db.delete(appPerson).where(eq(appPerson.id, "g1")).run();
		expect(ids()).toEqual([]);
	});
});
