import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, login, signIn } from "../../test/signin.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit as auditTable, owner, session } from "../db/schema.js";
import { COMMON_PASSWORDS } from "./common-passwords.js";
import { hashPassword } from "./password.js";
import { createAuth, SESSION_COOKIE } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";

/** A password login of an owner without TOTP, as a known device on the LAN: always a session. */
const loginSession = signIn;

const MIN = 60_000;
const HOUR = 60 * MIN;
/** The LAN's default session length: 168 hours. */
const LAN_MS = 168 * HOUR;
const PASSWORD = "correct horse battery";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup() {
	const db: Db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { t: 1_800_000_000_000 };
	const auth = createAuth(db, { now: () => clock.t });
	return { db, clock, auth };
}

async function setupOwner() {
	const ctx = setup();
	const token = issueSetupToken(ctx.db, ctx.clock.t);
	await ctx.auth.setupWithToken(token, PASSWORD);
	return ctx;
}

const tokenOf = (cookie: string) =>
	cookie.split(";")[0]?.split("=")[1] as string;

async function codeOf(p: Promise<unknown>) {
	try {
		await p;
	} catch (e) {
		return e as { code: string; message: string };
	}
	throw new Error("did not throw");
}

describe("password", () => {
	test("hashes are argon2id", async () => {
		expect(await hashPassword("x")).toMatch(/^\$argon2id\$/);
		const { db } = await setupOwner();
		expect(db.select().from(owner).get()?.passwordHash).toMatch(
			/^\$argon2id\$/,
		);
	});
});

describe("setup token", () => {
	test("works once", async () => {
		const { db, clock, auth } = setup();
		const token = issueSetupToken(db, clock.t);
		await auth.setupWithToken(token, PASSWORD);
		expect((await codeOf(auth.setupWithToken(token, PASSWORD))).code).toBe(
			"UNAUTHENTICATED",
		);
	});

	test("expires at 30 minutes", async () => {
		const ok = setup();
		const t1 = issueSetupToken(ok.db, ok.clock.t);
		ok.clock.t += 30 * MIN - 1;
		await ok.auth.setupWithToken(t1, PASSWORD);

		const late = setup();
		const t2 = issueSetupToken(late.db, late.clock.t);
		late.clock.t += 30 * MIN;
		expect((await codeOf(late.auth.setupWithToken(t2, PASSWORD))).code).toBe(
			"UNAUTHENTICATED",
		);
		expect(late.db.select().from(owner).all()).toHaveLength(0);
	});

	test("a wrong token is rejected and the real one survives", async () => {
		const { db, clock, auth } = setup();
		const token = issueSetupToken(db, clock.t);
		expect((await codeOf(auth.setupWithToken("nope", PASSWORD))).code).toBe(
			"UNAUTHENTICATED",
		);
		await auth.setupWithToken(token, PASSWORD);
	});

	test("a too short password does not burn the token", async () => {
		const { db, clock, auth } = setup();
		const token = issueSetupToken(db, clock.t);
		expect((await codeOf(auth.setupWithToken(token, "short"))).code).toBe(
			"INVALID",
		);
		await auth.setupWithToken(token, PASSWORD);
	});

	test("a common password is refused at setup and the token stays good", async () => {
		const { db, clock, auth } = setup();
		const token = issueSetupToken(db, clock.t);
		const [common = ""] = COMMON_PASSWORDS;
		const refused = await codeOf(auth.setupWithToken(token, common));
		expect(refused.code).toBe("INVALID");
		expect(refused.message).toMatch(/common/);
		expect(refused.message).not.toContain(common);
		await auth.setupWithToken(token, PASSWORD);
	});

	test("refuses a second owner", async () => {
		const { db, clock, auth } = await setupOwner();
		const token = issueSetupToken(db, clock.t);
		expect((await codeOf(auth.setupWithToken(token, PASSWORD))).code).toBe(
			"CONFLICT",
		);
	});

	test("the token is stored hashed", () => {
		const { db, clock } = setup();
		const token = issueSetupToken(db, clock.t);
		expect(
			JSON.stringify(db.$client.prepare("select * from setting").all()),
		).not.toContain(token);
	});
});

describe("login", () => {
	test("cookie is __Host-neo_session with Secure; HttpOnly; Path=/ and no Domain", async () => {
		const { auth } = await setupOwner();
		const { cookie } = await loginSession(auth, PASSWORD, "10.0.0.5");
		expect(SESSION_COOKIE).toBe("__Host-neo_session");
		expect(cookie.startsWith("__Host-neo_session=")).toBe(true);
		const attrs = cookie.split("; ").slice(1);
		expect(attrs).toContain("Secure");
		expect(attrs).toContain("HttpOnly");
		expect(attrs).toContain("Path=/");
		expect(cookie.toLowerCase()).not.toContain("domain");
	});

	test("an insecure login drops Secure and the __Host- prefix, and validate accepts both names", async () => {
		const { auth } = await setupOwner();
		const plain = await loginSession(
			auth,
			PASSWORD,
			"10.0.0.5",
			undefined,
			false,
		);
		expect(plain.cookie.startsWith("neo_session=")).toBe(true);
		expect(plain.cookie).not.toContain("Secure");
		expect(auth.validate(plain.cookie, "lan")).not.toBeNull();
		const secure = await loginSession(
			auth,
			PASSWORD,
			"10.0.0.5",
			undefined,
			true,
		);
		expect(secure.cookie.startsWith("__Host-neo_session=")).toBe(true);
		expect(auth.validate(secure.cookie, "lan")).not.toBeNull();
	});

	test("clearCookie follows the same secure choice as login", async () => {
		const { auth } = await setupOwner();
		expect(auth.clearCookie(true)).toMatch(/^__Host-neo_session=;.*; Secure$/);
		expect(auth.clearCookie(false)).toMatch(/^neo_session=;/);
		expect(auth.clearCookie(false)).not.toContain("Secure");
	});

	test("only the SHA-256 of the token is stored", async () => {
		const { db, auth } = await setupOwner();
		const { cookie } = await loginSession(auth, PASSWORD, "10.0.0.5");
		const row = db.select().from(session).get();
		expect(row?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.tokenHash).not.toContain(tokenOf(cookie));
		expect(
			JSON.stringify(db.$client.prepare("select * from audit").all()),
		).not.toContain(tokenOf(cookie));
	});

	test("a wrong password and an unknown owner give the same error", async () => {
		const noOwner = setup();
		const a = await codeOf(login(noOwner.auth, "whatever", "1.1.1.1"));
		const { auth } = await setupOwner();
		const b = await codeOf(loginSession(auth, "wrong password", "1.1.1.1"));
		expect(a.code).toBe("UNAUTHENTICATED");
		expect(b.code).toBe(a.code);
		expect(b.message).toBe(a.message);
	});

	test("wrong password x5 locks that IP for the window", async () => {
		const { clock, auth } = await setupOwner();
		// one browser: each approved browser is counted for itself
		const browser = knownDevice(auth, "Mine", true);
		const from = (password: string, ip: string) =>
			loginSession(auth, password, ip, undefined, true, "lan", browser);
		for (let i = 0; i < 5; i++) {
			expect((await codeOf(from("bad", "9.9.9.9"))).code).toBe(
				"UNAUTHENTICATED",
			);
		}
		// even the right password is refused now
		expect((await codeOf(from(PASSWORD, "9.9.9.9"))).code).toBe("FORBIDDEN");
		// another IP is unaffected
		await from(PASSWORD, "8.8.8.8");
		// after the window the IP may try again
		clock.t += 15 * MIN;
		await from(PASSWORD, "9.9.9.9");
	});

	test("parallel wrong logins from one IP are locked out, not all verified", async () => {
		const { auth } = await setupOwner();
		const browser = knownDevice(auth, "Mine", true);
		const results = await Promise.all(
			Array.from({ length: 10 }, () =>
				codeOf(
					loginSession(auth, "bad", "6.6.6.6", undefined, true, "lan", browser),
				).then((e) => e.code),
			),
		);
		expect(
			results.filter((c) => c === "FORBIDDEN").length,
		).toBeGreaterThanOrEqual(5);
		expect(results.filter((c) => c === "UNAUTHENTICATED")).toHaveLength(5);
	});

	test("a successful login clears the failures", async () => {
		const { auth } = await setupOwner();
		for (let i = 0; i < 4; i++)
			await codeOf(loginSession(auth, "bad", "7.7.7.7"));
		await loginSession(auth, PASSWORD, "7.7.7.7");
		for (let i = 0; i < 4; i++)
			await codeOf(loginSession(auth, "bad", "7.7.7.7"));
		await loginSession(auth, PASSWORD, "7.7.7.7");
	});
});

describe("sessions", () => {
	test("validate finds the session, revoke ends it", async () => {
		const { auth } = await setupOwner();
		const { cookie } = await loginSession(auth, PASSWORD, "10.0.0.5");
		const s = auth.validate(cookie, "lan");
		expect(s).not.toBeNull();
		expect(auth.validate("__Host-neo_session=garbage", "lan")).toBeNull();
		expect(auth.validate("", "lan")).toBeNull();
		auth.revoke((s as { id: string }).id);
		expect(auth.validate(cookie, "lan")).toBeNull();
	});

	test("expires after 7 days (the LAN) and stays dead when the clock goes back", async () => {
		const { clock, auth } = await setupOwner();
		const { cookie } = await loginSession(auth, PASSWORD, "10.0.0.5");
		clock.t += LAN_MS;
		expect(auth.validate(cookie, "lan")).toBeNull();
		clock.t -= 10 * 24 * HOUR;
		expect(auth.validate(cookie, "lan")).toBeNull();
	});

	test("clock skew backwards never extends a session", async () => {
		const { db, clock, auth } = await setupOwner();
		const { cookie } = await loginSession(auth, PASSWORD, "10.0.0.5");
		const before = db.select().from(session).get();
		clock.t += 5 * 24 * HOUR;
		expect(auth.validate(cookie, "lan")).not.toBeNull();
		clock.t -= 8 * 24 * HOUR;
		const s = auth.validate(cookie, "lan");
		expect(s?.expiresAt).toBe(before?.expiresAt);
		const after = db.select().from(session).get();
		expect(after?.expiresAt).toBe(before?.expiresAt);
		expect(after?.lastSeenAt).toBeGreaterThanOrEqual(before?.lastSeenAt ?? 0);
	});

	test("isActive is false once revoked or expired, even if the clock goes back", async () => {
		const { clock, auth } = await setupOwner();
		const first = await loginSession(auth, PASSWORD, "10.0.0.5");
		const second = await loginSession(auth, PASSWORD, "10.0.0.5");
		const a = auth.validate(first.cookie, "lan")?.id as string;
		const b = auth.validate(second.cookie, "lan")?.id as string;
		expect(auth.isActive(a)).toBe(true);
		expect(auth.isActive("no-such-session")).toBe(false);
		auth.revoke(a);
		expect(auth.isActive(a)).toBe(false);
		clock.t += LAN_MS;
		expect(auth.isActive(b)).toBe(false);
		clock.t -= 10 * 24 * HOUR;
		expect(auth.isActive(b)).toBe(false);
	});
});

describe("audit", () => {
	test("records setup, login success and failure, and revoke without secrets", async () => {
		const { db, auth } = await setupOwner();
		await codeOf(loginSession(auth, "bad-password-value", "4.4.4.4"));
		const { cookie } = await loginSession(auth, PASSWORD, "4.4.4.4");
		const s = auth.validate(cookie, "lan");
		auth.revoke((s as { id: string }).id);
		const rows = db.select().from(auditTable).all();
		expect(rows.map((r) => r.action)).toEqual([
			"setup",
			"login.failure",
			"login.success",
			"logout",
		]);
		const dump = JSON.stringify(rows);
		expect(dump).not.toContain("bad-password-value");
		expect(dump).not.toContain(PASSWORD);
		expect(dump).not.toContain(tokenOf(cookie));
		expect(rows[1]?.ip).toBe("4.4.4.4");
		expect(
			db.select().from(owner).where(eq(owner.id, "owner")).get(),
		).toBeDefined();
	});
});
