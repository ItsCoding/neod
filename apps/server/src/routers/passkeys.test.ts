import { randomBytes } from "node:crypto";
import { createHost } from "@neo/host";
import {
	CODE_WITH_PASSKEY_NEEDS_2FA,
	CONFIRM_MESSAGE,
	NO_PASSKEY_HERE,
	PASSKEY_FAILED,
	PASSKEY_ONLY,
	PASSKEYS_NEED_NAME,
	PASSWORDLESS_NEEDS_PASSKEY,
	PasskeyAuthenticationResponse,
	type PasskeyRegistrationResponse,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { addPasskeyRow, setGatewayNames, signIn } from "../../test/signin.js";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import type { Network } from "../access/network.js";
import { PRESET, readPolicy, writePolicy } from "../access/policy.js";
import { createAccessService } from "../access/service.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { totpAt } from "../auth/totp.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const STEP = 30_000;
const PASSWORD = "correct horse battery";
const ORIGIN = "https://neo.lab.example.test";
const SAFARI =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(opts: { totp?: boolean; names?: boolean } = {}) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => void db.$client.close());
	if (opts.names !== false) setGatewayNames(db, "example.test");
	const key = randomBytes(32);
	const auth = createAuth(db, { now: () => clock.now, dataKey: key });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", SAFARI, false);
	const { session } = login;
	const host = createHost({ NEO_HOST: "mock" });
	const csrf = createCsrf(db, T0);
	const access = createAccessService({ db, clock: () => clock.now });
	let secret: Buffer | undefined;
	if (opts.totp) {
		auth.totp.begin("test");
		const pending = db.select().from(owner).get()?.totpPendingEnc as string;
		secret = Buffer.from(decrypt(key, pending, "owner-totp-pending"), "hex");
		auth.totp.confirm(totpAt(secret, Math.floor(clock.now / STEP)));
	}
	const code = () => {
		clock.now += STEP;
		return totpAt(secret as Buffer, Math.floor(clock.now / STEP));
	};
	const ctxOn = (
		network: Network,
		over: Partial<Context> & { signedOut?: boolean } = {},
	) => {
		const { signedOut, ...rest } = over;
		return {
			deps: {
				db,
				auth,
				host,
				clock: () => clock.now,
				config: {
					origins: [],
					features: ["home"],
					version: "1",
					cookieSecure: "false",
				},
			},
			csrf,
			metrics: {},
			terminal: {},
			services: { access, apiTokens: { isActive: () => true } },
			session: signedOut ? null : session,
			ip: network === "internet" ? "8.8.8.8" : "127.0.0.1",
			network,
			peer: "127.0.0.1",
			forwardedProto: undefined,
			origin: ORIGIN,
			policy: {
				transportMode: () => "interim",
				allowedOrigins: () => [ORIGIN],
			},
			refusal: () => {},
			consoleRefusal: () => {},
			userAgent: SAFARI,
			csrfHeader: csrf.token(session.id),
			secureCookie: false,
			requireHttp: () => {},
			setCookie: () => {},
			...rest,
		} as unknown as Context;
	};
	const callerOn = (network: Network, over: Parameters<typeof ctxOn>[1] = {}) =>
		appRouter.createCaller(ctxOn(network, over));
	const confirm = () => {
		if (secret) clock.now += STEP;
		return auth.confirm(
			session,
			PASSWORD,
			secret ? totpAt(secret, Math.floor(clock.now / STEP)) : undefined,
			"127.0.0.1",
		);
	};
	const soft = createSoftAuthenticator();
	/** Confirm with the password, then the whole registration ceremony through the router. */
	const addPasskey = async (
		name = "MacBook Touch ID",
		authenticator = soft,
	) => {
		await confirm();
		const caller = callerOn("lan");
		const options = await caller.passkeys.registerOptions();
		return caller.passkeys.register({
			name,
			challenge: options.challenge,
			response: authenticator.register(options, {
				origin: ORIGIN,
			}) as unknown as PasskeyRegistrationResponse,
		});
	};
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
	return {
		db,
		auth,
		clock,
		session,
		callerOn,
		ctxOn,
		confirm,
		code,
		soft,
		addPasskey,
		actions,
	};
}

const asLogin = (r: unknown) => r as PasskeyAuthenticationResponse;

describe("passkeys.registerOptions", () => {
	test("is critical: without a confirmation it answers CONFIRM_MESSAGE", async () => {
		const t = await setup();
		await expect(t.callerOn("lan").passkeys.registerOptions()).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
	});

	test("with 2FA off and a confirmation by password it answers the options (decision 12), once", async () => {
		const t = await setup();
		expect(t.auth.totp.enabled()).toBe(false);
		await t.confirm();
		const caller = t.callerOn("lan");
		const options = await caller.passkeys.registerOptions();
		expect(options.rp).toEqual({ id: "example.test", name: "neod" });
		await expect(caller.passkeys.registerOptions()).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
	});

	test("a refusal (no RP, 20 passkeys, a wrong address) keeps the confirmation", async () => {
		const t = await setup({ names: false });
		await t.confirm();
		const caller = t.callerOn("lan");
		await expect(caller.passkeys.registerOptions()).rejects.toThrow(
			PASSKEYS_NEED_NAME,
		);
		setGatewayNames(t.db, "example.test");
		for (let i = 0; i < 20; i++) addPasskeyRow(t.db, { rpId: "example.test" });
		await expect(caller.passkeys.registerOptions()).rejects.toThrow(
			"You have 20 passkeys",
		);
		t.db.$client.prepare("delete from passkey").run();
		const wrong = t.callerOn("lan", { origin: "https://neo.lab.other.test" });
		await expect(wrong.passkeys.registerOptions()).rejects.toThrow(
			"Passkeys work only at the panel's https address.",
		);
		// The same confirmation is still there.
		await expect(caller.passkeys.registerOptions()).resolves.toMatchObject({
			rp: { id: "example.test" },
		});
	});

	test("a token session and an Assistant run never pass", async () => {
		const t = await setup();
		await t.confirm();
		const token = t.callerOn("lan", {
			session: { ...t.session, tokenId: "tok-1" },
		});
		await expect(token.passkeys.registerOptions()).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		const assistant = t.callerOn("lan", { assistant: { chatId: "c1" } });
		await expect(assistant.passkeys.registerOptions()).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		// Neither spent the owner's confirmation.
		await expect(
			t.callerOn("lan").passkeys.registerOptions(),
		).resolves.toBeDefined();
	});
});

describe("passkeys.register and list", () => {
	test("a registration with 2FA off lists the new passkey", async () => {
		const t = await setup();
		const view = await t.addPasskey();
		expect(view).toMatchObject({ name: "MacBook Touch ID", works: true });
		const listed = await t.callerOn("lan").passkeys.list();
		expect(listed.passkeys.map((p) => p.id)).toEqual([view.id]);
		expect(listed).toMatchObject({
			rpId: "example.test",
			suggestedName: "Safari on macOS",
			account: { passwordless: false, codeWithPasskey: false },
			codeOffAt: null,
		});
		expect(t.actions()).toContain("passkey.added");
	});

	test("a challenge from another session does not register", async () => {
		const t = await setup();
		await t.confirm();
		const options = await t.callerOn("lan").passkeys.registerOptions();
		const other = await signIn(t.auth, PASSWORD, "127.0.0.2", SAFARI, false);
		const csrf = createCsrf(t.db, T0);
		const caller = appRouter.createCaller({
			...t.ctxOn("lan"),
			session: other.session,
			csrfHeader: csrf.token(other.session.id),
		} as Context);
		await expect(
			caller.passkeys.register({
				name: "x",
				challenge: options.challenge,
				response: t.soft.register(options, {
					origin: ORIGIN,
				}) as unknown as PasskeyRegistrationResponse,
			}),
		).rejects.toThrow(PASSKEY_FAILED);
	});

	test("a token session and an Assistant run cannot register or rename", async () => {
		const t = await setup();
		await t.confirm();
		const options = await t.callerOn("lan").passkeys.registerOptions();
		const response = t.soft.register(options, {
			origin: ORIGIN,
		}) as unknown as PasskeyRegistrationResponse;
		for (const over of [
			{ session: { ...t.session, tokenId: "tok-1" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const caller = t.callerOn("lan", over);
			await expect(
				caller.passkeys.register({
					name: "x",
					challenge: options.challenge,
					response,
				}),
			).rejects.toThrow("Only your own browser session");
			await expect(
				caller.passkeys.rename({ id: "nope", name: "x" }),
			).rejects.toThrow("Only your own browser session");
		}
		// The ceremony is still open for the owner.
		await expect(
			t.callerOn("lan").passkeys.register({
				name: "ok",
				challenge: options.challenge,
				response,
			}),
		).resolves.toMatchObject({ name: "ok" });
	});

	test("list marks a passkey of another RP ID, and carries the time 2FA took the code switch away", async () => {
		const t = await setup({ totp: true });
		addPasskeyRow(t.db, { id: "old", rpId: "old.example", createdAt: 5 });
		await t.addPasskey();
		await t.callerOn("lan").passkeys.list();
		t.auth.passkeys.setAccount({ passwordless: false, codeWithPasskey: true });
		t.clock.now += 1000;
		t.auth.totp.clear("panel");
		const listed = await t.callerOn("lan").passkeys.list();
		expect(listed.passkeys.map((p) => [p.id === "old", p.works])).toEqual([
			[false, true],
			[true, false],
		]);
		expect(listed.codeOffAt).toBe(t.clock.now);
		expect(listed.account.codeWithPasskey).toBe(false);
	});

	test("rename needs no confirmation; an unknown id is NOT_FOUND; the name is checked", async () => {
		const t = await setup();
		const view = await t.addPasskey();
		const caller = t.callerOn("lan");
		await expect(
			caller.passkeys.rename({ id: view.id, name: "  iPhone " }),
		).resolves.toMatchObject({ name: "iPhone" });
		await expect(
			caller.passkeys.rename({ id: "nope", name: "x" }),
		).rejects.toThrow("No such passkey.");
		await expect(
			caller.passkeys.rename({ id: view.id, name: "" }),
		).rejects.toThrow();
	});

	test("rename refuses control, C1, separator and bidi characters in a name", async () => {
		const t = await setup();
		const view = await t.addPasskey();
		const caller = t.callerOn("lan");
		// Code points, not literal characters: a bidi override in the source would be as misleading as in a name.
		for (const code of [
			0x07, 0x0a, 0x9b, 0x61c, 0x200f, 0x2028, 0x202e, 0x2066,
		])
			await expect(
				caller.passkeys.rename({
					id: view.id,
					name: `a${String.fromCodePoint(code)}b`,
				}),
			).rejects.toThrow();
		// Ordinary non-ASCII text stays fine.
		const fine = `Handy von J${String.fromCodePoint(0xf6)}rg ${String.fromCodePoint(0x1f4f1)}`;
		await expect(
			caller.passkeys.rename({ id: view.id, name: fine }),
		).resolves.toMatchObject({ name: fine });
	});
});

describe("the ceremony responses are bounded", () => {
	const base = {
		id: "AAAA",
		rawId: "AAAA",
		type: "public-key",
		response: {
			clientDataJSON: "AAAA",
			authenticatorData: "AAAA",
			signature: "AAAA",
		},
	};
	test("clientExtensionResults has no required key, but a flood of keys or a huge value is refused", () => {
		const parse = (clientExtensionResults: unknown) =>
			PasskeyAuthenticationResponse.safeParse({
				...base,
				clientExtensionResults,
			}).success;
		expect(parse({})).toBe(true);
		expect(parse({ credProps: { rk: true } })).toBe(true);
		const many = Object.fromEntries(
			Array.from({ length: 17 }, (_, i) => [`k${i}`, 1]),
		);
		expect(parse(many)).toBe(false);
		expect(parse({ big: "x".repeat(5000) })).toBe(false);
		expect(parse({ ["k".repeat(65)]: 1 })).toBe(false);
	});
});

describe("passkeys.remove", () => {
	test("needs the confirmation; a refused call (unknown id) keeps it", async () => {
		const t = await setup();
		const view = await t.addPasskey();
		const caller = t.callerOn("lan");
		await expect(caller.passkeys.remove({ id: view.id })).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		await t.confirm();
		await expect(caller.passkeys.remove({ id: "nope" })).rejects.toThrow(
			"No such passkey.",
		);
		await expect(caller.passkeys.remove({ id: view.id })).resolves.toEqual({
			passwordBack: null,
		});
		expect((await caller.passkeys.list()).passkeys).toEqual([]);
	});

	test("says where password and code come back", async () => {
		const t = await setup({ totp: true });
		const view = await t.addPasskey();
		const p = readPolicy(t.db);
		p.signin.tailscale.passkeyOnly = true;
		writePolicy(t.db, p, "owner", T0);
		await t.confirm();
		await expect(
			t.callerOn("lan").passkeys.remove({ id: view.id }),
		).resolves.toEqual({ passwordBack: ["tailscale"] });
	});
});

describe("passkeys.setAccount", () => {
	test("needs the confirmation in both directions", async () => {
		const t = await setup();
		await t.addPasskey();
		const caller = t.callerOn("lan");
		await expect(
			caller.passkeys.setAccount({
				passwordless: true,
				codeWithPasskey: false,
			}),
		).rejects.toThrow(CONFIRM_MESSAGE);
		await t.confirm();
		await expect(
			caller.passkeys.setAccount({
				passwordless: true,
				codeWithPasskey: false,
			}),
		).resolves.toEqual({ passwordless: true, codeWithPasskey: false });
		await expect(
			caller.passkeys.setAccount({
				passwordless: false,
				codeWithPasskey: false,
			}),
		).rejects.toThrow(CONFIRM_MESSAGE);
	});

	test("the checks run first and keep the confirmation", async () => {
		const t = await setup();
		const caller = t.callerOn("lan");
		await t.confirm();
		await expect(
			caller.passkeys.setAccount({
				passwordless: true,
				codeWithPasskey: false,
			}),
		).rejects.toThrow(PASSWORDLESS_NEEDS_PASSKEY);
		await expect(
			caller.passkeys.setAccount({
				passwordless: false,
				codeWithPasskey: true,
			}),
		).rejects.toThrow(CODE_WITH_PASSKEY_NEEDS_2FA);
		// The one confirmation is still there for a valid call.
		await expect(
			caller.passkeys.setAccount({
				passwordless: false,
				codeWithPasskey: false,
			}),
		).resolves.toBeDefined();
	});

	test("a patch changes only the flag it names (an old tab cannot switch the other back on)", async () => {
		const t = await setup({ totp: true });
		await t.addPasskey();
		const caller = t.callerOn("lan");
		await t.confirm();
		await caller.passkeys.setAccount({ codeWithPasskey: true });
		await t.confirm();
		await caller.passkeys.setAccount({ passwordless: true });
		expect(t.auth.passkeys.account()).toEqual({
			passwordless: true,
			codeWithPasskey: true,
		});
		// `neo passkey only-off` switched passwordless off while another tab still showed it on.
		t.auth.passkeys.setAccount({ passwordless: false });
		await t.confirm();
		await expect(
			caller.passkeys.setAccount({ codeWithPasskey: false }),
		).resolves.toEqual({ passwordless: false, codeWithPasskey: false });
		const audited = t.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "passkey.account")
			.map((r) => r.detail);
		expect(audited.at(-1)).toEqual({
			changes: ["codeWithPasskey: true -> false"],
		});
	});

	test("an empty patch or an unknown key is refused", async () => {
		const t = await setup({ totp: true });
		await t.addPasskey();
		await t.confirm();
		const caller = t.callerOn("lan");
		await expect(caller.passkeys.setAccount({})).rejects.toThrow();
		await expect(
			// @ts-expect-error the router takes the two flags only
			caller.passkeys.setAccount({ passwordless: true, other: 1 }),
		).rejects.toThrow();
		expect(t.auth.passkeys.account().passwordless).toBe(false);
	});

	test("a token session and an Assistant run cannot change the account settings", async () => {
		const t = await setup();
		await t.addPasskey();
		await t.confirm();
		for (const over of [
			{ session: { ...t.session, tokenId: "tok-1" } },
			{ assistant: { chatId: "c1" } },
		])
			await expect(
				t
					.callerOn("lan", over)
					.passkeys.setAccount({ passwordless: true, codeWithPasskey: false }),
			).rejects.toThrow(CONFIRM_MESSAGE);
		expect(t.auth.passkeys.account().passwordless).toBe(false);
	});
});

describe("auth.status.passkeys", () => {
	const status = async (t: Awaited<ReturnType<typeof setup>>, n: Network) =>
		(await t.callerOn(n, { signedOut: true }).auth.status()).passkeys;

	test("no RP, none, usable, per-network password off, passwordless and with code", async () => {
		const t = await setup({ totp: true, names: false });
		expect(await status(t, "lan")).toEqual({
			rpId: null,
			usable: false,
			passwordOff: false,
			passwordless: false,
			withCode: false,
		});
		setGatewayNames(t.db, "example.test");
		expect(await status(t, "lan")).toMatchObject({
			rpId: "example.test",
			usable: false,
		});
		await t.addPasskey();
		expect(await status(t, "lan")).toMatchObject({
			usable: true,
			passwordOff: false,
		});
		const p = readPolicy(t.db);
		p.signin.internet.passkeyOnly = true;
		writePolicy(t.db, p, "owner", T0);
		expect(await status(t, "internet")).toMatchObject({
			passwordOff: true,
			passwordless: false,
		});
		expect(await status(t, "lan")).toMatchObject({ passwordOff: false });
		await t.confirm();
		await t
			.callerOn("lan")
			.passkeys.setAccount({ passwordless: true, codeWithPasskey: true });
		expect(await status(t, "lan")).toEqual({
			rpId: "example.test",
			usable: true,
			passwordOff: true,
			passwordless: true,
			withCode: true,
		});
	});
});

describe("the passkey sign-in and confirm through the router", () => {
	test("passkeyOptions then loginPasskey signs in, with the cookies", async () => {
		const t = await setup();
		await t.addPasskey();
		const cookies: string[] = [];
		const device = t.auth.devices
			.issue("Test", "cli", false)
			.cookie.split(";")[0];
		const out = t.callerOn("lan", {
			signedOut: true,
			cookie: device,
			setCookie: (c: string) => void cookies.push(c),
		});
		const options = await out.auth.passkeyOptions();
		expect(options.rpId).toBe("example.test");
		const answer = await out.auth.loginPasskey({
			challenge: options.challenge,
			response: asLogin(t.soft.assert(options, { origin: ORIGIN })),
		});
		expect(answer.kind).toBe("session");
		expect(cookies.some((c) => c.startsWith("neo_session="))).toBe(true);
	});

	test("a bad response is UNAUTHENTICATED with the passkey sentence", async () => {
		const t = await setup();
		await t.addPasskey();
		const device = t.auth.devices
			.issue("Test", "cli", false)
			.cookie.split(";")[0];
		const out = t.callerOn("lan", { signedOut: true, cookie: device });
		const options = await out.auth.passkeyOptions();
		await expect(
			out.auth.loginPasskey({
				challenge: options.challenge,
				response: asLogin(
					t.soft.assert(options, { origin: ORIGIN, badSignature: true }),
				),
			}),
		).rejects.toMatchObject({ message: PASSKEY_FAILED, code: "UNAUTHORIZED" });
	});

	test("a malformed response is refused by the input check", async () => {
		const t = await setup();
		const out = t.callerOn("lan", { signedOut: true });
		await expect(
			out.auth.loginPasskey({
				challenge: "x".repeat(43),
				response: { id: "a".repeat(2000) } as never,
			}),
		).rejects.toThrow();
		await expect(
			out.auth.loginPasskey({
				challenge: "short",
				response: {} as never,
			}),
		).rejects.toThrow();
	});

	test("Passkey only: the password login is refused with its sentence", async () => {
		const t = await setup({ totp: true });
		await t.addPasskey();
		const p = readPolicy(t.db);
		p.signin.internet.allowed = true;
		p.signin.internet.newDevices = "cli";
		p.signin.internet.passkeyOnly = true;
		writePolicy(t.db, p, "owner", T0);
		const out = t.callerOn("internet", { signedOut: true });
		await expect(out.auth.login({ password: PASSWORD })).rejects.toThrow(
			PASSKEY_ONLY("internet"),
		);
	});

	test("options with no working passkey say so", async () => {
		const t = await setup();
		await expect(
			t.callerOn("lan", { signedOut: true }).auth.passkeyOptions(),
		).rejects.toThrow(NO_PASSKEY_HERE);
	});

	test("a passkey confirm lets access.save through once", async () => {
		const t = await setup();
		await t.addPasskey();
		const caller = t.callerOn("lan");
		const options = await caller.auth.confirmPasskeyOptions();
		const result = await caller.auth.confirmPasskey({
			challenge: options.challenge,
			response: asLogin(t.soft.assert(options, { origin: ORIGIN })),
		});
		expect(result.csrfToken).toBeTruthy();
		const policy = structuredClone(PRESET);
		policy.levels.docker.tailscale = "hidden";
		await caller.access.save({ policy, base: PRESET });
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
		// The second save needs a new confirm.
		await expect(caller.access.save({ policy, base: policy })).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
	});

	test("a token session and an Assistant run cannot ask for or give a passkey confirm", async () => {
		const t = await setup();
		await t.addPasskey();
		const options = await t.callerOn("lan").auth.confirmPasskeyOptions();
		const response = asLogin(t.soft.assert(options, { origin: ORIGIN }));
		for (const over of [
			{ session: { ...t.session, tokenId: "tok-1" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const caller = t.callerOn("lan", over);
			await expect(caller.auth.confirmPasskeyOptions()).rejects.toThrow(
				"Only your own browser session",
			);
			await expect(
				caller.auth.confirmPasskey({ challenge: options.challenge, response }),
			).rejects.toThrow("Only your own browser session");
		}
	});

	test("a passkey confirm asks for the code when 'Ask for the code with a passkey' is in force", async () => {
		const t = await setup({ totp: true });
		await t.addPasskey();
		t.auth.passkeys.setAccount({ passwordless: false, codeWithPasskey: true });
		const caller = t.callerOn("lan");
		const first = await caller.auth.confirmPasskeyOptions();
		await expect(
			caller.auth.confirmPasskey({
				challenge: first.challenge,
				response: asLogin(t.soft.assert(first, { origin: ORIGIN })),
			}),
		).rejects.toThrow("Enter your two-factor code with the passkey.");
		const second = await caller.auth.confirmPasskeyOptions();
		await expect(
			caller.auth.confirmPasskey({
				challenge: second.challenge,
				response: asLogin(t.soft.assert(second, { origin: ORIGIN })),
				code: t.code(),
			}),
		).resolves.toHaveProperty("csrfToken");
	});
});
