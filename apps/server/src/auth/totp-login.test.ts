import { randomBytes } from "node:crypto";
import { APPROVAL_BUSY } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	knownDevice,
	login,
	loginTotp,
	type TestLogin,
} from "../../test/signin.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner, session, totpRecoveryCode } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import { type Auth, createAuth, SESSION_COOKIE } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";
import { totpAt } from "./totp.js";

const T0 = 1_800_000_000_000;
const STEP = 30_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const PASSWORD = "correct horse battery";
const IP = "10.0.0.1";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function setup() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const key = randomBytes(32);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t, dataKey: key });
	await auth.setupWithToken(issueSetupToken(db, clock.t), PASSWORD);
	// TOTP on, as the owner would have done through the settings page.
	auth.totp.begin("host");
	const secret = Buffer.from(
		decrypt(
			key,
			db.select().from(owner).get()?.totpPendingEnc as string,
			"owner-totp-pending",
		),
		"hex",
	);
	const code = (offset = 0) =>
		totpAt(secret, Math.floor(clock.t / STEP) + offset);
	const recoveryCodes = auth.totp.confirm(code());
	// The confirm code has spent this step.
	clock.t += STEP;
	return { db, auth, clock, code, recoveryCodes, key };
}

async function challengeFor(
	auth: Auth,
	ip = IP,
	browser?: string,
): Promise<string> {
	const result = await login(
		auth,
		PASSWORD,
		ip,
		undefined,
		true,
		"lan",
		browser,
	);
	if (!("challenge" in result)) throw new Error("expected a challenge");
	return result.challenge;
}

async function fail(p: Promise<unknown> | (() => unknown)) {
	try {
		await (typeof p === "function" ? p() : p);
	} catch (e) {
		return e as { code: string; message: string };
	}
	throw new Error("did not throw");
}

const sessionOf = async (auth: Auth): Promise<TestLogin> => {
	const result = await login(auth, PASSWORD, "10.9.9.9");
	if (!("session" in result)) throw new Error("expected a session");
	return result;
};

describe("login with TOTP on", () => {
	test("the password step returns a challenge and creates no session", async () => {
		const { auth, db } = await setup();
		const result = await login(auth, PASSWORD, IP);
		expect(result).toEqual({
			challenge: expect.stringMatching(/^[\w-]{40,}$/),
		});
		expect(db.select().from(session).all()).toHaveLength(0);
		const actions = db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
		expect(actions).toContain("login.totp-required");
		expect(actions).not.toContain("login.success");
	});

	test("a wrong password gets the usual error and no challenge", async () => {
		const { auth } = await setup();
		const error = await fail(login(auth, "wrong", IP));
		expect(error.code).toBe("UNAUTHENTICATED");
	});

	test("the right code opens a session just like a password login", async () => {
		const { auth, db, code } = await setup();
		const challenge = await challengeFor(auth);
		const { cookie, session: s } = loginTotp(
			auth,
			challenge,
			code(),
			IP,
			"ua",
			true,
		);
		expect(cookie).toContain(SESSION_COOKIE);
		expect(cookie).toMatch(/HttpOnly; SameSite=Lax/);
		expect(auth.validate(cookie, "lan")?.id).toBe(s.id);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("login.success");
	});

	test("the plain-HTTP cookie name when secure is false", async () => {
		const { auth, code } = await setup();
		const { cookie } = loginTotp(
			auth,
			await challengeFor(auth),
			code(),
			IP,
			undefined,
			false,
		);
		expect(cookie.startsWith("neo_session=")).toBe(true);
	});

	test("a challenge works once", async () => {
		const { auth, code, clock } = await setup();
		const challenge = await challengeFor(auth);
		loginTotp(auth, challenge, code(), IP);
		clock.t += STEP;
		expect(
			(await fail(() => loginTotp(auth, challenge, code(), IP))).code,
		).toBe("UNAUTHENTICATED");
	});

	test("a challenge lasts 5 minutes", async () => {
		const early = await setup();
		const c1 = await challengeFor(early.auth);
		early.clock.t += 5 * MIN - 1;
		loginTotp(early.auth, c1, early.code(), IP);

		const late = await setup();
		const c2 = await challengeFor(late.auth);
		late.clock.t += 5 * MIN;
		expect(
			(await fail(() => loginTotp(late.auth, c2, late.code(), IP))).code,
		).toBe("UNAUTHENTICATED");
	});

	test("a challenge is bound to the IP that did the password step", async () => {
		const { auth, code } = await setup();
		const challenge = await challengeFor(auth, "10.0.0.1");
		expect(
			(await fail(() => loginTotp(auth, challenge, code(), "10.0.0.2"))).code,
		).toBe("UNAUTHENTICATED");
		// The right IP still works: a stranger's try does not burn it.
		loginTotp(auth, challenge, code(), "10.0.0.1");
	});

	test("a dead challenge is UNAUTHENTICATED, a wrong code on a live one is FORBIDDEN, same message", async () => {
		const { auth, code } = await setup();
		const challenge = await challengeFor(auth, "10.0.0.1");
		const dead = [
			await fail(() => loginTotp(auth, "nope", code(), "10.0.0.1")),
			await fail(() => loginTotp(auth, challenge, code(), "10.0.0.2")),
		];
		for (const e of dead) {
			expect({ code: e.code, message: e.message }).toEqual({
				code: "UNAUTHENTICATED",
				message: "Invalid credentials",
			});
		}
		const wrong = [
			await fail(() => loginTotp(auth, challenge, "000000", "10.0.0.1")),
			await fail(() => loginTotp(auth, challenge, "garbage!", "10.0.0.1")),
			await fail(() => loginTotp(auth, challenge, "abcde-abcde", "10.0.0.1")),
		];
		for (const e of wrong) {
			expect({ code: e.code, message: e.message }).toEqual({
				code: "FORBIDDEN",
				message: "Invalid credentials",
			});
		}
	});

	test("an expired or used challenge is UNAUTHENTICATED even with a right code", async () => {
		const { auth, code, clock } = await setup();
		const expired = await challengeFor(auth, "10.0.0.3");
		const used = await challengeFor(auth, "10.0.0.4");
		loginTotp(auth, used, code(), "10.0.0.4");
		clock.t += 5 * MIN;
		expect(
			(await fail(() => loginTotp(auth, expired, code(), "10.0.0.3"))).code,
		).toBe("UNAUTHENTICATED");
		expect(
			(await fail(() => loginTotp(auth, used, code(), "10.0.0.4"))).code,
		).toBe("UNAUTHENTICATED");
	});

	test("wrong codes leave the challenge alive until it is used up", async () => {
		const { auth, code } = await setup();
		const challenge = await challengeFor(auth);
		for (let i = 0; i < 3; i++) {
			await fail(() => loginTotp(auth, challenge, "000000", IP));
		}
		loginTotp(auth, challenge, code(), IP);
	});

	test("a code of a time step that was already used is refused (replay)", async () => {
		const { auth, code } = await setup();
		const c = code();
		loginTotp(auth, await challengeFor(auth), c, IP);
		const second = await challengeFor(auth);
		expect((await fail(() => loginTotp(auth, second, c, IP))).code).toBe(
			"FORBIDDEN",
		);
	});

	test("a recovery code signs in once", async () => {
		const { auth, recoveryCodes, db } = await setup();
		const [first] = recoveryCodes as [string];
		loginTotp(auth, await challengeFor(auth), first, IP);
		expect(auth.totp.status().recoveryCodesRemaining).toBe(9);
		expect(
			db
				.select()
				.from(totpRecoveryCode)
				.all()
				.filter((r) => r.usedAt !== null),
		).toHaveLength(1);
		const again = await challengeFor(auth);
		expect((await fail(() => loginTotp(auth, again, first, IP))).code).toBe(
			"FORBIDDEN",
		);
	});

	test("a recovery code is not used up while another device waits for its approval", async () => {
		const { auth, recoveryCodes, clock } = await setup();
		const [first, second] = recoveryCodes as [string, string];
		/** From a browser neod does not know. */
		const attempt = async (given: string) => {
			const from = { ip: IP, network: "lan" as const, secure: true };
			const step1 = await auth.login({ ...from, password: PASSWORD });
			if (step1.answer.kind !== "code") throw new Error(step1.answer.kind);
			return auth.loginTotp({
				...from,
				challenge: step1.answer.challenge,
				code: given,
			});
		};
		expect((await attempt(first)).answer.kind).toBe("approval");
		await expect(attempt(second)).rejects.toThrow(APPROVAL_BUSY);
		expect(auth.totp.status().recoveryCodesRemaining).toBe(9);
		// a button press cannot tell the two apart: it approves neither
		expect(auth.devices.approve("button")).toBeNull();
		// where the owner's devices can approve, a browser waits five minutes
		clock.t += 5 * MIN;
		expect((await attempt(second)).answer.kind).toBe("approval");
		expect(auth.totp.status().recoveryCodesRemaining).toBe(8);
	});

	test("without a valid challenge no code is spent", async () => {
		const { auth, recoveryCodes, code } = await setup();
		await fail(() => loginTotp(auth, "nope", recoveryCodes[0] as string, IP));
		await fail(() => loginTotp(auth, "nope", code(), IP));
		expect(auth.totp.status().recoveryCodesRemaining).toBe(10);
		loginTotp(auth, await challengeFor(auth), code(), IP);
	});
});

/** One approved browser for both steps: each approved browser is counted for itself. */
function oneBrowser(auth: Auth) {
	const cookie = knownDevice(auth, "Mine", true);
	return {
		password: (ip: string) =>
			login(auth, PASSWORD, ip, undefined, true, "lan", cookie),
		challenge: (ip: string) => challengeFor(auth, ip, cookie),
		code: (challenge: string, value: string, ip: string) =>
			loginTotp(auth, challenge, value, ip, undefined, true, "lan", cookie),
	};
}

describe("rate limit shared with the password step", () => {
	test("5 wrong codes lock the IP out, the right code and the password too", async () => {
		const { auth, code } = await setup();
		const browser = oneBrowser(auth);
		const challenge = await browser.challenge("7.7.7.7");
		// The password step counted once; four wrong codes make five.
		for (let i = 0; i < 4; i++) {
			await fail(() => browser.code(`x${i}`, "000000", "7.7.7.7"));
		}
		expect(
			(await fail(() => browser.code(challenge, code(), "7.7.7.7"))).code,
		).toBe("FORBIDDEN");
		expect((await fail(browser.password("7.7.7.7"))).code).toBe("FORBIDDEN");
		// Another IP is unaffected.
		loginTotp(auth, await challengeFor(auth, "8.8.8.8"), code(), "8.8.8.8");
	});

	test("the password step does not wipe the count of wrong codes", async () => {
		const { auth } = await setup();
		const browser = oneBrowser(auth);
		let guesses = 0;
		for (let i = 0; i < 20; i++) {
			const r = await browser.password("6.6.6.6").catch((e: unknown) => e);
			if (!("challenge" in (r as object))) break;
			guesses++;
			await fail(() =>
				browser.code(
					(r as { challenge: string }).challenge,
					"000000",
					"6.6.6.6",
				),
			);
		}
		expect(guesses).toBeLessThanOrEqual(5);
		expect((await fail(browser.password("6.6.6.6"))).code).toBe("FORBIDDEN");
	});

	test("a finished sign-in clears the count", async () => {
		const { auth, code, clock } = await setup();
		for (let round = 0; round < 3; round++) {
			const challenge = await challengeFor(auth, "5.5.5.5");
			await fail(() => loginTotp(auth, challenge, "000000", "5.5.5.5"));
			loginTotp(auth, challenge, code(), "5.5.5.5");
			clock.t += STEP;
		}
	});

	test("parallel wrong codes from one IP are locked out", async () => {
		const { auth } = await setup();
		const browser = oneBrowser(auth);
		const challenge = await browser.challenge("4.4.4.4");
		const results = await Promise.all(
			Array.from({ length: 10 }, () =>
				Promise.resolve()
					.then(() => browser.code(challenge, "000000", "4.4.4.4"))
					.then(
						() => "ok",
						(e: { message: string }) => e.message,
					),
			),
		);
		// The password step counted once, so four wrong codes were checked and the other six were refused unchecked.
		expect(results.filter((m) => m === "Invalid credentials")).toHaveLength(4);
		expect(results.filter((m) => m.startsWith("Too many"))).toHaveLength(6);
	});

	test("failures are audited, without the code", async () => {
		const { auth, db } = await setup();
		await fail(() => loginTotp(auth, "nope", "123456", IP));
		const rows = db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "login.totp-failure");
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).not.toContain("123456");
		expect(rows[0]?.ip).toBe(IP);
	});
});

describe("closed without the data key", () => {
	test("a TOTP code cannot be checked, so no session opens", async () => {
		const withKey = await setup();
		// Same database, an Auth that has no key (the key file is gone).
		const keyless = createAuth(withKey.db, { now: () => withKey.clock.t });
		const challenge = await challengeFor(keyless);
		expect(
			(await fail(() => loginTotp(keyless, challenge, withKey.code(), IP)))
				.code,
		).toBe("UNAVAILABLE");
		expect(withKey.db.select().from(session).all()).toHaveLength(0);
	});
});

describe("confirm (the critical step)", () => {
	test("needs the password, and the code while TOTP is on", async () => {
		const { auth, code, clock, db, recoveryCodes } = await setup();
		const { cookie } = loginTotp(auth, await challengeFor(auth), code(), IP);
		clock.t += 13 * HOUR;
		const stale = auth.validate(cookie, "lan") as NonNullable<
			ReturnType<Auth["validate"]>
		>;
		const wrong = [
			await fail(auth.confirm(stale, "wrong password", code(), IP)),
			await fail(auth.confirm(stale, PASSWORD, undefined, IP)),
			await fail(auth.confirm(stale, PASSWORD, "000000", IP)),
		];
		for (const e of wrong) {
			expect({ code: e.code, message: e.message }).toEqual({
				code: "FORBIDDEN",
				message: "Invalid credentials",
			});
		}
		expect(db.select().from(session).get()?.criticalAt).toBeNull();
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action === "confirm.failure"),
		).toHaveLength(3);
		// A recovery code does not do for the code (spec 5: a current 6-digit code), and is not spent by the try.
		expect(
			(await fail(auth.confirm(stale, PASSWORD, recoveryCodes[0], IP))).code,
		).toBe("FORBIDDEN");
		expect(auth.totp.status().recoveryCodesRemaining).toBe(10);
		expect(db.select().from(session).get()?.criticalAt).toBeNull();
	});

	test("a wrong password spends no code", async () => {
		const { auth, code, clock } = await setup();
		const { cookie } = loginTotp(auth, await challengeFor(auth), code(), IP);
		clock.t += STEP;
		const s = auth.validate(cookie, "lan") as NonNullable<
			ReturnType<Auth["validate"]>
		>;
		await fail(auth.confirm(s, "wrong password", code(), IP));
		await auth.confirm(s, PASSWORD, code(), IP);
	});

	test("counts against the same limiter", async () => {
		const { auth, code } = await setup();
		const { cookie } = loginTotp(
			auth,
			await challengeFor(auth, "3.3.3.3"),
			code(),
			"3.3.3.3",
		);
		const s = auth.validate(cookie, "lan") as NonNullable<
			ReturnType<Auth["validate"]>
		>;
		for (let i = 0; i < 5; i++)
			await fail(auth.confirm(s, "wrong password", undefined, "2.2.2.2"));
		expect(
			(await fail(auth.confirm(s, PASSWORD, code(), "2.2.2.2"))).code,
		).toBe("FORBIDDEN");
	});

	test("without TOTP the password alone is enough", async () => {
		const { auth, db, clock } = await setup();
		auth.totp.clear();
		const { cookie } = await sessionOf(auth);
		clock.t += 13 * HOUR;
		const s = auth.validate(cookie, "lan") as NonNullable<
			ReturnType<Auth["validate"]>
		>;
		await auth.confirm(s, PASSWORD, undefined, IP);
		expect(db.select().from(session).get()?.criticalAt).toBe(clock.t);
	});

	test("a revoked session cannot be refreshed", async () => {
		const { auth } = await setup();
		auth.totp.clear();
		const { session: s } = await sessionOf(auth);
		auth.revoke(s.id);
		expect((await fail(auth.confirm(s, PASSWORD, undefined, IP))).code).toBe(
			"UNAUTHENTICATED",
		);
	});
});

describe("confirm", () => {
	test("takes the password and a current 6-digit app code; a recovery code is refused and stays unspent", async () => {
		const { auth, code, clock, recoveryCodes } = await setup();
		const { session: s } = loginTotp(
			auth,
			await challengeFor(auth),
			code(),
			IP,
		);
		clock.t += STEP;
		for (const c of [recoveryCodes[0] as string, undefined, "12345", ""]) {
			expect((await fail(auth.confirm(s, PASSWORD, c, IP))).code).toBe(
				"FORBIDDEN",
			);
		}
		expect(auth.totp.status().recoveryCodesRemaining).toBe(10);
		expect(() => auth.consumeCritical(s)).toThrow();
		await auth.confirm(s, PASSWORD, code(), IP);
		expect(() => auth.consumeCritical(s)).not.toThrow();
	});
});

describe("disable", () => {
	test("needs the password and a current app code", async () => {
		const { auth, code, clock, db, recoveryCodes } = await setup();
		const { session: s } = loginTotp(
			auth,
			await challengeFor(auth),
			code(),
			IP,
		);
		clock.t += STEP;
		for (const [password, c] of [
			["wrong password", code()],
			[PASSWORD, "000000"],
			[PASSWORD, recoveryCodes[0] as string],
		] as const) {
			expect(
				(await fail(auth.disableTotp(s, password, c, IP, true))).code,
			).toBe("FORBIDDEN");
		}
		expect(auth.totp.status()).toEqual({
			enabled: true,
			recoveryCodesRemaining: 10,
		});

		await auth.disableTotp(s, PASSWORD, code(), IP, true);
		expect(auth.totp.status()).toEqual({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
		expect(db.select().from(totpRecoveryCode).all()).toHaveLength(0);
		expect(db.select().from(owner).get()).toMatchObject({
			totpSecretEnc: null,
			totpEnabledAt: null,
		});
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toEqual(
			expect.arrayContaining(["totp.disabled", "totp.disable.failure"]),
		);
		// Back to a password-only login.
		await sessionOf(auth);
	});

	test("is a conflict while TOTP is off", async () => {
		const { auth, code } = await setup();
		const { session: s } = loginTotp(
			auth,
			await challengeFor(auth),
			code(),
			IP,
		);
		auth.totp.clear();
		expect(
			(await fail(auth.disableTotp(s, PASSWORD, "123456", IP, true))).code,
		).toBe("CONFLICT");
	});
});
