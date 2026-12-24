import { RESERVED_SHORT_NAMES } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appAccess,
	appGrant,
	appInvite,
	appPasskey,
	appPerson,
	appSession,
	audit,
} from "../db/schema.js";
import { nameOwnerPerson } from "./ground.js";
import { createGuests, GUEST_INVITE_TTL_MS, MAX_GUESTS } from "./guests.js";

const T0 = 1_800_000_000_000;
const DAY = 24 * 3_600_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function world(options: { ownerEmail?: string | null } = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.update(appPerson)
		.set({
			shortName: "sam",
			email:
				options.ownerEmail === undefined
					? "sam@example.com"
					: options.ownerEmail,
			updatedAt: 1,
		})
		.where(eq(appPerson.kind, "owner"))
		.run();
	const clock = { now: T0 };
	let changes = 0;
	const guests = createGuests(
		db,
		() => clock.now,
		() => {
			changes += 1;
		},
	);
	return {
		db,
		clock,
		guests,
		changes: () => changes,
		owner: () =>
			db.select().from(appPerson).where(eq(appPerson.kind, "owner")).get(),
	};
}
type World = ReturnType<typeof world>;

const ROBIN = { name: "Robin", email: "robin@example.com", shortName: "robin" };
const by = { actor: "owner", ip: "192.168.1.50" };

/** A passkey, a session, a grant and an app for a guest, as using the link and signing in would leave them. */
function inUse(w: World, personId: string) {
	w.db
		.insert(appPasskey)
		.values({
			id: "p1",
			personId,
			credentialId: "c",
			publicKey: Buffer.from([1]),
			counter: 0,
			rpId: "example.net",
			name: "Phone",
			createdAt: T0,
		})
		.run();
	w.db
		.insert(appSession)
		.values({
			id: "s1",
			tokenHash: "t",
			personId,
			passkeyId: "p1",
			network: "lan",
			createdAt: T0,
			expiresAt: T0 + DAY,
		})
		.run();
	w.db
		.insert(appGrant)
		.values({
			id: "g1",
			tokenHash: "g",
			kind: "login",
			personId,
			sessionId: null,
			guestSessionId: "s1",
			routeId: "r",
			host: "immich.lab.example.net",
			subject: personId,
			network: "lan",
			createdAt: T0,
			expiresAt: T0 + DAY,
			lastSeenAt: T0,
		})
		.run();
	w.db
		.insert(appAccess)
		.values({ personId, ownerKind: "stack", ownerRef: "immich", createdAt: T0 })
		.run();
	w.db
		.update(appPerson)
		.set({ state: "active" })
		.where(eq(appPerson.id, personId))
		.run();
}

const counts = (w: World) => ({
	invites: w.db.select().from(appInvite).all().length,
	passkeys: w.db.select().from(appPasskey).all().length,
	sessions: w.db.select().from(appSession).all().length,
	grants: w.db.select().from(appGrant).all().length,
	access: w.db.select().from(appAccess).all().length,
});

const code = (run: () => unknown) => {
	try {
		run();
	} catch (error) {
		return (error as { code?: string }).code;
	}
	return "no error";
};

describe("guest accounts", () => {
	test("a new guest is invited, with a link for three days", () => {
		const w = world();
		const made = w.guests.add(ROBIN, by);
		expect(made.id).toMatch(/^[0-9a-f]{32}$/);
		expect(made.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(made.expiresAt).toBe(T0 + 3 * DAY);
		expect(GUEST_INVITE_TTL_MS).toBe(3 * DAY);
		expect(w.guests.get(made.id)).toEqual({
			id: made.id,
			shortName: "robin",
			email: "robin@example.com",
			displayName: "Robin",
			state: "invited",
			createdAt: T0,
			stateSince: T0,
			fromBackup: false,
			inviteUntil: T0 + 3 * DAY,
		});
		w.clock.now = T0 + 3 * DAY - 1;
		expect(w.guests.invitation(made.secret)).toEqual({
			inviteId: expect.any(String),
			personId: made.id,
		});
		w.clock.now = T0 + 3 * DAY;
		expect(w.guests.invitation(made.secret)).toEqual({ closed: "expired" });
		expect(w.guests.get(made.id)?.inviteUntil).toBeNull();
		expect(w.guests.invitation("x".repeat(43))).toBeNull();
	});

	test("has a user handle of its own, never the id", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		const row = w.db.select().from(appPerson).where(eq(appPerson.id, id)).get();
		expect(row?.userHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(row?.userHandle).not.toContain(id);
	});

	test("needs the owner's e-mail first", () => {
		const w = world({ ownerEmail: null });
		expect(code(() => w.guests.add(ROBIN, by))).toBe("INVALID");
		expect(() => w.guests.add(ROBIN, by)).toThrow(
			/under Settings, Guests, or on the server with `sudo neo app-login owner --email <address>`/,
		);
		expect(w.guests.list()).toEqual([]);
	});

	test("refuses names an app may treat as special", () => {
		const w = world();
		for (const shortName of [...RESERVED_SHORT_NAMES, "Admin"])
			expect(
				code(() => w.guests.add({ ...ROBIN, shortName }, by)),
				shortName,
			).toBe("INVALID");
		expect(w.guests.list()).toEqual([]);
	});

	test("refuses a name, an e-mail or a short name that is none", () => {
		const w = world();
		for (const change of [
			{ name: "  " },
			{ name: "a".repeat(101) },
			{ name: "Robin\nKim" },
			{ name: "Robin\u001b[2J" },
			{ email: "robin" },
			{ shortName: "1a" },
		])
			expect(code(() => w.guests.add({ ...ROBIN, ...change }, by))).toBe(
				"INVALID",
			);
		expect(w.guests.list()).toEqual([]);
	});

	test("leaves the owner free to be called so", () => {
		const w = world();
		w.db
			.update(appPerson)
			.set({ updatedAt: 0 })
			.where(eq(appPerson.kind, "owner"))
			.run();
		nameOwnerPerson(w.db, "admin", T0);
		expect(w.owner()?.shortName).toBe("admin");
	});

	test("refuses the owner's e-mail and short name in any case", () => {
		const w = world();
		expect(
			code(() => w.guests.add({ ...ROBIN, email: "SAM@Example.com" }, by)),
		).toBe("CONFLICT");
		expect(code(() => w.guests.add({ ...ROBIN, shortName: "sam" }, by))).toBe(
			"CONFLICT",
		);
		expect(w.guests.list()).toEqual([]);
	});

	test("keeps only the hash of a link", () => {
		const w = world();
		const { id, secret } = w.guests.add(ROBIN, by);
		const again = w.guests.newLink(id, by);
		const tables = w.db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.pluck()
			.all() as string[];
		const everything = JSON.stringify(
			tables.map((t) => w.db.$client.prepare(`select * from "${t}"`).all()),
		);
		expect(everything).toContain("robin@example.com");
		expect(everything).not.toContain(secret);
		expect(everything).not.toContain(again.secret);
	});

	test("a new link ends the one before", () => {
		const w = world();
		const { id, secret } = w.guests.add(ROBIN, by);
		w.clock.now += 1000;
		const again = w.guests.newLink(id, by);
		expect(w.guests.invitation(secret)).toBeNull();
		expect(w.guests.invitation(again.secret)).toMatchObject({ personId: id });
		expect(again.expiresAt).toBe(T0 + 1000 + 3 * DAY);
		expect(counts(w).invites).toBe(1);
		// a link is no change of state
		expect(w.guests.get(id)?.stateSince).toBe(T0);
	});

	test("a used link says so", () => {
		const w = world();
		const { secret } = w.guests.add(ROBIN, by);
		w.db.update(appInvite).set({ usedAt: T0 }).run();
		expect(w.guests.invitation(secret)).toEqual({ closed: "used" });
	});

	test("no link for a guest who is off or removed", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		w.guests.switchOff(id, by);
		expect(code(() => w.guests.newLink(id, by))).toBe("CONFLICT");
		w.guests.remove(id, by);
		expect(code(() => w.guests.newLink(id, by))).toBe("CONFLICT");
		expect(counts(w).invites).toBe(0);
	});

	test("switching off ends sessions, grants and links at once; passkeys stay", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		inUse(w, id);
		w.clock.now += 5;
		w.guests.switchOff(id, by);
		expect(counts(w)).toEqual({
			invites: 0,
			passkeys: 1,
			sessions: 0,
			grants: 0,
			access: 1,
		});
		expect(w.guests.get(id)).toMatchObject({
			state: "off",
			stateSince: T0 + 5,
		});
		expect(w.changes()).toBe(1);
	});

	test("signing out everywhere ends sessions and grants and changes no state", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		inUse(w, id);
		w.guests.signOutEverywhere(id, by);
		expect(counts(w)).toMatchObject({ sessions: 0, grants: 0, passkeys: 1 });
		expect(w.guests.get(id)?.state).toBe("active");
	});

	test("switching on gives active with a passkey and invited without", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		w.guests.switchOff(id, by);
		w.guests.switchOn(id, by);
		expect(w.guests.get(id)?.state).toBe("invited");
		inUse(w, id);
		w.guests.switchOff(id, by);
		w.guests.switchOn(id, by);
		expect(w.guests.get(id)?.state).toBe("active");
		expect(code(() => w.guests.switchOn(id, by))).toBe("no error");
		w.guests.remove(id, by);
		expect(code(() => w.guests.switchOn(id, by))).toBe("CONFLICT");
		expect(code(() => w.guests.switchOff(id, by))).toBe("CONFLICT");
		expect(w.guests.get(id)?.state).toBe("removed");
	});

	test("removing keeps the row and the apps, and the e-mail stays taken", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		inUse(w, id);
		w.clock.now += 7;
		w.guests.remove(id, by);
		expect(counts(w)).toEqual({
			invites: 0,
			passkeys: 0,
			sessions: 0,
			grants: 0,
			access: 1,
		});
		expect(w.guests.list()).toEqual([
			expect.objectContaining({ id, state: "removed", stateSince: T0 + 7 }),
		]);
		expect(
			code(() => w.guests.add({ ...ROBIN, shortName: "robin2" }, by)),
		).toBe("CONFLICT");
		expect(
			code(() => w.guests.add({ ...ROBIN, email: "two@example.com" }, by)),
		).toBe("CONFLICT");
	});

	test("undo brings back switched off, without passkeys", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		inUse(w, id);
		expect(code(() => w.guests.undo(id, by))).toBe("CONFLICT");
		w.guests.remove(id, by);
		w.guests.undo(id, by);
		expect(w.guests.get(id)?.state).toBe("off");
		expect(counts(w)).toMatchObject({ passkeys: 0, access: 1 });
	});

	test("never touches the owner", () => {
		const w = world();
		const before = w.owner();
		const id = before?.id ?? "";
		for (const run of [
			() => w.guests.newLink(id, by),
			() => w.guests.switchOff(id, by),
			() => w.guests.switchOn(id, by),
			() => w.guests.remove(id, by),
			() => w.guests.undo(id, by),
			() => w.guests.signOutEverywhere(id, by),
		])
			expect(code(run)).toBe("NOT_FOUND");
		expect(w.guests.get(id)).toBeNull();
		expect(w.owner()).toEqual(before);
		expect(counts(w)).toMatchObject({ invites: 0 });
	});

	test("writes one audit line per change, with no name and no e-mail", () => {
		const w = world();
		const { id } = w.guests.add(ROBIN, by);
		w.guests.newLink(id, by);
		w.guests.signOutEverywhere(id, by);
		w.guests.switchOff(id, by);
		w.guests.switchOn(id, by);
		w.guests.remove(id, by);
		w.guests.undo(id, by);
		const lines = w.db.select().from(audit).all();
		expect(lines.map((l) => l.action)).toEqual([
			"guest.added",
			"guest.link.made",
			"guest.signed-out",
			"guest.switched-off",
			"guest.switched-on",
			"guest.removed",
			"guest.undone",
		]);
		for (const line of lines)
			expect(line).toMatchObject({
				target: id,
				actor: "owner",
				ip: "192.168.1.50",
			});
		expect(JSON.stringify(lines)).not.toMatch(/robin/i);
	});

	test("takes no more than fifty", () => {
		const w = world();
		const make = (n: number) =>
			w.guests.add(
				{ name: `G ${n}`, email: `g${n}@example.com`, shortName: `g${n}` },
				by,
			);
		const first = make(0);
		for (let n = 1; n < MAX_GUESTS; n++) make(n);
		expect(MAX_GUESTS).toBe(50);
		expect(code(() => make(50))).toBe("INVALID");
		// a removed one does not count
		w.guests.remove(first.id, by);
		expect(code(() => make(50))).toBe("no error");
		// and cannot come back past the limit
		expect(code(() => w.guests.undo(first.id, by))).toBe("INVALID");
	});
});
