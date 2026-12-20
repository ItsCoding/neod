import { randomBytes } from "node:crypto";
import { createHost } from "@neo/host";
import {
	CONFIRM_MESSAGE,
	TotpBeginResult,
	TotpConfirmResult,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { base32, totpAt } from "../auth/totp.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner, session } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const STEP = 30_000;
const HOUR = 3_600_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(withKey = true) {
	const db = openDb(":memory:");
	runMigrations(db);
	const key = randomBytes(32);
	const clock = { t: T0 };
	const auth = createAuth(db, {
		now: () => clock.t,
		...(withKey ? { dataKey: key } : {}),
	});
	const logs: string[] = [];
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => clock.t,
		logger: { stream: { write: (line: string) => void logs.push(line) } },
		config: {
			origins: [ORIGIN],
			features: ["home"],
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const post = (path: string, body: unknown, headers: object = {}) =>
		app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: {
				origin: ORIGIN,
				"content-type": "application/json",
				...headers,
			},
			payload: JSON.stringify(body),
		});
	const cookieOf = (res: { headers: Record<string, unknown> }) =>
		sessionCookieOf(
			res.headers["set-cookie"] as string | string[] | undefined,
		) as string;
	/** A new browser: a known device of the owner (one device holds one live session, so each test browser has its own). */
	const newDevice = () => ({ cookie: knownDevice(auth) });
	const login = await post("auth.login", { password: PASSWORD }, newDevice());
	const cookie = cookieOf(login);
	const csrf = login.json().result.data.csrfToken as string;
	const authed = (path: string, body?: unknown) =>
		post(path, body, { cookie, "x-neo-csrf": csrf });
	/** The page's critical step for the test's session: password (and a code when TOTP is on). One confirmation, one critical call. */
	const confirmCritical = async (withCode?: string) => {
		const found = auth.validate(cookie, "lan");
		if (!found) throw new Error("no session");
		await auth.confirm(found, PASSWORD, withCode, "127.0.0.1");
	};
	const secretOf = (column: "totpPendingEnc" | "totpSecretEnc") =>
		Buffer.from(
			decrypt(
				key,
				db.select().from(owner).get()?.[column] as string,
				column === "totpPendingEnc" ? "owner-totp-pending" : "owner-totp",
			),
			"hex",
		);
	const code = (secret: Buffer, offset = 0) =>
		totpAt(secret, Math.floor(clock.t / STEP) + offset);
	/** Runs begin and confirm; returns what the owner would have seen. */
	const enable = async () => {
		await confirmCritical();
		const begin = await authed("totp.begin");
		const secret = secretOf("totpPendingEnc");
		const confirm = await authed("totp.confirm", { code: code(secret) });
		clock.t += STEP;
		return { begin, confirm, secret };
	};
	return {
		app,
		db,
		clock,
		logs,
		cookie,
		csrf,
		authed,
		post,
		cookieOf,
		newDevice,
		confirm: confirmCritical,
		secretOf,
		code,
		enable,
	};
}

describe("totp router", () => {
	test("status is off, begin returns the secret and the URI, confirm returns 10 codes once", async () => {
		const c = await setup();
		const status = await c.app.inject({
			method: "GET",
			url: "/trpc/totp.status",
			headers: { origin: ORIGIN, cookie: c.cookie },
		});
		expect(status.json().result.data).toEqual({
			enabled: false,
			recoveryCodesRemaining: 0,
		});

		const { begin, confirm } = await c.enable();
		const b = TotpBeginResult.parse(begin.json().result.data);
		expect(b.secret).toBe(base32(c.secretOf("totpSecretEnc")));
		const r = TotpConfirmResult.parse(confirm.json().result.data);
		expect(r.recoveryCodes).toHaveLength(10);

		const after = await c.app.inject({
			method: "GET",
			url: "/trpc/totp.status",
			headers: { origin: ORIGIN, cookie: c.cookie },
		});
		const text = after.body;
		expect(JSON.parse(text).result.data).toEqual({
			enabled: true,
			recoveryCodesRemaining: 10,
		});
		// Nothing secret in anything the server says from now on, nor in its logs and audit.
		for (const code of r.recoveryCodes) expect(text).not.toContain(code);
		expect(text).not.toContain(b.secret);
		const everything =
			JSON.stringify(c.db.select().from(audit).all()) + c.logs.join("\n");
		for (const secret of [b.secret, ...r.recoveryCodes]) {
			expect(everything).not.toContain(secret);
		}
		await c.confirm(c.code(c.secretOf("totpSecretEnc")));
		expect((await c.authed("totp.begin")).statusCode).toBe(409);
	});

	test("confirm with a wrong code leaves TOTP off", async () => {
		const c = await setup();
		await c.confirm();
		await c.authed("totp.begin");
		const res = await c.authed("totp.confirm", { code: "000000" });
		expect(res.statusCode).toBe(400);
		expect(c.db.select().from(owner).get()?.totpEnabledAt).toBeNull();
	});

	test("begin twice replaces the pending secret", async () => {
		const c = await setup();
		await c.confirm();
		const first = (await c.authed("totp.begin")).json().result.data.secret;
		await c.confirm();
		const second = (await c.authed("totp.begin")).json().result.data.secret;
		expect(second).not.toBe(first);
		expect(base32(c.secretOf("totpPendingEnc"))).toBe(second);
	});

	test("without the data key begin is UNAVAILABLE", async () => {
		const c = await setup(false);
		await c.confirm();
		expect((await c.authed("totp.begin")).statusCode).toBe(503);
	});

	test("disable needs the password and a current code", async () => {
		const c = await setup();
		const { secret } = await c.enable();
		const bad = [
			{ password: "nope nope nope", code: c.code(secret) },
			{ password: PASSWORD, code: "000000" },
		];
		for (const body of bad) {
			expect((await c.authed("totp.disable", body)).statusCode).toBe(403);
		}
		expect(c.db.select().from(owner).get()?.totpEnabledAt).not.toBeNull();
		const ok = await c.authed("totp.disable", {
			password: PASSWORD,
			code: c.code(secret),
		});
		expect(ok.json().result.data).toEqual({ ok: true });
		expect(c.db.select().from(owner).get()?.totpEnabledAt).toBeNull();
	});

	test("every procedure needs a session", async () => {
		const c = await setup();
		for (const [path, body] of [
			["totp.begin", undefined],
			["totp.confirm", { code: "123456" }],
			["totp.disable", { password: "x", code: "123456" }],
		] as const) {
			expect((await c.post(path, body)).statusCode, path).toBe(401);
		}
	});
});

describe("two-step login over HTTP", () => {
	test("login returns a challenge and no cookie; loginTotp sets the cookie", async () => {
		const c = await setup();
		const { secret } = await c.enable();
		const device = c.newDevice();
		const step1 = await c.post("auth.login", { password: PASSWORD }, device);
		expect(step1.statusCode).toBe(200);
		expect(step1.headers["set-cookie"]).toBeUndefined();
		const data = step1.json().result.data;
		expect(data).toEqual({ kind: "code", challenge: expect.any(String) });
		expect(data.csrfToken).toBeUndefined();
		expect(c.db.select().from(session).all()).toHaveLength(1);

		const step2 = await c.post(
			"auth.loginTotp",
			{ challenge: data.challenge, code: c.code(secret) },
			device,
		);
		expect(step2.statusCode).toBe(200);
		expect(step2.json().result.data.csrfToken).toEqual(expect.any(String));
		const cookie = c.cookieOf(step2);
		expect(c.db.select().from(session).all()).toHaveLength(2);
		const me = await c.app.inject({
			method: "GET",
			url: "/trpc/auth.me",
			headers: { origin: ORIGIN, cookie },
		});
		expect(me.json().result.data).toEqual({
			csrfToken: step2.json().result.data.csrfToken,
		});
	});

	test("the two failure codes: 401 for a dead challenge, 403 for a wrong code on a live one", async () => {
		const c = await setup();
		const { secret } = await c.enable();
		const device = c.newDevice();
		const { challenge } = (
			await c.post("auth.login", { password: PASSWORD }, device)
		).json().result.data;
		const dead = await c.post(
			"auth.loginTotp",
			{ challenge: "nope", code: c.code(secret) },
			device,
		);
		expect(dead.statusCode).toBe(401);
		expect(dead.json().error.data.neoCode).toBe("UNAUTHENTICATED");
		const wrong = await c.post(
			"auth.loginTotp",
			{ challenge, code: "000000" },
			device,
		);
		expect(wrong.statusCode).toBe(403);
		expect(wrong.json().error.data.neoCode).toBe("FORBIDDEN");
		expect(wrong.json().error.message).toBe(dead.json().error.message);
		// The challenge survived the wrong code.
		const ok = await c.post(
			"auth.loginTotp",
			{ challenge, code: c.code(secret) },
			device,
		);
		expect(ok.statusCode).toBe(200);
	});

	test("loginTotp is public and needs no CSRF token", async () => {
		const c = await setup();
		const res = await c.post("auth.loginTotp", {
			challenge: "x",
			code: "123456",
		});
		expect(res.statusCode).toBe(401);
		expect(res.json().error.data.neoCode).toBe("UNAUTHENTICATED");
	});

	test("auth.confirm checks the password and the code, keeps the session and its cookie, and opens one critical call", async () => {
		const c = await setup();
		const { secret } = await c.enable();
		const wrong = await c.authed("auth.confirm", { password: PASSWORD });
		expect(wrong.statusCode).toBe(403);
		expect(c.db.select().from(session).all()[0]?.criticalAt).toBeNull();
		const res = await c.authed("auth.confirm", {
			password: PASSWORD,
			code: c.code(secret),
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["set-cookie"]).toBeUndefined();
		const rows = c.db.select().from(session).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.criticalAt).toBe(c.clock.t);
	});
});

describe("totp router: the critical step and the other sessions", () => {
	test("begin is a critical call (confirm once, one call); confirm and status need nothing extra, hours later too", async () => {
		const c = await setup();
		const refused = await c.authed("totp.begin");
		expect(refused.statusCode).toBe(403);
		expect(refused.json().error).toMatchObject({
			message: CONFIRM_MESSAGE,
			data: { neoCode: "FORBIDDEN" },
		});
		await c.confirm();
		expect((await c.authed("totp.begin")).statusCode).toBe(200);
		// one confirmation, one call
		expect((await c.authed("totp.begin")).statusCode).toBe(403);
		const secret = c.secretOf("totpPendingEnc");
		// the code step needs no confirmation, and no fresh login either
		c.clock.t += 13 * HOUR;
		const status = await c.app.inject({
			method: "GET",
			url: "/trpc/totp.status",
			headers: { origin: ORIGIN, cookie: c.cookie },
		});
		expect(status.json().result.data).toMatchObject({ enabled: false });
		expect(
			(await c.authed("totp.confirm", { code: c.code(secret) })).statusCode,
		).toBe(200);
	});

	test("turning TOTP on revokes every other session and keeps the current one", async () => {
		const c = await setup();
		const other = await c.post(
			"auth.login",
			{ password: PASSWORD },
			c.newDevice(),
		);
		const otherCookie = c.cookieOf(other);
		const status = (cookie: string) =>
			c.app.inject({
				method: "GET",
				url: "/trpc/totp.status",
				headers: { origin: ORIGIN, cookie },
			});
		expect((await status(otherCookie)).statusCode).toBe(200);
		await c.confirm();
		await c.authed("totp.begin");
		// Beginning alone revokes nothing; a wrong code revokes nothing either.
		await c.authed("totp.confirm", { code: "000000" });
		expect((await status(otherCookie)).statusCode).toBe(200);
		await c.authed("totp.confirm", {
			code: c.code(c.secretOf("totpPendingEnc")),
		});
		expect((await status(otherCookie)).statusCode).toBe(401);
		expect((await status(c.cookie)).statusCode).toBe(200);
		const rows = c.db.select().from(session).all();
		expect(rows.filter((row) => row.revokedAt === null)).toHaveLength(1);
		expect(
			c.db
				.select()
				.from(audit)
				.all()
				.map((row) => row.action),
		).toContain("session.revoke-others");
	});
});
