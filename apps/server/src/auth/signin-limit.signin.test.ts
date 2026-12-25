import { randomBytes } from "node:crypto";
import {
	DEVICE_UNKNOWN,
	NEED_2FA,
	type Network,
	SIGNIN_OFF,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	knownDevice,
	login,
	sessionOn,
	setGatewayNames,
	signIn,
} from "../../test/signin.js";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import { type Policy, readPolicy, writePolicy } from "../access/policy.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner, signinFailure } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import { createAuth, type Session } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";
import { createSigninLimit, MAX_WAIT_MS } from "./signin-limit.js";
import { totpAt } from "./totp.js";

const T0 = 1_800_000_000_000;
const STEP = 30_000;
const PASSWORD = "correct horse battery";
const WRONG = "not the password";
const WAIT = "Too many attempts, try again later";
const ORIGIN = "https://neo.lab.example.test";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function setup(opts: { totp?: boolean } = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const key = randomBytes(32);
	const clock = { t: T0 };
	const create = () => createAuth(db, { now: () => clock.t, dataKey: key });
	const auth = create();
	await auth.setupWithToken(issueSetupToken(db, clock.t), PASSWORD);
	let secret: Buffer | undefined;
	if (opts.totp) {
		auth.totp.begin("host");
		secret = Buffer.from(
			decrypt(
				key,
				db.select().from(owner).get()?.totpPendingEnc as string,
				"owner-totp-pending",
			),
			"hex",
		);
		auth.totp.confirm(totpAt(secret, Math.floor(clock.t / STEP)));
	}
	/** A fresh code: a code works once, so every call moves the clock one step on (30 s). */
	const code = () => {
		clock.t += STEP;
		return totpAt(secret as Buffer, Math.floor(clock.t / STEP));
	};
	/** The code of this moment; the clock stays. */
	const codeNow = () => totpAt(secret as Buffer, Math.floor(clock.t / STEP));
	const rules = (change: (p: Policy) => void) => {
		const next = readPolicy(db);
		change(next);
		writePolicy(db, next, "owner", clock.t);
	};
	// Every attempt has an address of its own.
	let addresses = 0;
	const address = () => `10.1.0.${++addresses}`;
	/** A password sign-in; without a cookie, from a browser neod does not know. */
	const attempt = (
		password: string,
		o: { network?: Network; cookie?: string; ip?: string } = {},
	) =>
		auth.login({
			password,
			ip: o.ip ?? address(),
			network: o.network ?? "lan",
			cookie: o.cookie,
			secure: true,
		});
	const codeStep = (
		challenge: string,
		value: string,
		ip: string,
		network: Network = "lan",
	) => auth.loginTotp({ challenge, code: value, ip, network, secure: true });
	/** `count` wrong passwords, each of which is let through. */
	const miss = async (
		count: number,
		o: { network?: Network; cookie?: string } = {},
	) => {
		for (let i = 0; i < count; i++)
			expect((await fail(attempt(WRONG, o))).code).toBe("UNAUTHENTICATED");
	};
	const counts = () =>
		Object.fromEntries(
			db
				.select()
				.from(signinFailure)
				.all()
				.map((r) => [r.key, r.failures]),
		);
	return {
		db,
		auth,
		create,
		clock,
		code,
		codeNow,
		rules,
		address,
		attempt,
		codeStep,
		miss,
		counts,
	};
}

async function fail(p: Promise<unknown> | (() => unknown)) {
	try {
		await (typeof p === "function" ? p() : p);
	} catch (e) {
		return e as { code: string; message: string };
	}
	throw new Error("did not throw");
}

const challengeOf = (result: {
	answer: { kind: string; challenge?: string };
}) => {
	if (result.answer.kind !== "code" || !result.answer.challenge)
		throw new Error(`expected a code challenge, got ${result.answer.kind}`);
	return result.answer.challenge;
};

/** A passkey of the owner: the sign-in with it from a browser neod does not know, and the confirm with it. */
async function withPasskey(t: Awaited<ReturnType<typeof setup>>) {
	setGatewayNames(t.db, "example.test");
	const soft = createSoftAuthenticator();
	const bind = {
		purpose: "register" as const,
		network: "lan" as Network,
		ip: "10.0.0.1",
		origin: ORIGIN,
		allowedOrigins: [ORIGIN],
		sessionId: "reg",
	};
	const options = await t.auth.passkeys.registrationOptions(bind);
	await t.auth.passkeys.verifyRegistration(
		bind,
		options.challenge,
		"MacBook",
		soft.register(options, { origin: ORIGIN }),
	);
	const login = async (ip: string) => {
		const req = {
			ip,
			network: "lan" as Network,
			origin: ORIGIN,
			allowedOrigins: [ORIGIN],
		};
		const asked = await t.auth.passkeyLoginOptions(req);
		return t.auth.loginPasskey({
			...req,
			secure: true,
			challenge: asked.challenge,
			response: soft.assert(asked, { origin: ORIGIN }),
		});
	};
	const confirm = async (s: Session, ip: string, code?: string) => {
		const req = { ip, origin: ORIGIN, allowedOrigins: [ORIGIN] };
		const asked = await t.auth.passkeyConfirmOptions(s, req);
		return t.auth.confirmPasskey(s, {
			...req,
			...(code !== undefined && { code }),
			challenge: asked.challenge,
			response: soft.assert(asked, { origin: ORIGIN }),
		});
	};
	return { login, confirm };
}

/** A session on the LAN, as the router would hold it. */
function sessionOf(t: Awaited<ReturnType<typeof setup>>): Session {
	const row = sessionOn(t.db, "lan", t.clock.t);
	const s = t.auth.validate(row.cookie, "lan");
	if (!s) throw new Error("no session");
	return s;
}

describe("the sign-in counts attempts for the account", () => {
	test("ten attempts for the account go straight through, the next one waits, also with the right password", async () => {
		const t = await setup();
		await t.miss(10);
		for (const password of [WRONG, PASSWORD])
			expect(await fail(t.attempt(password))).toMatchObject({
				code: "FORBIDDEN",
				message: WAIT,
			});
		t.clock.t += 1000;
		expect((await t.attempt(PASSWORD)).answer.kind).toBe("approval");
	});

	test("a known browser signs in while unknown ones wait", async () => {
		const t = await setup();
		await t.miss(10);
		expect((await fail(t.attempt(PASSWORD))).message).toBe(WAIT);
		await signIn(t.auth, PASSWORD, t.address());
	});

	test("a known browser has a count of its own", async () => {
		const t = await setup();
		const cookie = knownDevice(t.auth, "Mine", true);
		await t.miss(10, { cookie });
		expect((await fail(t.attempt(PASSWORD, { cookie }))).message).toBe(WAIT);
		await t.miss(1);
		await signIn(t.auth, PASSWORD, t.address());
		t.clock.t += 1000;
		expect((await t.attempt(PASSWORD, { cookie })).answer.kind).toBe("session");
	});

	test("a passkey signs in while password attempts wait", async () => {
		const t = await setup();
		const passkey = await withPasskey(t);
		await t.miss(10);
		expect((await fail(t.attempt(PASSWORD))).message).toBe(WAIT);
		expect((await passkey.login(t.address())).answer.kind).toBe("approval");
		// The finished sign-in clears the count.
		expect(t.counts()).toEqual({});
	});

	test("with the code asked with a passkey, the codes have a count of their own", async () => {
		const t = await setup({ totp: true });
		const passkey = await withPasskey(t);
		t.db.update(owner).set({ codeWithPasskey: true }).run();
		await t.miss(10);
		const ip = t.address();
		const challenge = challengeOf(await passkey.login(ip));
		expect((await fail(() => t.codeStep(challenge, "000000", ip))).code).toBe(
			"FORBIDDEN",
		);
		expect(t.counts()).toEqual({ "network:lan": 10, "passkey-code": 1 });
		expect(t.codeStep(challenge, t.code(), ip).answer.kind).toBe("approval");
		expect(t.counts()).toEqual({});
	});

	test("after ten codes behind a passkey the next one waits, the passkey does not", async () => {
		const t = await setup({ totp: true });
		const passkey = await withPasskey(t);
		t.db.update(owner).set({ codeWithPasskey: true }).run();
		t.db
			.insert(signinFailure)
			.values({ key: "passkey-code", failures: 10, lastAt: t.clock.t })
			.run();
		const ip = t.address();
		const challenge = challengeOf(await passkey.login(ip));
		expect(
			(await fail(() => t.codeStep(challenge, "000000", ip))).message,
		).toBe(WAIT);
		expect(t.counts()).toEqual({ "passkey-code": 10 });
		// A password from the same unknown browser is not held up by it.
		await t.miss(1);
		expect(t.codeStep(challenge, t.code(), ip).answer.kind).toBe("approval");
	});

	test("confirming with a passkey and a code: the codes count for that browser", async () => {
		const t = await setup({ totp: true });
		const passkey = await withPasskey(t);
		t.db.update(owner).set({ codeWithPasskey: true }).run();
		const s = sessionOf(t);
		for (let i = 0; i < 10; i++)
			expect(
				(await fail(passkey.confirm(s, t.address(), "000000"))).message,
			).not.toBe(WAIT);
		expect(t.counts()).toEqual({ [`device:${s.deviceId}`]: 10 });
		expect(
			(await fail(passkey.confirm(s, t.address(), t.codeNow()))).message,
		).toBe(WAIT);
		await passkey.confirm(s, t.address(), t.code());
		expect(t.counts()).toEqual({});
	});

	test("a passkey alone confirms while that browser's count waits", async () => {
		const t = await setup();
		const passkey = await withPasskey(t);
		const s = sessionOf(t);
		t.db
			.insert(signinFailure)
			.values({
				key: `device:${s.deviceId}`,
				failures: 30,
				lastAt: t.clock.t,
			})
			.run();
		await passkey.confirm(s, t.address());
	});

	test("a code with an unknown challenge adds nothing to the account's count", async () => {
		const t = await setup({ totp: true });
		for (let i = 0; i < 12; i++)
			expect(
				(await fail(() => t.codeStep(`x${i}`, "000000", t.address()))).code,
			).toBe("UNAUTHENTICATED");
		expect(t.counts()).toEqual({});
	});

	test("an attempt refused before the password adds nothing", async () => {
		const plain = await setup();
		expect(
			(await fail(plain.attempt(WRONG, { network: "internet" }))).message,
		).toBe(SIGNIN_OFF("internet"));
		expect(
			(await fail(plain.attempt(WRONG, { network: "tailscale" }))).message,
		).toBe(NEED_2FA);
		expect(plain.counts()).toEqual({});

		const t = await setup({ totp: true });
		t.rules((p) => {
			p.signin.tailscale.newDevices = "none";
		});
		expect(
			(await fail(t.attempt(WRONG, { network: "tailscale" }))).message,
		).toBe(DEVICE_UNKNOWN);
		expect(t.counts()).toEqual({});
	});

	test("an attempt the limit per address refuses adds nothing", async () => {
		const t = await setup();
		for (let i = 0; i < 8; i++)
			await fail(t.attempt(WRONG, { ip: "10.9.9.9" }));
		expect(t.counts()).toEqual({ "network:lan": 5 });
	});

	test("wrong passwords from an address leave passkeys from it open", async () => {
		const t = await setup();
		const passkey = await withPasskey(t);
		const ip = "10.9.9.9";
		for (let i = 0; i < 8; i++) await fail(t.attempt(WRONG, { ip }));
		expect((await passkey.login(ip)).answer.kind).toBe("approval");
	});

	test("wrong passwords of others at an address leave an approved browser there open", async () => {
		const t = await setup();
		const cookie = knownDevice(t.auth, "Mine", true);
		const ip = "10.9.9.9";
		for (let i = 0; i < 8; i++) await fail(t.attempt(WRONG, { ip }));
		expect((await fail(t.attempt(PASSWORD, { ip }))).message).toBe(WAIT);
		expect((await t.attempt(PASSWORD, { ip, cookie })).answer.kind).toBe(
			"session",
		);
	});

	test("an approved browser has five wrong passwords of its own at an address", async () => {
		const t = await setup();
		const cookie = knownDevice(t.auth, "Mine", true);
		const ip = "10.9.9.9";
		for (let i = 0; i < 5; i++) await fail(t.attempt(WRONG, { ip, cookie }));
		expect((await fail(t.attempt(PASSWORD, { ip, cookie }))).message).toBe(
			WAIT,
		);
		// and they leave the others at that address open
		await t.miss(1);
		expect((await t.attempt(PASSWORD, { ip })).answer.kind).toBe("approval");
	});

	test("unlocking from another process clears the counts per address too, once", async () => {
		const t = await setup();
		const ip = "10.9.9.9";
		for (let i = 0; i < 8; i++) await fail(t.attempt(WRONG, { ip }));
		expect((await fail(t.attempt(PASSWORD, { ip }))).message).toBe(WAIT);
		// what `neo signin unlock` calls: the database only, not this server's memory
		createSigninLimit(t.db).clearAll();
		expect((await t.attempt(PASSWORD, { ip })).answer.kind).toBe("approval");
		// from then on the address is counted as before
		for (let i = 0; i < 5; i++)
			expect((await fail(t.attempt(WRONG, { ip }))).code).toBe(
				"UNAUTHENTICATED",
			);
		expect((await fail(t.attempt(PASSWORD, { ip }))).message).toBe(WAIT);
	});

	test("a wait on one network leaves the others alone", async () => {
		const t = await setup({ totp: true });
		await t.miss(10, { network: "tailscale" });
		expect(
			(await fail(t.attempt(PASSWORD, { network: "tailscale" }))).message,
		).toBe(WAIT);
		await t.miss(1);
		expect((await t.attempt(PASSWORD)).answer.kind).toBe("code");
	});

	test("a finished sign-in clears its own count only", async () => {
		const t = await setup();
		const cookie = knownDevice(t.auth, "Mine", true);
		await t.miss(3);
		await t.miss(2, { cookie });
		await t.attempt(PASSWORD, { cookie });
		expect(t.counts()).toEqual({ "network:lan": 3 });
		await t.attempt(PASSWORD);
		expect(t.counts()).toEqual({});
	});

	test("a right password that still needs the code does not clear it", async () => {
		const t = await setup({ totp: true });
		await t.miss(3);
		const ip = t.address();
		const challenge = challengeOf(await t.attempt(PASSWORD, { ip }));
		expect(t.counts()).toEqual({ "network:lan": 4 });
		expect(t.codeStep(challenge, t.code(), ip).answer.kind).toBe("approval");
		expect(t.counts()).toEqual({});
	});

	test("a password and its code count as one attempt, each further code as one more", async () => {
		const t = await setup({ totp: true });
		const ip = t.address();
		const challenge = challengeOf(await t.attempt(PASSWORD, { ip }));
		await fail(() => t.codeStep(challenge, "000000", ip));
		expect(t.counts()).toEqual({ "network:lan": 1 });
		await fail(() => t.codeStep(challenge, "000000", ip));
		expect(t.counts()).toEqual({ "network:lan": 2 });
	});

	test("after the longest wait the code follows the password at once", async () => {
		const t = await setup({ totp: true });
		t.db
			.insert(signinFailure)
			.values({ key: "network:lan", failures: 30, lastAt: t.clock.t })
			.run();
		t.clock.t += MAX_WAIT_MS;
		const ip = t.address();
		const challenge = challengeOf(await t.attempt(PASSWORD, { ip }));
		expect(t.codeStep(challenge, t.codeNow(), ip).answer.kind).toBe("approval");
	});

	test("further codes behind one password wait like further attempts", async () => {
		const t = await setup({ totp: true });
		await t.miss(9);
		const ip = t.address();
		const challenge = challengeOf(await t.attempt(PASSWORD, { ip }));
		const wrongCode = () => fail(() => t.codeStep(challenge, "000000", ip));
		expect((await wrongCode()).message).not.toBe(WAIT);
		expect((await wrongCode()).message).toBe(WAIT);
		t.clock.t += 1000;
		expect((await wrongCode()).message).not.toBe(WAIT);
	});

	test("confirming in a signed-in browser counts for that browser", async () => {
		const t = await setup();
		const signedIn = await login(t.auth, PASSWORD, t.address());
		if (!("session" in signedIn)) throw new Error("expected a session");
		const s = signedIn.session;
		for (let i = 0; i < 10; i++)
			expect(
				(await fail(t.auth.confirm(s, WRONG, undefined, t.address()))).code,
			).toBe("FORBIDDEN");
		expect(
			(await fail(t.auth.confirm(s, PASSWORD, undefined, t.address()))).message,
		).toBe(WAIT);
		expect(t.counts()).toEqual({ [`device:${s.deviceId}`]: 10 });
		await t.miss(1);
		t.clock.t += 1000;
		await t.auth.confirm(s, PASSWORD, undefined, t.address());
		expect(t.counts()).toEqual({ "network:lan": 1 });
	});

	test("one audit row when the waiting starts, with no secret in it", async () => {
		const t = await setup();
		await t.miss(10);
		await fail(t.attempt(WRONG));
		t.clock.t += 1000;
		await t.miss(1);
		const rows = t.db.select().from(audit).all();
		expect(
			rows.filter((r) => r.action === "login.slowed").map((r) => r.detail),
		).toEqual([{ network: "lan" }]);
		expect(JSON.stringify(rows)).not.toContain(WRONG);
		expect(JSON.stringify(rows)).not.toContain(PASSWORD);
	});

	test("the count is kept when neod restarts", async () => {
		const t = await setup();
		await t.miss(10);
		const again = t.create();
		expect(
			(
				await fail(
					again.login({
						password: PASSWORD,
						ip: t.address(),
						network: "lan",
						secure: true,
					}),
				)
			).message,
		).toBe(WAIT);
	});
});
