import { randomBytes } from "node:crypto";
import {
	APPROVAL_BUSY,
	CONFIRM_CODE_NEEDED,
	CONFIRM_MESSAGE,
	DEVICE_UNKNOWN,
	type LoginAnswer,
	NEED_2FA,
	type Network,
	NO_PASSKEY_HERE,
	PASSKEY_FAILED,
	PASSKEY_ONLY,
	PASSKEY_ONLY_CONFIRM,
	PASSWORDLESS_CONFIRM,
	PASSWORDLESS_ON,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import {
	approvalCode,
	knownDevice,
	login,
	loginTotp,
	sessionOn,
	setGatewayNames,
} from "../../test/signin.js";
import {
	createSoftAuthenticator,
	type SoftAuthenticator,
} from "../../test/webauthn.js";
import { type Policy, readPolicy, writePolicy } from "../access/policy.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	audit,
	loginRequest,
	owner,
	passkey,
	session,
	signinFailure,
} from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import { createAuth, type Session } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";
import { totpAt } from "./totp.js";

const T0 = 1_800_000_000_000;
const STEP = 30_000;
const PASSWORD = "correct horse battery";
const IP = "10.0.0.1";
const ORIGIN = "https://neo.lab.example.test";
const ALLOWED = [ORIGIN];

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/**
 * An owner, a working passkey (for example.test, by a real registration ceremony) and a policy on which the Internet signs in with a
 * known device. `totp`: the second factor is on.
 */
async function setup(
	opts: { totp?: boolean; passkey?: boolean; maxFailures?: number } = {},
) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	setGatewayNames(db, "example.test");
	const key = randomBytes(32);
	const clock = { t: T0 };
	const auth = createAuth(db, {
		now: () => clock.t,
		dataKey: key,
		...(opts.maxFailures !== undefined && { maxFailures: opts.maxFailures }),
	});
	await auth.setupWithToken(issueSetupToken(db, clock.t), PASSWORD);
	let secret: Buffer | undefined;
	let recovery: string[] = [];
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
		recovery = auth.totp.confirm(totpAt(secret, Math.floor(clock.t / STEP)));
	}
	/** A fresh code: a code works once, so every call moves the clock one step on (30 s). */
	const code = () => {
		clock.t += STEP;
		return totpAt(secret as Buffer, Math.floor(clock.t / STEP));
	};
	const rules = (change: (p: Policy) => void) => {
		const next = readPolicy(db);
		change(next);
		writePolicy(db, next, "owner", clock.t);
	};
	// The Internet signs in (known devices, and a new one needs the CLI).
	rules((p) => {
		p.signin.internet.allowed = true;
		p.signin.internet.newDevices = "cli";
	});
	const soft = createSoftAuthenticator();
	const ceremony = (over: Record<string, unknown> = {}) => ({
		network: "lan" as Network,
		ip: IP,
		origin: ORIGIN,
		allowedOrigins: ALLOWED,
		...over,
	});
	const add = async (authenticator: SoftAuthenticator = soft) => {
		const bind = {
			purpose: "register" as const,
			network: "lan" as Network,
			ip: IP,
			origin: ORIGIN,
			allowedOrigins: ALLOWED,
			sessionId: "reg",
		};
		const options = await auth.passkeys.registrationOptions(bind);
		return auth.passkeys.verifyRegistration(
			bind,
			options.challenge,
			"MacBook",
			authenticator.register(options, { origin: ORIGIN }),
		);
	};
	const added = opts.passkey === false ? undefined : await add();
	/** The whole passkey sign-in: options, the authenticator, `loginPasskey`. */
	const pkLogin = async (
		o: {
			network?: Network;
			ip?: string;
			cookie?: string | undefined;
			userAgent?: string;
			assert?: Partial<Parameters<SoftAuthenticator["assert"]>[1]>;
			authenticator?: SoftAuthenticator;
		} = {},
	) => {
		const req = {
			ip: o.ip ?? IP,
			network: o.network ?? "lan",
			cookie: o.cookie,
			origin: ORIGIN,
			allowedOrigins: ALLOWED,
		};
		const options = await auth.passkeyLoginOptions(req);
		return auth.loginPasskey({
			...req,
			...(o.userAgent !== undefined && { userAgent: o.userAgent }),
			secure: false,
			challenge: options.challenge,
			response: (o.authenticator ?? soft).assert(options, {
				origin: ORIGIN,
				...o.assert,
			}),
		});
	};
	/** A session on `network`, made without a sign-in (the row only), as the `Session` the router would hold. */
	const sessionFor = (network: Network): Session => {
		const row = sessionOn(db, network, clock.t);
		const s = auth.validate(row.cookie, network);
		if (!s) throw new Error("no session");
		return s;
	};
	const pkConfirm = async (
		s: Session,
		o: { code?: string; ip?: string; assert?: object } = {},
	) => {
		const req = { ip: o.ip ?? IP, origin: ORIGIN, allowedOrigins: ALLOWED };
		const options = await auth.passkeyConfirmOptions(s, req);
		return auth.confirmPasskey(s, {
			...req,
			...(o.code !== undefined && { code: o.code }),
			challenge: options.challenge,
			response: soft.assert(options, { origin: ORIGIN, ...o.assert }),
		});
	};
	const setOwner = (set: Partial<typeof owner.$inferInsert>) =>
		db.update(owner).set(set).run();
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
	const auditRow = (action: string) =>
		db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === action);
	return {
		db,
		auth,
		clock,
		code,
		recovery: () => recovery,
		rules,
		soft,
		added,
		add,
		ceremony,
		pkLogin,
		sessionFor,
		pkConfirm,
		setOwner,
		actions,
		auditRow,
	};
}
type T = Awaited<ReturnType<typeof setup>>;

async function fail(p: Promise<unknown> | (() => unknown)) {
	try {
		await (typeof p === "function" ? p() : p);
	} catch (e) {
		return e as { code: string; message: string };
	}
	throw new Error("did not throw");
}

const answerKind = (a: LoginAnswer) => a.kind;
const criticalAt = (t: T, s: Session) =>
	t.db.select().from(session).where(eq(session.id, s.id)).get()?.criticalAt;
/** What `auth.consumeCritical` says: true when the confirmation was there (and is now spent). */
const consumed = (t: T, s: Session) => {
	try {
		t.auth.consumeCritical(s);
		return true;
	} catch {
		return false;
	}
};

// ---------------------------------------------------------------------------------------------------------------------------
// The table of spec 3.3: PW (passwordless), PO (the network's own Passkey only), RC (code with a passkey), 2FA.
// ---------------------------------------------------------------------------------------------------------------------------

type PasswordResult = "session" | "code" | string;
interface Row {
	name: string;
	pw: boolean;
	po: boolean;
	rc: boolean;
	totp: boolean;
	lan: Expected;
	internet: Expected;
}
interface Expected {
	/** `auth.login` with the password: a session, the code step, or a refusal text. */
	password: PasswordResult;
	/** `auth.loginPasskey`. */
	passkey: "session" | "code";
	/** `auth.confirm` with the password (and the code when 2FA is on): `ok` or a refusal text. */
	confirmPassword: "ok" | string;
	/** `auth.confirmPasskey`: `ok` at once, or `code` when the code must come with it. */
	confirmPasskey: "ok" | "code";
}

const POFF = PASSKEY_ONLY("internet");
const POFF_CONFIRM = PASSKEY_ONLY_CONFIRM("internet");
const ROWS: Row[] = [
	{
		name: "1: nothing on, no 2FA",
		pw: false,
		po: false,
		rc: false,
		totp: false,
		lan: {
			password: "session",
			passkey: "session",
			confirmPassword: "ok",
			confirmPasskey: "ok",
		},
		internet: {
			password: NEED_2FA,
			passkey: "session",
			confirmPassword: "ok",
			confirmPasskey: "ok",
		},
	},
	{
		name: "2: nothing on, 2FA",
		pw: false,
		po: false,
		rc: false,
		totp: true,
		lan: {
			password: "code",
			passkey: "session",
			confirmPassword: "ok",
			confirmPasskey: "ok",
		},
		internet: {
			password: "code",
			passkey: "session",
			confirmPassword: "ok",
			confirmPasskey: "ok",
		},
	},
	{
		name: "3: code with a passkey",
		pw: false,
		po: false,
		rc: true,
		totp: true,
		lan: {
			password: "code",
			passkey: "code",
			confirmPassword: "ok",
			confirmPasskey: "code",
		},
		internet: {
			password: "code",
			passkey: "code",
			confirmPassword: "ok",
			confirmPasskey: "code",
		},
	},
	{
		name: "4: Passkey only, no 2FA",
		pw: false,
		po: true,
		rc: false,
		totp: false,
		lan: {
			password: "session",
			passkey: "session",
			confirmPassword: "ok",
			confirmPasskey: "ok",
		},
		internet: {
			password: POFF,
			passkey: "session",
			confirmPassword: POFF_CONFIRM,
			confirmPasskey: "ok",
		},
	},
	{
		name: "5: Passkey only, 2FA",
		pw: false,
		po: true,
		rc: false,
		totp: true,
		lan: {
			password: "code",
			passkey: "session",
			confirmPassword: "ok",
			confirmPasskey: "ok",
		},
		internet: {
			password: POFF,
			passkey: "session",
			confirmPassword: POFF_CONFIRM,
			confirmPasskey: "ok",
		},
	},
	{
		name: "6: Passkey only, code with a passkey",
		pw: false,
		po: true,
		rc: true,
		totp: true,
		lan: {
			password: "code",
			passkey: "code",
			confirmPassword: "ok",
			confirmPasskey: "code",
		},
		internet: {
			password: POFF,
			passkey: "code",
			confirmPassword: POFF_CONFIRM,
			confirmPasskey: "code",
		},
	},
	{
		name: "7: passwordless, no 2FA",
		pw: true,
		po: false,
		rc: false,
		totp: false,
		lan: {
			password: PASSWORDLESS_ON,
			passkey: "session",
			confirmPassword: PASSWORDLESS_CONFIRM,
			confirmPasskey: "ok",
		},
		internet: {
			password: PASSWORDLESS_ON,
			passkey: "session",
			confirmPassword: PASSWORDLESS_CONFIRM,
			confirmPasskey: "ok",
		},
	},
	{
		name: "8: passwordless, 2FA",
		pw: true,
		po: false,
		rc: false,
		totp: true,
		lan: {
			password: PASSWORDLESS_ON,
			passkey: "session",
			confirmPassword: PASSWORDLESS_CONFIRM,
			confirmPasskey: "ok",
		},
		internet: {
			password: PASSWORDLESS_ON,
			passkey: "session",
			confirmPassword: PASSWORDLESS_CONFIRM,
			confirmPasskey: "ok",
		},
	},
	{
		name: "9: passwordless, code with a passkey",
		pw: true,
		po: false,
		rc: true,
		totp: true,
		lan: {
			password: PASSWORDLESS_ON,
			passkey: "code",
			confirmPassword: PASSWORDLESS_CONFIRM,
			confirmPasskey: "code",
		},
		internet: {
			password: PASSWORDLESS_ON,
			passkey: "code",
			confirmPassword: PASSWORDLESS_CONFIRM,
			confirmPasskey: "code",
		},
	},
];

describe("the combination table of spec 3.3", () => {
	const cases = ROWS.flatMap((row) =>
		(["lan", "internet"] as const).map((network) => ({
			row,
			network,
			expected: row[network],
			title: `${row.name} on ${network}`,
		})),
	);

	test.each(cases)("sign-in: $title", async ({ row, network, expected }) => {
		const t = await setup({ totp: row.totp });
		if (row.po)
			t.rules((p) => {
				p.signin.internet.passkeyOnly = true;
			});
		t.setOwner({ passwordless: row.pw, codeWithPasskey: row.rc });
		const device = knownDevice(t.auth);

		// the password path
		const byPassword = async () => {
			const r = await login(
				t.auth,
				PASSWORD,
				IP,
				undefined,
				false,
				network,
				device,
			);
			if (!("challenge" in r)) return "session";
			// The code step must finish it.
			expect(
				loginTotp(
					t.auth,
					r.challenge,
					t.code(),
					IP,
					undefined,
					false,
					network,
					device,
				).session,
			).toBeDefined();
			return "code";
		};
		if (expected.password === "session" || expected.password === "code")
			expect(await byPassword()).toBe(expected.password);
		else expect((await fail(byPassword())).message).toBe(expected.password);

		// the passkey path
		const answer = (await t.pkLogin({ network, cookie: device })).answer;
		expect(answerKind(answer)).toBe(expected.passkey);
		if (answer.kind === "code") {
			const done = t.auth.loginTotp({
				challenge: answer.challenge,
				code: t.code(),
				ip: IP,
				network,
				cookie: device,
				secure: false,
			});
			expect(done.answer.kind).toBe("session");
		}
	});

	test.each(cases)("confirm: $title", async ({ row, network, expected }) => {
		const t = await setup({ totp: row.totp });
		// The session first (a sign-in, as it was before the settings): then the settings, then the confirm.
		const s = t.sessionFor(network);
		if (row.po)
			t.rules((p) => {
				p.signin.internet.passkeyOnly = true;
			});
		t.setOwner({ passwordless: row.pw, codeWithPasskey: row.rc });

		// with the password (and the code when 2FA is on)
		const withPassword = () =>
			t.auth.confirm(s, PASSWORD, row.totp ? t.code() : undefined, IP);
		if (expected.confirmPassword === "ok") {
			await withPassword();
			expect(consumed(t, s)).toBe(true);
		} else {
			expect((await fail(withPassword())).message).toBe(
				expected.confirmPassword,
			);
			expect(consumed(t, s)).toBe(false);
		}

		// with a passkey
		if (expected.confirmPasskey === "code") {
			expect((await fail(t.pkConfirm(s))).message).toBe(CONFIRM_CODE_NEEDED);
			expect(consumed(t, s)).toBe(false);
			await t.pkConfirm(s, { code: t.code() });
		} else {
			await t.pkConfirm(s);
		}
		expect(consumed(t, s)).toBe(true);
		expect(consumed(t, s)).toBe(false);
	});

	test("with no working passkey every row is the password path alone", async () => {
		for (const row of ROWS) {
			const t = await setup({ totp: row.totp, passkey: false });
			if (row.po)
				t.rules((p) => {
					p.signin.internet.passkeyOnly = true;
				});
			t.setOwner({ passwordless: row.pw, codeWithPasskey: row.rc });
			for (const network of ["lan", "internet"] as const) {
				expect(t.auth.passkeys.passwordOffIn(network)).toBe(false);
				const device = knownDevice(t.auth);
				const r = await login(
					t.auth,
					PASSWORD,
					IP,
					undefined,
					false,
					network,
					device,
				).catch((e: Error) => e);
				if (network === "internet" && !row.totp)
					expect((r as Error).message).toBe(NEED_2FA);
				else expect(r).not.toBeInstanceOf(Error);
				// No passkey to offer.
				expect(
					(
						await fail(
							t.auth.passkeyLoginOptions({
								ip: IP,
								network,
								cookie: device,
								origin: ORIGIN,
								allowedOrigins: ALLOWED,
							}),
						)
					).message,
				).toBe(NO_PASSKEY_HERE);
			}
			// The confirm takes the password, wherever the settings say otherwise.
			const s = t.sessionFor("lan");
			await t.auth.confirm(s, PASSWORD, row.totp ? t.code() : undefined, IP);
		}
	});
});

// ---------------------------------------------------------------------------------------------------------------------------

describe("a passkey sign-in on a known device", () => {
	test("gives the session and the cookies, and audits the method and the passkey", async () => {
		const t = await setup();
		const device = knownDevice(t.auth);
		const done = await t.pkLogin({ cookie: device });
		expect(done.answer).toEqual({ kind: "session" });
		expect(done.session).toMatchObject({ network: "lan" });
		expect(done.setCookies.length).toBe(2);
		expect(done.setCookies[0]).toMatch(/^neo_device=/);
		expect(done.setCookies[1]).toMatch(/^neo_session=/);
		const row = t.auditRow("login.success")[0];
		expect(row?.detail).toMatchObject({
			method: "passkey",
			passkeyId: t.added?.id,
			withCode: false,
		});
		// The use is recorded on the passkey.
		expect(t.auth.passkeys.list()[0]).toMatchObject({
			lastUsedAt: T0,
			lastUsedNetwork: "lan",
		});
	});

	test("the password path audits method password", async () => {
		const t = await setup();
		await login(t.auth, PASSWORD, IP, undefined, false);
		expect(t.auditRow("login.success")[0]?.detail).toMatchObject({
			method: "password",
		});
	});

	test("a failing passkey is UNAUTHENTICATED PASSKEY_FAILED, audited as login.passkey-failure", async () => {
		const t = await setup();
		const device = knownDevice(t.auth);
		const e = await fail(
			t.pkLogin({ cookie: device, assert: { badSignature: true } }),
		);
		expect(e).toMatchObject({
			code: "UNAUTHENTICATED",
			message: PASSKEY_FAILED,
		});
		expect(t.auditRow("login.passkey-failure")).toHaveLength(1);
		expect(t.auditRow("login.passkey-failure")[0]?.detail).toMatchObject({
			network: "lan",
		});
		expect(t.actions()).not.toContain("login.success");
	});
});

describe("a passkey sign-in on a new device", () => {
	test("on the LAN it waits for the approval; the approval row remembers the method, and finishing gives the session", async () => {
		const t = await setup();
		const done = await t.pkLogin({ userAgent: "Safari/605 Macintosh" });
		if (done.answer.kind !== "approval") throw new Error("approval");
		expect(done.answer.via).toBe("button");
		expect(done.setCookies).toEqual([]);
		expect(t.db.select().from(loginRequest).get()?.method).toBe("passkey");
		expect(t.auth.devices.approve("cli", approvalCode(t.db))).not.toBeNull();
		const finished = t.auth.finishApproval({
			challenge: done.answer.challenge,
			ip: IP,
			network: "lan",
			secure: false,
		});
		expect(finished.state).toBe("approved");
		expect(finished.setCookies).toHaveLength(2);
		// The audit row says which passkey let the new device in, and that no code followed.
		expect(t.auditRow("login.success")[0]?.detail).toMatchObject({
			method: "passkey",
			passkeyId: t.added?.id,
			withCode: false,
		});
	});

	test("on a network that takes no new devices the options are refused before the prompt", async () => {
		const t = await setup({ totp: true });
		t.rules((p) => {
			p.signin.internet.newDevices = "none";
		});
		const e = await fail(
			t.auth.passkeyLoginOptions({
				ip: IP,
				network: "internet",
				allowedOrigins: ALLOWED,
				origin: ORIGIN,
			}),
		);
		expect(e).toMatchObject({ code: "FORBIDDEN", message: DEVICE_UNKNOWN });
	});

	test("sign-in switched off on the network: refused at the options", async () => {
		const t = await setup({ totp: true });
		t.rules((p) => {
			p.signin.internet.allowed = false;
		});
		expect(
			(
				await fail(
					t.auth.passkeyLoginOptions({
						ip: IP,
						network: "internet",
						cookie: knownDevice(t.auth),
						allowedOrigins: ALLOWED,
						origin: ORIGIN,
					}),
				)
			).message,
		).toMatch(/switched off/);
	});
});

describe("D3: a passkey does not need 2FA", () => {
	test("on Tailscale with 2FA off the passkey works and the password does not", async () => {
		const t = await setup();
		t.rules((p) => {
			p.signin.tailscale.newDevices = "cli";
		});
		const device = knownDevice(t.auth);
		expect(
			(await t.pkLogin({ network: "tailscale", cookie: device })).answer.kind,
		).toBe("session");
		expect(
			(
				await fail(
					login(t.auth, PASSWORD, IP, undefined, false, "tailscale", device),
				)
			).message,
		).toBe(NEED_2FA);
	});

	test("a passkey approval started while 2FA was off finishes after 2FA is gone (the password one does not)", async () => {
		const t = await setup();
		const done = await t.pkLogin({ network: "tailscale" });
		if (done.answer.kind !== "approval") throw new Error("approval");
		t.auth.devices.approve("cli", approvalCode(t.db));
		const finished = t.auth.finishApproval({
			challenge: done.answer.challenge,
			ip: IP,
			network: "tailscale",
			secure: false,
		});
		expect(finished.state).toBe("approved");
	});
});

describe("Passkey only on the Internet", () => {
	const only = async (opts: { totp?: boolean } = { totp: true }) => {
		const t = await setup(opts);
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		return t;
	};

	test("the password path is refused before the password and the limiter is not touched", async () => {
		const t = await only();
		const device = knownDevice(t.auth);
		// Six refusals: more than the limiter's five failures.
		for (let i = 0; i < 6; i++)
			expect(
				await fail(
					login(t.auth, "wrong", IP, undefined, false, "internet", device),
				),
			).toMatchObject({ code: "FORBIDDEN", message: PASSKEY_ONLY("internet") });
		expect(t.actions()).not.toContain("login.failure");
		// Then a correct passkey still works.
		const done = await t.pkLogin({ network: "internet", cookie: device });
		expect(done.answer.kind).toBe("session");
		// And the password still has all its tries on the LAN.
		for (let i = 0; i < 5; i++)
			expect((await fail(login(t.auth, "wrong", IP))).code).toBe(
				"UNAUTHENTICATED",
			);
	});

	test("a password challenge made before the switch is refused at the code step", async () => {
		const t = await setup({ totp: true });
		const device = knownDevice(t.auth);
		const first = await login(
			t.auth,
			PASSWORD,
			IP,
			undefined,
			false,
			"internet",
			device,
		);
		if (!("challenge" in first)) throw new Error("challenge");
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		expect(
			await fail(() =>
				loginTotp(
					t.auth,
					first.challenge,
					t.code(),
					IP,
					undefined,
					false,
					"internet",
					device,
				),
			),
		).toMatchObject({ code: "FORBIDDEN", message: PASSKEY_ONLY("internet") });
	});

	test("a password approval started before the switch reads expired and is not taken", async () => {
		const t = await setup({ totp: true });
		const first = await t.auth.login({
			password: PASSWORD,
			ip: IP,
			network: "internet",
			secure: false,
		});
		const waiting = await t.auth.login({
			password: PASSWORD,
			ip: IP,
			network: "tailscale",
			secure: false,
		});
		expect(first.answer.kind).toBe("code");
		expect(waiting.answer.kind).toBe("code");
		// An approval row of the password path on the Internet:
		const row = t.auth.devices.startApproval({
			deviceName: "Browser",
			network: "internet",
			ip: IP,
			via: "cli",
			method: "password",
		});
		t.auth.devices.approve("cli", approvalCode(t.db));
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		expect(
			t.auth.finishApproval({
				challenge: row.challenge,
				ip: IP,
				network: "internet",
				secure: false,
			}),
		).toEqual({ state: "expired", setCookies: [] });
		// Not taken: the row is still there.
		expect(t.db.select().from(loginRequest).all()).toMatchObject([
			{ takenAt: null },
		]);
		expect(t.db.select().from(session).all()).toHaveLength(0);
	});

	test("a passkey approval on the same network is not refused", async () => {
		const t = await only();
		const done = await t.pkLogin({ network: "internet" });
		if (done.answer.kind !== "approval") throw new Error("approval");
		t.auth.devices.approve("cli", approvalCode(t.db));
		expect(
			t.auth.finishApproval({
				challenge: done.answer.challenge,
				ip: IP,
				network: "internet",
				secure: false,
			}).state,
		).toBe("approved");
	});

	test("auth.confirm is refused, the passkey confirm works", async () => {
		const t = await only();
		const s = t.sessionFor("internet");
		expect(await fail(t.auth.confirm(s, PASSWORD, t.code(), IP))).toMatchObject(
			{
				code: "FORBIDDEN",
				message: PASSKEY_ONLY_CONFIRM("internet"),
			},
		);
		await t.pkConfirm(s);
		expect(criticalAt(t, s)).not.toBeNull();
	});

	test("the LAN session still confirms with the password", async () => {
		const t = await only();
		const s = t.sessionFor("lan");
		await t.auth.confirm(s, PASSWORD, t.code(), IP);
		expect(consumed(t, s)).toBe(true);
	});
});

describe("passwordless", () => {
	test("the LAN refuses the password and the confirm; the passkey works", async () => {
		const t = await setup();
		const s = t.sessionFor("lan");
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		expect(
			await fail(login(t.auth, PASSWORD, IP, undefined, false, "lan")),
		).toMatchObject({ code: "FORBIDDEN", message: PASSWORDLESS_ON });
		expect(
			(await fail(t.auth.confirm(s, PASSWORD, undefined, IP))).message,
		).toBe(PASSWORDLESS_CONFIRM);
		expect((await t.pkLogin({ cookie: knownDevice(t.auth) })).answer.kind).toBe(
			"session",
		);
	});

	test("removing the last passkey brings the password back on the LAN, and says everywhere", async () => {
		const t = await setup();
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		expect(t.auth.passkeys.remove(t.added?.id as string, "panel")).toEqual({
			name: "MacBook",
			passwordBack: "all",
		});
		expect(
			await login(t.auth, PASSWORD, IP, undefined, false, "lan"),
		).toHaveProperty("session");
	});

	test("a base-domain change brings the password back, and the passkey options say no passkey works", async () => {
		const t = await setup();
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		setGatewayNames(t.db, "new.example");
		expect(
			await login(t.auth, PASSWORD, IP, undefined, false, "lan"),
		).toHaveProperty("session");
		expect(
			(
				await fail(
					t.auth.passkeyLoginOptions({
						ip: IP,
						network: "lan",
						cookie: knownDevice(t.auth),
						origin: ORIGIN,
						allowedOrigins: ALLOWED,
					}),
				)
			).message,
		).toBe(NO_PASSKEY_HERE);
	});

	test("only-off turns it off, and the password is back", async () => {
		const t = await setup();
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		expect(t.auth.passkeys.onlyOff()).toEqual({
			networks: ["internet"],
			passwordless: true,
		});
		expect(
			await login(t.auth, PASSWORD, IP, undefined, false, "lan"),
		).toHaveProperty("session");
		expect(t.auth.passkeys.passwordOffIn("internet")).toBe(false);
	});
});

describe("code with a passkey", () => {
	const withRc = async () => {
		const t = await setup({ totp: true });
		t.auth.passkeys.setAccount({ passwordless: false, codeWithPasskey: true });
		return t;
	};

	test("the passkey answers code; an app code finishes it; the audit says so", async () => {
		const t = await withRc();
		const device = knownDevice(t.auth);
		const first = await t.pkLogin({ cookie: device });
		if (first.answer.kind !== "code") throw new Error("code");
		expect(first.setCookies).toEqual([]);
		expect(t.auditRow("login.totp-required").at(-1)?.detail).toMatchObject({
			method: "passkey",
			passkeyId: t.added?.id,
		});
		const done = t.auth.loginTotp({
			challenge: first.answer.challenge,
			code: t.code(),
			ip: IP,
			network: "lan",
			cookie: device,
			secure: false,
		});
		expect(done.answer.kind).toBe("session");
		expect(t.auditRow("login.success")[0]?.detail).toMatchObject({
			method: "passkey",
			passkeyId: t.added?.id,
			withCode: true,
		});
	});

	test("a recovery code finishes it too (D17), once", async () => {
		const t = await withRc();
		const device = knownDevice(t.auth);
		const recovery = t.recovery()[0] as string;
		const first = await t.pkLogin({ cookie: device });
		if (first.answer.kind !== "code") throw new Error("code");
		const input = {
			challenge: first.answer.challenge,
			code: recovery,
			ip: IP,
			network: "lan" as const,
			cookie: device,
			secure: false,
		};
		expect(t.auth.loginTotp(input).answer.kind).toBe("session");
		// The recovery code is spent.
		const again = await t.pkLogin({ cookie: device });
		if (again.answer.kind !== "code") throw new Error("code");
		const challenge = again.answer.challenge;
		expect(
			await fail(() => t.auth.loginTotp({ ...input, challenge })),
		).toMatchObject({ code: "FORBIDDEN" });
	});

	test("a wrong code is refused and counted by the limiter", async () => {
		const t = await setup({ totp: true, maxFailures: 3 });
		t.auth.passkeys.setAccount({ passwordless: false, codeWithPasskey: true });
		const device = knownDevice(t.auth);
		const first = await t.pkLogin({ cookie: device });
		if (first.answer.kind !== "code") throw new Error("code");
		const input = {
			challenge: first.answer.challenge,
			code: "000000",
			ip: IP,
			network: "lan" as const,
			cookie: device,
			secure: false,
		};
		// The passkey step counted 1, each wrong code 1: the third blocks the address.
		expect(await fail(() => t.auth.loginTotp(input))).toMatchObject({
			code: "FORBIDDEN",
			message: "Invalid credentials",
		});
		expect(await fail(() => t.auth.loginTotp(input))).toMatchObject({
			code: "FORBIDDEN",
		});
		expect(
			(await fail(() => t.auth.loginTotp({ ...input, code: t.code() })))
				.message,
		).toBe("Too many attempts, try again later");
	});

	test("on a password-off network a password challenge is refused at the code step, a passkey one passes", async () => {
		const t = await setup({ totp: true });
		const device = knownDevice(t.auth);
		const pw = await login(
			t.auth,
			PASSWORD,
			IP,
			undefined,
			false,
			"internet",
			device,
		);
		if (!("challenge" in pw)) throw new Error("challenge");
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: true });
		const pk = await t.pkLogin({ network: "internet", cookie: device });
		if (pk.answer.kind !== "code") throw new Error("code");
		expect(
			await fail(() =>
				loginTotp(
					t.auth,
					pw.challenge,
					t.code(),
					IP,
					undefined,
					false,
					"internet",
					device,
				),
			),
		).toMatchObject({ message: PASSWORDLESS_ON });
		expect(
			t.auth.loginTotp({
				challenge: pk.answer.challenge,
				code: t.code(),
				ip: IP,
				network: "internet",
				cookie: device,
				secure: false,
			}).answer.kind,
		).toBe("session");
	});

	test("for an unknown device the approval follows the code", async () => {
		const t = await withRc();
		const first = await t.pkLogin();
		if (first.answer.kind !== "code") throw new Error("code");
		const second = t.auth.loginTotp({
			challenge: first.answer.challenge,
			code: t.code(),
			ip: IP,
			network: "lan",
			secure: false,
		});
		if (second.answer.kind !== "approval") throw new Error("approval");
		expect(t.db.select().from(loginRequest).get()).toMatchObject({
			method: "passkey",
			passkeyId: t.added?.id,
			withCode: true,
		});
		// The approved device's `login.success` row names the passkey and says a code was given.
		expect(t.auth.devices.approve("cli", approvalCode(t.db))).not.toBeNull();
		expect(
			t.auth.finishApproval({
				challenge: second.answer.challenge,
				ip: IP,
				network: "lan",
				secure: false,
			}).state,
		).toBe("approved");
		expect(t.auditRow("login.success")[0]?.detail).toMatchObject({
			method: "passkey",
			passkeyId: t.added?.id,
			withCode: true,
		});
	});

	test("the confirm needs the code with the passkey: none, a recovery code and a wrong code are refused, an app code passes", async () => {
		const t = await withRc();
		const s = t.sessionFor("lan");
		expect((await fail(t.pkConfirm(s))).message).toBe(CONFIRM_CODE_NEEDED);
		expect(
			(await fail(t.pkConfirm(s, { code: t.recovery()[0] as string }))).message,
		).toBe("Invalid credentials");
		expect((await fail(t.pkConfirm(s, { code: "123456" }))).message).toBe(
			"Invalid credentials",
		);
		expect(criticalAt(t, s)).toBeNull();
		await t.pkConfirm(s, { code: t.code() });
		expect(criticalAt(t, s)).not.toBeNull();
		expect(t.auditRow("confirm.success")[0]?.detail).toMatchObject({
			method: "passkey",
			passkeyId: t.added?.id,
			withCode: true,
		});
	});

	test("totp.disable and neo disable-2fa clear it and audit passkey.code-off", async () => {
		const t = await withRc();
		const s = t.sessionFor("lan");
		await t.auth.disableTotp(s, PASSWORD, t.code(), IP, true);
		expect(t.auth.passkeys.account().codeWithPasskey).toBe(false);
		expect(t.auditRow("passkey.code-off")[0]?.detail).toEqual({ by: "panel" });
		// the CLI path
		const u = await withRc();
		u.auth.totp.clear("cli");
		expect(u.auth.passkeys.account().codeWithPasskey).toBe(false);
		expect(u.auditRow("passkey.code-off")[0]?.detail).toEqual({ by: "cli" });
		// the passkey sign-in asks for no code any more
		expect((await u.pkLogin({ cookie: knownDevice(u.auth) })).answer.kind).toBe(
			"session",
		);
	});
});

describe("Passkey only is inert while no passkey works", () => {
	test("no passkey: the password works on that network", async () => {
		const t = await setup({ passkey: false, totp: true });
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		expect(
			await login(
				t.auth,
				PASSWORD,
				IP,
				undefined,
				false,
				"internet",
				knownDevice(t.auth),
			),
		).toHaveProperty("challenge");
	});

	test("after a base-domain change the password works and the options say no passkey works", async () => {
		const t = await setup({ totp: true });
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		setGatewayNames(t.db, "new.example");
		const device = knownDevice(t.auth);
		expect(
			await login(t.auth, PASSWORD, IP, undefined, false, "internet", device),
		).toHaveProperty("challenge");
		expect(
			(
				await fail(
					t.auth.passkeyLoginOptions({
						ip: IP,
						network: "internet",
						cookie: device,
						origin: ORIGIN,
						allowedOrigins: ALLOWED,
					}),
				)
			).message,
		).toBe(NO_PASSKEY_HERE);
	});
});

describe("a passkey sign-in refused because another browser waits", () => {
	/** Another browser at the same address waits, so a browser neod does not know is refused after its proof. */
	const hold = (t: T) =>
		t.auth.devices.startApproval({
			deviceName: "Other",
			network: "lan",
			ip: IP,
			via: "button",
			devices: true,
			method: "password",
		});

	test("leaves what was counted before it", async () => {
		const t = await setup();
		const bad = () => fail(t.pkLogin({ assert: { badSignature: true } }));
		for (let i = 0; i < 4; i++)
			expect((await bad()).message).toBe(PASSKEY_FAILED);
		hold(t);
		expect((await fail(t.pkLogin())).message).toBe(APPROVAL_BUSY);
		expect((await bad()).message).toBe(PASSKEY_FAILED);
		expect((await bad()).message).toBe("Too many attempts, try again later");
	});

	test("counts nothing, also where a recovery code follows the passkey", async () => {
		const t = await setup({ totp: true });
		t.auth.passkeys.setAccount({ passwordless: false, codeWithPasskey: true });
		const recovery = t.recovery()[0] as string;
		hold(t);
		for (let i = 0; i < 8; i++) {
			const first = await t.pkLogin();
			if (first.answer.kind !== "code") throw new Error(first.answer.kind);
			const challenge = first.answer.challenge;
			const refused = await fail(() =>
				t.auth.loginTotp({
					challenge,
					code: recovery,
					ip: IP,
					network: "lan",
					secure: false,
				}),
			);
			expect(refused.message).toBe(APPROVAL_BUSY);
		}
		expect(t.db.select().from(signinFailure).all()).toEqual([]);
	});
});

describe("the limiter", () => {
	test("five failing passkey verifies from one address block passkeys for it, not the password", async () => {
		const t = await setup();
		const device = knownDevice(t.auth);
		for (let i = 0; i < 5; i++)
			expect(
				(
					await fail(
						t.pkLogin({ cookie: device, assert: { badSignature: true } }),
					)
				).message,
			).toBe(PASSKEY_FAILED);
		// Blocked: a correct passkey and the options.
		expect((await fail(t.pkLogin({ cookie: device }))).message).toBe(
			"Too many attempts, try again later",
		);
		// The password is counted apart.
		await login(t.auth, PASSWORD, IP, undefined, false, "lan", device);
		// Another address is fine.
		expect(
			(await t.pkLogin({ cookie: device, ip: "10.0.0.2" })).answer.kind,
		).toBe("session");
	});

	test("a success before the fifth failure resets the count", async () => {
		const t = await setup();
		const device = knownDevice(t.auth);
		for (let i = 0; i < 4; i++)
			await fail(t.pkLogin({ cookie: device, assert: { badSignature: true } }));
		await t.pkLogin({ cookie: device });
		for (let i = 0; i < 4; i++)
			await fail(t.pkLogin({ cookie: device, assert: { badSignature: true } }));
		expect((await t.pkLogin({ cookie: device })).answer.kind).toBe("session");
	});

	test("a counter that goes backwards is a failure and counts", async () => {
		const t = await setup();
		const device = knownDevice(t.auth);
		await t.pkLogin({ cookie: device, assert: { counter: 5 } });
		expect(
			(await fail(t.pkLogin({ cookie: device, assert: { counter: 3 } })))
				.message,
		).toBe(PASSKEY_FAILED);
		expect(t.db.select().from(passkey).get()?.counterAlertAt).not.toBeNull();
		expect(t.auditRow("passkey.counter-regression")).toHaveLength(1);
	});

	test("failing confirms by passkey count against the limit for passkeys", async () => {
		const t = await setup();
		const s = t.sessionFor("lan");
		for (let i = 0; i < 5; i++)
			expect(
				(await fail(t.pkConfirm(s, { assert: { badSignature: true } })))
					.message,
			).toBe(PASSKEY_FAILED);
		expect((await fail(t.pkConfirm(s))).message).toBe(
			"Too many attempts, try again later",
		);
		expect(t.auditRow("confirm.passkey-failure")).toHaveLength(5);
	});
});

describe("confirm by passkey", () => {
	test("sets critical_at, lets one call through and needs a new confirm for the next", async () => {
		const t = await setup();
		const s = t.sessionFor("lan");
		expect(consumed(t, s)).toBe(false);
		await t.pkConfirm(s);
		expect(criticalAt(t, s)).toBe(T0);
		expect(consumed(t, s)).toBe(true);
		expect(await fail(() => t.auth.consumeCritical(s))).toMatchObject({
			message: CONFIRM_MESSAGE,
		});
		expect(t.auditRow("confirm.success")[0]?.detail).toMatchObject({
			method: "passkey",
			withCode: false,
		});
	});

	test("a confirm challenge made for another session does not confirm", async () => {
		const t = await setup();
		const a = t.sessionFor("lan");
		const b = t.sessionFor("lan");
		const req = { ip: IP, origin: ORIGIN, allowedOrigins: ALLOWED };
		const options = await t.auth.passkeyConfirmOptions(a, req);
		expect(
			(
				await fail(
					t.auth.confirmPasskey(b, {
						...req,
						challenge: options.challenge,
						response: t.soft.assert(options, { origin: ORIGIN }),
					}),
				)
			).message,
		).toBe(PASSKEY_FAILED);
		expect(criticalAt(t, b)).toBeNull();
	});

	test("a login challenge cannot confirm", async () => {
		const t = await setup();
		const s = t.sessionFor("lan");
		const options = await t.auth.passkeyLoginOptions({
			ip: IP,
			network: "lan",
			cookie: knownDevice(t.auth),
			origin: ORIGIN,
			allowedOrigins: ALLOWED,
		});
		expect(
			(
				await fail(
					t.auth.confirmPasskey(s, {
						ip: IP,
						origin: ORIGIN,
						allowedOrigins: ALLOWED,
						challenge: options.challenge,
						response: t.soft.assert(options, { origin: ORIGIN }),
					}),
				)
			).message,
		).toBe(PASSKEY_FAILED);
	});
});

// ---------------------------------------------------------------------------------------------------------------------------
// Turning 2FA off (owner q #6): where password and code cannot sign in (passwordless, or the session's network is Passkey only) they
// do not turn 2FA off either: the same passkey confirmation that stands in for the password at every critical call is needed.
// Where the password path is allowed, password + code still does it.
// ---------------------------------------------------------------------------------------------------------------------------

describe("turning 2FA off", () => {
	const on = (t: T) => t.auth.totp.status().enabled;

	test("passwordless: password and code are refused, one passkey confirmation turns it off, and it is spent", async () => {
		const t = await setup({ totp: true });
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		const s = t.sessionFor("lan");
		expect(
			await fail(t.auth.disableTotp(s, PASSWORD, t.code(), IP, true)),
		).toMatchObject({ code: "FORBIDDEN", message: CONFIRM_MESSAGE });
		// nothing was sent to the password check: no failure was counted
		expect(t.auditRow("totp.disable.failure")).toHaveLength(0);
		expect(on(t)).toBe(true);
		await t.pkConfirm(s);
		await t.auth.disableTotp(s, undefined, undefined, IP, true);
		expect(on(t)).toBe(false);
		expect(t.auditRow("totp.disabled")[0]?.detail).toEqual({
			method: "passkey",
		});
		expect(consumed(t, s)).toBe(false);
	});

	test("passwordless: a password in the call does not replace the passkey confirmation", async () => {
		const t = await setup({ totp: true });
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		const s = t.sessionFor("internet");
		expect(
			(await fail(t.auth.disableTotp(s, PASSWORD, undefined, IP, true)))
				.message,
		).toBe(CONFIRM_MESSAGE);
		expect(on(t)).toBe(true);
	});

	test("Passkey only on the session's network: the same, while the LAN keeps password + code", async () => {
		const t = await setup({ totp: true });
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		const away = t.sessionFor("internet");
		expect(
			(await fail(t.auth.disableTotp(away, PASSWORD, t.code(), IP, true)))
				.message,
		).toBe(CONFIRM_MESSAGE);
		expect(on(t)).toBe(true);
		// the LAN allows the password: password + code turn it off there, no passkey needed
		const home = t.sessionFor("lan");
		await t.auth.disableTotp(home, PASSWORD, t.code(), IP, true);
		expect(on(t)).toBe(false);
		expect(t.auditRow("totp.disabled")[0]?.detail ?? null).toBeNull();
	});

	test("Passkey only: the confirmation of a passkey tap turns it off", async () => {
		const t = await setup({ totp: true });
		t.rules((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		const away = t.sessionFor("internet");
		await t.pkConfirm(away, { ...{ code: undefined } });
		await t.auth.disableTotp(away, undefined, undefined, IP, true);
		expect(on(t)).toBe(false);
	});

	test("a confirmation that is older than the window or already used does not count", async () => {
		const t = await setup({ totp: true });
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		const s = t.sessionFor("lan");
		await t.pkConfirm(s);
		t.clock.t += 3 * 60_000;
		expect(
			(await fail(t.auth.disableTotp(s, undefined, undefined, IP, true)))
				.message,
		).toBe(CONFIRM_MESSAGE);
		expect(on(t)).toBe(true);
	});

	test("with a passkey that works nowhere (passwordless is inert without one) the password path stays", async () => {
		const t = await setup({ totp: true, passkey: false });
		t.setOwner({ passwordless: true });
		const s = t.sessionFor("lan");
		await t.auth.disableTotp(s, PASSWORD, t.code(), IP, true);
		expect(on(t)).toBe(false);
	});

	test("where the password path is allowed, the password and the code are both needed", async () => {
		const t = await setup({ totp: true });
		const s = t.sessionFor("lan");
		expect(
			await fail(t.auth.disableTotp(s, undefined, undefined, IP, true)),
		).toMatchObject({ code: "INVALID" });
		expect(
			await fail(t.auth.disableTotp(s, PASSWORD, undefined, IP, true)),
		).toMatchObject({ code: "INVALID" });
		expect(on(t)).toBe(true);
		// a passkey confirmation does not replace them where the password is allowed
		await t.pkConfirm(s);
		expect(
			await fail(t.auth.disableTotp(s, undefined, undefined, IP, true)),
		).toMatchObject({ code: "INVALID" });
		expect(on(t)).toBe(true);
	});

	test("Auth.disableTotp itself keeps API tokens and the Assistant out of the passkey branch, and spends nothing", async () => {
		const t = await setup({ totp: true });
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		const s = t.sessionFor("lan");
		await t.pkConfirm(s);
		// the caller says it is not the panel (an Assistant run, or any caller that is not the owner's browser)
		expect(
			await fail(t.auth.disableTotp(s, undefined, undefined, IP, false)),
		).toMatchObject({ code: "FORBIDDEN", message: CONFIRM_MESSAGE });
		// a stand-in session of an API token never counts, whatever the caller says
		expect(
			await fail(
				t.auth.disableTotp(
					{ ...s, tokenId: "t1" },
					undefined,
					undefined,
					IP,
					true,
				),
			),
		).toMatchObject({ code: "FORBIDDEN", message: CONFIRM_MESSAGE });
		expect(on(t)).toBe(true);
		expect(criticalAt(t, s)).not.toBeNull(); // the owner's confirmation is still there
		await t.auth.disableTotp(s, undefined, undefined, IP, true);
		expect(on(t)).toBe(false);
	});

	test("the confirmation has to be made with a passkey: one made with the password before the policy turned the password off does not count, and is not spent", async () => {
		const t = await setup({ totp: true });
		const s = t.sessionFor("lan");
		await t.auth.confirm(s, PASSWORD, t.code(), IP); // allowed at this moment
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		expect(
			await fail(t.auth.disableTotp(s, undefined, undefined, IP, true)),
		).toMatchObject({ code: "FORBIDDEN", message: CONFIRM_MESSAGE });
		expect(on(t)).toBe(true);
		expect(criticalAt(t, s)).not.toBeNull();
		// a passkey confirmation replaces it and works
		await t.pkConfirm(s);
		await t.auth.disableTotp(s, undefined, undefined, IP, true);
		expect(on(t)).toBe(false);
	});

	test("the confirmation's method is that of the last one made (a passkey confirmation, then a password one, is a password one)", async () => {
		const t = await setup({ totp: true });
		const s = t.sessionFor("lan");
		await t.pkConfirm(s);
		await t.auth.confirm(s, PASSWORD, t.code(), IP);
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		expect(
			(await fail(t.auth.disableTotp(s, undefined, undefined, IP, true)))
				.message,
		).toBe(CONFIRM_MESSAGE);
	});

	test("with 2FA already off it is a conflict, passkey confirmation or not", async () => {
		const t = await setup({ totp: true });
		t.auth.passkeys.setAccount({ passwordless: true, codeWithPasskey: false });
		const s = t.sessionFor("lan");
		t.auth.totp.clear();
		expect(
			await fail(t.auth.disableTotp(s, undefined, undefined, IP, true)),
		).toMatchObject({ code: "CONFLICT" });
	});
});

// An app of `app-login` may ask that the owner's session was proven with a passkey, so the session keeps when it was.
describe("when a session was proven by passkey", () => {
	const passkeyAt = (t: T) =>
		t.db
			.select({ at: session.passkeyAt, revokedAt: session.revokedAt })
			.from(session)
			.all()
			.filter((r) => r.revokedAt === null)
			.map((r) => r.at);

	test("a sign-in with a passkey records it, a sign-in with the password does not", async () => {
		const withPasskey = await setup();
		await withPasskey.pkLogin({ cookie: knownDevice(withPasskey.auth) });
		expect(passkeyAt(withPasskey)).toEqual([T0]);
		const withPassword = await setup();
		await withPassword.auth.login({
			password: PASSWORD,
			ip: IP,
			network: "lan",
			secure: false,
			cookie: knownDevice(withPassword.auth),
		});
		expect(passkeyAt(withPassword)).toEqual([null]);
	});

	test("a confirm by passkey records it on a session made with the password", async () => {
		const t = await setup();
		const s = t.sessionFor("lan");
		expect(passkeyAt(t)).toEqual([null]);
		t.clock.t += 1000;
		await t.pkConfirm(s);
		expect(passkeyAt(t)).toEqual([T0 + 1000]);
	});

	test("a confirm that fails records nothing", async () => {
		const t = await setup();
		const s = t.sessionFor("lan");
		await fail(t.pkConfirm(s, { assert: { uv: false } }));
		expect(passkeyAt(t)).toEqual([null]);
	});
});
