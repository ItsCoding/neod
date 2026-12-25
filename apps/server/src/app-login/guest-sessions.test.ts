import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { sessionOn } from "../../test/signin.js";
import {
	createAuth,
	INSECURE_SESSION_COOKIE,
	SESSION_COOKIE,
} from "../auth/sessions.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appInvite,
	appPasskey,
	appPerson,
	appSession,
	owner,
} from "../db/schema.js";
import {
	createGuestSessions,
	GUEST_COOKIE,
	GUEST_SESSION_MS,
	GUEST_SESSIONS_MAX,
} from "./guest-sessions.js";
import { createGuests } from "./guests.js";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const by = { actor: "owner" };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function world() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: 1 })
		.run();
	db.update(appPerson)
		.set({ email: "sam@example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const clock = { now: T0 };
	const guests = createGuests(db, () => clock.now);
	const sessions = createGuestSessions(db, () => clock.now);
	const id = guests.add(
		{ name: "Robin", email: "robin@example.com", shortName: "robin" },
		by,
	).id;
	db.insert(appPasskey)
		.values({
			id: "p1",
			personId: id,
			credentialId: "c",
			publicKey: Buffer.from([1]),
			counter: 0,
			rpId: "example.net",
			name: "Phone",
			createdAt: T0,
		})
		.run();
	const setState = (state: "invited" | "active" | "off" | "removed") =>
		db.update(appPerson).set({ state }).where(eq(appPerson.id, id)).run();
	setState("active");
	const create = (userAgent = "Browser") =>
		sessions.create({
			personId: id,
			passkeyId: "p1",
			network: "lan",
			userAgent,
		});
	const cookie = (value: string) => `${GUEST_COOKIE}=${value}`;
	return { db, clock, guests, sessions, id, create, cookie, setState };
}

describe("a guest's sessions", () => {
	test("only the hash is kept", () => {
		const w = world();
		const made = w.create("x".repeat(1000));
		expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const stored = JSON.stringify(w.db.select().from(appSession).all());
		expect(stored).not.toContain(made.token);
		expect(
			w.db.select().from(appSession).get()?.userAgent.length,
		).toBeLessThanOrEqual(300);
		expect(w.sessions.of(w.cookie(made.token))).toEqual({
			id: made.id,
			personId: w.id,
			network: "lan",
		});
		expect(w.sessions.of(`a=1; ${w.cookie(made.token)}`)).not.toBeNull();
		for (const header of [
			undefined,
			"",
			w.cookie("x".repeat(43)),
			`${w.cookie(made.token)}; ${w.cookie(made.token)}`,
			`neo_guest=${made.token}`,
		])
			expect(w.sessions.of(header), header).toBeNull();
	});

	test("ends after twelve hours", () => {
		const w = world();
		const made = w.create();
		expect(GUEST_SESSION_MS).toBe(12 * HOUR);
		expect(made.expiresAt).toBe(T0 + 12 * HOUR);
		w.clock.now = made.expiresAt - 1;
		expect(w.sessions.of(w.cookie(made.token))).not.toBeNull();
		expect(w.sessions.live(made.id)).toBe(true);
		w.clock.now = made.expiresAt;
		expect(w.sessions.of(w.cookie(made.token))).toBeNull();
		expect(w.sessions.live(made.id)).toBe(false);
	});

	test("none for a guest who is off, removed or invited", () => {
		const w = world();
		const made = w.create();
		for (const state of ["off", "removed", "invited"] as const) {
			w.setState(state);
			expect(w.sessions.of(w.cookie(made.token)), state).toBeNull();
			expect(w.sessions.live(made.id), state).toBe(false);
			expect(() => w.create(), state).toThrow();
		}
		w.setState("active");
		expect(w.sessions.live(made.id)).toBe(true);
	});

	test("none with another guest's passkey or for the owner", () => {
		const w = world();
		const ownerId = w.db
			.select()
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get()?.id as string;
		for (const personId of [ownerId, "0".repeat(32)])
			expect(() =>
				w.sessions.create({
					personId,
					passkeyId: "p1",
					network: "lan",
					userAgent: "",
				}),
			).toThrow();
		expect(w.db.select().from(appSession).all()).toEqual([]);
	});

	test("the eleventh session ends the oldest", () => {
		const w = world();
		const all = Array.from({ length: GUEST_SESSIONS_MAX }, () => {
			w.clock.now += 1;
			return w.create();
		});
		expect(GUEST_SESSIONS_MAX).toBe(10);
		w.clock.now += 1;
		const next = w.create();
		expect(w.db.select().from(appSession).all()).toHaveLength(10);
		expect(w.sessions.live(all[0]?.id as string)).toBe(false);
		expect(w.sessions.live(all[1]?.id as string)).toBe(true);
		expect(w.sessions.live(next.id)).toBe(true);
	});

	test("ending one, and all", () => {
		const w = world();
		const a = w.create();
		const b = w.create();
		w.sessions.end(a.id);
		expect(w.sessions.live(a.id)).toBe(false);
		expect(w.sessions.live(b.id)).toBe(true);
		w.sessions.endAll(w.id);
		expect(w.sessions.live(b.id)).toBe(false);
	});

	test("a sweep drops ended sessions, and invitations thirty days past their end", () => {
		const w = world();
		w.create();
		const day = 24 * HOUR;
		const invites = () => w.db.select().from(appInvite).all().length;
		w.clock.now = T0 + 3 * day + 30 * day - 1;
		w.sessions.sweep();
		expect(w.db.select().from(appSession).all()).toEqual([]);
		expect(invites()).toBe(1);
		w.clock.now += 1;
		w.sessions.sweep();
		expect(invites()).toBe(0);
	});

	test("the panel does not take it, and a panel cookie is no guest session", () => {
		const w = world();
		const made = w.create();
		const auth = createAuth(w.db, {
			now: () => T0,
			dataKey: randomBytes(32),
		});
		for (const name of [SESSION_COOKIE, INSECURE_SESSION_COOKIE, GUEST_COOKIE])
			expect(auth.validate(`${name}=${made.token}`, "lan"), name).toBeNull();
		const mine = sessionOn(w.db, "lan", T0);
		const token = mine.cookie.split("=")[1] as string;
		expect(w.sessions.of(w.cookie(token))).toBeNull();
		expect(w.sessions.live(mine.id)).toBe(false);
	});
});
