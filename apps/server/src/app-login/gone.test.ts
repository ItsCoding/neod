import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appAccess,
	appInvite,
	appPasskey,
	appPerson,
	appSession,
} from "../db/schema.js";
import { applyGone, goneFileOf, keepGone, writeGone } from "./gone.js";
import { createGuests } from "./guests.js";

const T0 = 1_800_000_000_000;

const cleanup: Array<() => unknown> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

/** A database in a folder of its own, as neod's is. */
function database(): Db {
	const dir = mkdtempSync(join(tmpdir(), "neo-gone-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const db = openDb(join(dir, "neo.db"));
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.update(appPerson)
		.set({ email: "sam@example.com" })
		.where(eq(appPerson.kind, "owner"))
		.run();
	return db;
}
const fileOf = (db: Db) => goneFileOf(db) as string;

const ROBIN = {
	name: "Robin",
	email: "robin@example.com",
	shortName: "robin",
};
const KIM = { name: "Kim", email: "kim@example.com", shortName: "kim" };

const guestsOf = (db: Db) => createGuests(db, () => T0);
const row = (db: Db, id: string) =>
	db.select().from(appPerson).where(eq(appPerson.id, id)).get();
const ownerRow = (db: Db) =>
	db.select().from(appPerson).where(eq(appPerson.kind, "owner")).get();

/** An active guest with all a guest can have, under the same id in every database it is put in. */
function active(db: Db, id: string, who = ROBIN) {
	db.insert(appPerson)
		.values({
			id,
			kind: "guest",
			shortName: who.shortName,
			email: who.email,
			displayName: who.name,
			state: "active",
			createdAt: T0,
			updatedAt: T0,
		})
		.run();
	db.insert(appPasskey)
		.values({
			id: `key-${id}`,
			personId: id,
			credentialId: `credential-${id}`,
			publicKey: Buffer.from([1]),
			counter: 0,
			rpId: "example.net",
			name: "Phone",
			createdAt: T0,
		})
		.run();
	db.insert(appSession)
		.values({
			id: `session-${id}`,
			tokenHash: `hash-${id}`,
			personId: id,
			passkeyId: `key-${id}`,
			network: "lan",
			userAgent: "Phone",
			createdAt: T0,
			expiresAt: T0 + 1000,
		})
		.run();
	db.insert(appInvite)
		.values({
			id: `invite-${id}`,
			personId: id,
			secretHash: `secret-${id}`,
			createdAt: T0,
			expiresAt: T0 + 1000,
		})
		.run();
	db.insert(appAccess)
		.values({
			personId: id,
			ownerKind: "stack",
			ownerRef: "immich",
			ownerSlot: "",
			createdAt: T0,
		})
		.run();
}
const held = (db: Db) => ({
	passkeys: db.select().from(appPasskey).all().length,
	sessions: db.select().from(appSession).all().length,
	invites: db.select().from(appInvite).all().length,
});

const ID = "a".repeat(32);

describe("the list of who is gone", () => {
	test("a guest removed after the backup is removed again, without passkeys", () => {
		const now = database();
		const backup = database();
		active(now, ID);
		active(backup, ID);
		guestsOf(now).remove(ID, {});
		writeGone(now, fileOf(now));

		expect(applyGone(backup, fileOf(now), T0 + 5)).toBe(1);
		expect(row(backup, ID)).toMatchObject({
			state: "removed",
			updatedAt: T0 + 5,
		});
		expect(held(backup)).toEqual({ passkeys: 0, sessions: 0, invites: 0 });
		// their apps stay noted, as after a removal: bringing them back brings the choice back
		expect(backup.select().from(appAccess).all()).toHaveLength(1);
		expect(applyGone(backup, fileOf(now), T0 + 6)).toBe(0);
	});

	test("one switched off after the backup is off again, one removed stays removed", () => {
		const now = database();
		const backup = database();
		active(now, ID);
		active(backup, ID);
		guestsOf(now).switchOff(ID, {});
		writeGone(now, fileOf(now));
		expect(applyGone(backup, fileOf(now), T0)).toBe(1);
		expect(row(backup, ID)?.state).toBe("off");
		// the passkey stays: switching on needs no new link
		expect(held(backup)).toEqual({ passkeys: 1, sessions: 0, invites: 0 });

		guestsOf(backup).remove(ID, {});
		expect(applyGone(backup, fileOf(now), T0)).toBe(0);
		expect(row(backup, ID)?.state).toBe("removed");
	});

	test("one added and removed after the backup stays refused by e-mail", () => {
		const now = database();
		const backup = database();
		const { id } = guestsOf(now).add(ROBIN, {});
		guestsOf(now).remove(id, {});
		writeGone(now, fileOf(now));

		expect(applyGone(backup, fileOf(now), T0)).toBe(1);
		expect(row(backup, id)).toMatchObject({
			kind: "guest",
			state: "removed",
			email: "robin@example.com",
			shortName: "robin",
		});
		expect(() => guestsOf(backup).add(ROBIN, {})).toThrow("is taken");
	});

	test("never the owner", () => {
		const db = database();
		const owner = ownerRow(db);
		writeFileSync(
			fileOf(db),
			JSON.stringify({
				version: 1,
				gone: [
					{
						id: owner?.id,
						email: "sam@example.com",
						shortName: owner?.shortName,
						state: "removed",
					},
					// somebody else under the owner's e-mail: no row is made, and nothing breaks
					{
						id: ID,
						email: "SAM@example.com",
						shortName: "other",
						state: "removed",
					},
				],
			}),
		);
		expect(applyGone(db, fileOf(db), T0)).toBe(0);
		expect(ownerRow(db)).toEqual(owner);
		expect(row(db, ID)).toBeUndefined();
	});

	test("holds who is off or removed, and not who was switched on again", () => {
		const db = database();
		const robin = guestsOf(db).add(ROBIN, {}).id;
		const kim = guestsOf(db).add(KIM, {}).id;
		const sam = guestsOf(db).add(
			{ name: "Lee", email: "lee@example.com", shortName: "lee" },
			{},
		).id;
		guestsOf(db).switchOff(robin, {});
		guestsOf(db).remove(kim, {});
		const listed = () => {
			writeGone(db, fileOf(db));
			return JSON.parse(readFileSync(fileOf(db), "utf8")).gone;
		};
		expect(
			listed().sort((a: { id: string }) => (a.id === robin ? -1 : 1)),
		).toEqual([
			{ id: robin, email: ROBIN.email, shortName: "robin", state: "off" },
			{ id: kim, email: KIM.email, shortName: "kim", state: "removed" },
		]);
		expect(JSON.stringify(listed())).not.toContain(sam);
		guestsOf(db).switchOn(robin, {});
		expect(listed().map((entry: { id: string }) => entry.id)).toEqual([kim]);
	});

	test("is 0600, the database's owner's, and beside it", () => {
		const db = database();
		const own = vi.fn();
		guestsOf(db).add(ROBIN, {});
		writeGone(db, fileOf(db), own);
		expect(fileOf(db)).toBe(join(db.$client.name, "..", "app-login-gone.json"));
		expect(statSync(fileOf(db)).mode & 0o777).toBe(0o600);
		expect(own).toHaveBeenCalledTimes(1);
		const memory = openDb(":memory:");
		cleanup.push(() => memory.$client.close());
		expect(goneFileOf(memory)).toBeNull();
	});

	test("that is broken changes nothing and says so; none is nothing to do", () => {
		const db = database();
		active(db, ID);
		expect(applyGone(db, fileOf(db), T0)).toBe(0);
		for (const content of [
			"{",
			"[]",
			'{"version":2,"gone":[]}',
			`{"version":1,"gone":[{"id":"${ID}","state":"removed"},{"id":"x"}]}`,
		]) {
			writeFileSync(fileOf(db), content);
			expect(() => applyGone(db, fileOf(db), T0), content).toThrow(
				"cannot be read",
			);
		}
		expect(row(db, ID)?.state).toBe("active");
		expect(held(db)).toEqual({ passkeys: 1, sessions: 1, invites: 1 });
	});

	test("is written at every change of state; a failed write is reported, the change stays", () => {
		const db = database();
		const said: string[] = [];
		const guests = createGuests(
			db,
			() => T0,
			keepGone(db, (line) => said.push(line)),
		);
		const { id } = guests.add(ROBIN, {});
		guests.switchOff(id, {});
		expect(JSON.parse(readFileSync(fileOf(db), "utf8")).gone).toHaveLength(1);
		rmSync(fileOf(db));
		mkdirSync(fileOf(db));
		guests.remove(id, {});
		expect(row(db, id)?.state).toBe("removed");
		expect(said).toHaveLength(1);
		expect(said[0]).not.toContain("robin");
	});
});
