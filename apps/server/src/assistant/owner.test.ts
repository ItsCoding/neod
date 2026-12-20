import { describe, expect, test } from "vitest";
import { sessionOn, signIn } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { resetPassword, revokeSessions } from "../cli/neo.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { ownerOfContext } from "./owner.js";

// The owner of a run: the session is looked up again on every call, and the context can set no cookie.

describe("ownerOfContext", () => {
	test("the session and the CSRF token are the session's own at each call, and a revoked session is gone", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => 1_800_000_000_000 });
		await auth.setupWithToken(
			issueSetupToken(db, 1_800_000_000_000),
			"correct horse battery",
		);
		const login = await signIn(
			auth,
			"correct horse battery",
			"1.2.3.4",
			"ua",
			false,
		);
		if (!("cookie" in login)) throw new Error("no session");
		const csrf = createCsrf(db, 1);
		const base = {
			deps: { auth },
			csrf,
			cookie: login.cookie,
			session: login.session,
			ip: "1.2.3.4",
			csrfHeader: undefined,
		} as unknown as Context;
		const owner = ownerOfContext(base);
		const ctx = owner.context();
		expect(ctx.session?.id).toBe(login.session.id);
		expect(ctx.csrfHeader).toBe(csrf.token(login.session.id));
		expect(owner).toMatchObject({
			ownerId: login.session.ownerId,
			ip: "1.2.3.4",
		});
		expect(() => ctx.setCookie("x")).toThrow();
		expect(() => ctx.requireHttp()).toThrow();
		auth.revoke(login.session.id);
		const after = owner.context();
		expect(after.session).toBeNull();
		expect(after.csrfHeader).toBeUndefined();
	});
});

describe("ownerOfContext and a sign-in in another session", () => {
	async function twoSessions() {
		const clock = { now: 1_800_000_000_000 };
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => clock.now });
		await auth.setupWithToken(
			issueSetupToken(db, clock.now),
			"correct horse battery",
		);
		const login = async (ip: string, deviceCookie?: string) => {
			const made = await signIn(
				auth,
				"correct horse battery",
				ip,
				"ua",
				false,
				"lan",
				deviceCookie,
			);
			if (!("cookie" in made)) throw new Error("no session");
			return made;
		};
		const started = await login("1.2.3.4");
		const csrf = createCsrf(db, 1);
		const base = {
			deps: { auth },
			csrf,
			cookie: started.cookie,
			session: started.session,
			ip: "1.2.3.4",
		} as unknown as Context;
		return {
			clock,
			db,
			auth,
			login,
			started,
			csrf,
			owner: ownerOfContext(base),
		};
	}

	test("the run's own session while it is live, even when another is newer", async () => {
		const { clock, login, started, owner } = await twoSessions();
		clock.now += 3_600_000;
		await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(started.session.id);
	});

	/** The LAN with an idle limit, so a session can idle out. */
	const idleLan = (
		db: ReturnType<typeof openDb>,
		t: number,
		minutes: number,
	) => {
		const p = readPolicy(db);
		p.signin.lan.idleMinutes = minutes;
		writePolicy(db, p, "owner", t);
	};

	test("its own session idled out: the newest live session of the owner carries the run, with that session's CSRF token", async () => {
		const { clock, db, login, started, csrf, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		const ctx = owner.context();
		expect(ctx.session?.id).toBe(phone.session.id);
		expect(ctx.csrfHeader).toBe(csrf.token(phone.session.id));
		expect(ctx.session?.id).not.toBe(started.session.id);
	});

	test("its own session reached its maximum length: the run falls back to another live session", async () => {
		const { clock, db, login, owner } = await twoSessions();
		const p = readPolicy(db);
		p.signin.lan.maxHours = 2;
		writePolicy(db, p, "owner", clock.now);
		clock.now += 3 * 3_600_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
	});

	test("its own session idled out, the run fell back to another session, then its device is revoked: the run stops", async () => {
		const { clock, db, auth, login, started, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		expect(auth.endedByTime(started.session.id)).toBe(true);
		expect(auth.devices.revoke(started.session.deviceId)).not.toBeNull();
		expect(auth.endedByTime(started.session.id)).toBe(false);
		const ctx = owner.context();
		expect(ctx.session).toBeNull();
		expect(ctx.csrfHeader).toBeUndefined();
		// The other session is untouched.
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("its own session reached its maximum length, the run fell back, then its device is revoked: the run stops", async () => {
		const { clock, db, auth, login, started, owner } = await twoSessions();
		const p = readPolicy(db);
		p.signin.lan.maxHours = 2;
		writePolicy(db, p, "owner", clock.now);
		clock.now += 3 * 3_600_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		expect(auth.endedByTime(started.session.id)).toBe(true);
		expect(auth.devices.revoke(started.session.deviceId)).not.toBeNull();
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("its own session was replaced by a sign-in of its device, a second session is live, then the device is revoked: the run stops", async () => {
		const { auth, login, started, owner } = await twoSessions();
		const phone = await login("5.6.7.8");
		const again = await login("1.2.3.4", started.deviceCookie);
		expect([phone.session.id, again.session.id]).toContain(
			owner.context().session?.id,
		);
		expect(auth.endedByTime(started.session.id)).toBe(true);
		expect(auth.devices.revoke(started.session.deviceId)).not.toBeNull();
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(phone.session.id)).toBe(true);
		expect(auth.isActive(again.session.id)).toBe(false);
	});

	test("its own session idled out, the run fell back to another session, then 2FA is turned on from that session: the run stops", async () => {
		const { clock, db, auth, login, started, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		// Nothing else was live: the count is the live sessions it signed out.
		expect(auth.revokeOthers(phone.session.id)).toBe(0);
		expect(auth.endedByTime(started.session.id)).toBe(false);
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("its own session idled out, the run fell back to another session, then sign-in is switched off on its network: the run stops", async () => {
		const { clock, db, auth, csrf, login } = await twoSessions();
		// Sign-in can be switched off on Tailscale (never on the LAN). A Tailscale sign-in needs 2FA, so the row is made directly.
		const made = sessionOn(db, "tailscale", clock.now);
		const laptop = auth.validate(made.cookie, "tailscale");
		if (!laptop) throw new Error("no session");
		const owner = ownerOfContext({
			deps: { auth },
			csrf,
			cookie: made.cookie,
			session: laptop,
			ip: "100.64.0.5",
		} as unknown as Context);
		const p = readPolicy(db);
		p.signin.tailscale.idleMinutes = 10;
		writePolicy(db, p, "owner", clock.now);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		const off = readPolicy(db);
		off.signin.tailscale.allowed = false;
		writePolicy(db, off, "owner", clock.now);
		expect(auth.endedByTime(laptop.id)).toBe(false);
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("its own session idled out, the run fell back, then a logout with its cookie: the run stops, the phone stays", async () => {
		const { clock, db, auth, login, started, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		// `auth.logout` (`logoutProcedure`): the cookie's session ended by time, so it is the one the logout ends.
		const id = auth.timedOutOf(started.cookie);
		expect(id).toBe(started.session.id);
		auth.revoke(id as string);
		expect(auth.endedByTime(started.session.id)).toBe(false);
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("its own session idled out, the run fell back, then `neo reset-password` and a new sign-in: the run stays stopped", async () => {
		const { clock, db, auth, login, started, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		expect(await resetPassword(db, clock.now, "another long password")).toBe(
			true,
		);
		expect(auth.endedByTime(started.session.id)).toBe(false);
		// The owner signs in again with the new password: the run does not go on under that session.
		const again = await signIn(
			auth,
			"another long password",
			"5.6.7.8",
			"ua",
			false,
		);
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(again.session.id)).toBe(true);
	});

	test("its own session idled out, the run fell back, then `neo sessions revoke` and a new sign-in: the run stays stopped", async () => {
		const { clock, db, auth, login, started, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		// The count is the live sessions it signed out (the phone's).
		expect(revokeSessions(db, clock.now)).toBe(1);
		expect(auth.endedByTime(started.session.id)).toBe(false);
		const again = await login("5.6.7.8");
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(again.session.id)).toBe(true);
	});

	test("its own session idled out, the run fell back, then `neo sessions revoke <its id>`: the run stops, the phone stays", async () => {
		const { clock, db, auth, login, started, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		const phone = await login("5.6.7.8");
		expect(owner.context().session?.id).toBe(phone.session.id);
		expect(revokeSessions(db, clock.now, started.session.id)).toBe(0);
		expect(auth.endedByTime(started.session.id)).toBe(false);
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("its own session idled out and no other is live: the run has no session", async () => {
		const { clock, db, owner } = await twoSessions();
		idleLan(db, clock.now, 10);
		clock.now += 11 * 60_000;
		expect(owner.context().session).toBeNull();
	});

	test("its own session was replaced by a new sign-in of its device: the run goes on under the new session", async () => {
		const { login, started, owner } = await twoSessions();
		const again = await login("1.2.3.4", started.deviceCookie);
		expect(again.session.id).not.toBe(started.session.id);
		expect(owner.context().session?.id).toBe(again.session.id);
	});

	test("a logout of its own session stops the run, though another session is live", async () => {
		const { auth, login, started, owner } = await twoSessions();
		await login("5.6.7.8");
		auth.revoke(started.session.id);
		const ctx = owner.context();
		expect(ctx.session).toBeNull();
		expect(ctx.csrfHeader).toBeUndefined();
	});

	test("revoking the device of its own session stops the run, though another session is live", async () => {
		const { auth, login, started, owner } = await twoSessions();
		const phone = await login("5.6.7.8");
		expect(auth.devices.revoke(started.session.deviceId)).not.toBeNull();
		expect(owner.context().session).toBeNull();
		// The other session is untouched.
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("the sessions that turning 2FA on ends take the run of such a session with them", async () => {
		const { auth, login, started, owner } = await twoSessions();
		const phone = await login("5.6.7.8");
		expect(auth.revokeOthers(phone.session.id)).toBe(1);
		expect(owner.context().session).toBeNull();
		expect(auth.isActive(phone.session.id)).toBe(true);
		expect(auth.isActive(started.session.id)).toBe(false);
	});

	test("a session whose end has no reason (a row from before 0060) or that is unknown does not hand the run over", async () => {
		const { auth, db, started } = await twoSessions();
		auth.revoke(started.session.id);
		db.$client.prepare("update session set ended_by = null").run();
		expect(auth.endedByTime(started.session.id)).toBe(false);
		expect(auth.endedByTime("no-such-session")).toBe(false);
	});

	test("no live session of the owner is left: the run has no session", async () => {
		const { auth, started, owner } = await twoSessions();
		auth.revoke(started.session.id);
		expect(owner.context().session).toBeNull();
	});
});
