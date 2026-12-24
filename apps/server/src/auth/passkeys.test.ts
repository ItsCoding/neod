import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { addPasskeyRow, setGatewayNames } from "../../test/signin.js";
import {
	createSoftAuthenticator,
	type SoftAuthenticator,
} from "../../test/webauthn.js";
import { PRESET, readPolicy, writePolicy } from "../access/policy.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner, passkey, setting } from "../db/schema.js";
import {
	type Binding,
	countWorkingPasskeys,
	createPasskeys,
	mockPasskeyRpId,
	rpIdOf,
	rpOrigins,
} from "./passkeys.js";

const T0 = 1_800_000_000_000;
const ORIGIN = "https://neo.lab.example.test";
const ALLOWED = [ORIGIN, "https://pub.example.test"];

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup(
	opts: {
		names?: string | null;
		override?: string | null;
		mock?: boolean;
	} = {},
) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: 1 })
		.run();
	if (opts.names !== null) setGatewayNames(db, opts.names ?? "example.test");
	const clock = { now: T0 };
	const totp = { on: false };
	const pk = createPasskeys(db, {
		now: () => clock.now,
		totpEnabled: () => totp.on,
		...(opts.override !== undefined && { rpIdOverride: opts.override }),
		...(opts.mock !== undefined && { mock: opts.mock }),
	});
	const b = (over: Partial<Binding> = {}): Binding => ({
		purpose: "login",
		network: "lan",
		ip: "10.0.0.5",
		origin: ORIGIN,
		allowedOrigins: ALLOWED,
		sessionId: null,
		...over,
	});
	/** A full registration ceremony with `auth`. */
	const register = async (
		auth: SoftAuthenticator = createSoftAuthenticator(),
		name = "MacBook Touch ID",
		over: Partial<Binding> = {},
	) => {
		const bind = b({ purpose: "register", sessionId: "s1", ...over });
		const options = await pk.registrationOptions(bind);
		const response = auth.register(options, { origin: ORIGIN });
		const view = await pk.verifyRegistration(
			bind,
			options.challenge,
			name,
			response,
		);
		return { view, auth };
	};
	/** A full login ceremony; returns the verify result. */
	const login = async (
		auth: SoftAuthenticator,
		assert: Parameters<SoftAuthenticator["assert"]>[1] = { origin: ORIGIN },
		over: Partial<Binding> = {},
	) => {
		const options = await pk.authenticationOptions(b(over));
		return pk.verifyAuthentication(
			b(over),
			options.challenge,
			auth.assert(options, assert),
		);
	};
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
	const setPolicy = (mutate: (p: typeof PRESET) => void) => {
		const p = structuredClone(readPolicy(db));
		mutate(p);
		writePolicy(db, p, "owner", T0);
	};
	const setOwner = (set: Partial<typeof owner.$inferInsert>) =>
		db.update(owner).set(set).run();
	return {
		db,
		pk,
		clock,
		totp,
		b,
		register,
		login,
		actions,
		setPolicy,
		setOwner,
	};
}

describe("mockPasskeyRpId", () => {
	test("is honoured only on the mock host and only for localhost", () => {
		expect(mockPasskeyRpId("mock", "localhost")).toBe("localhost");
		expect(mockPasskeyRpId("real", "localhost")).toBeUndefined();
		expect(mockPasskeyRpId(undefined, "localhost")).toBeUndefined();
		expect(mockPasskeyRpId("mock", "example.test")).toBeUndefined();
		expect(mockPasskeyRpId("mock", undefined)).toBeUndefined();
	});
});

describe("relying party", () => {
	test("the base domain is the RP ID; without names there is none", () => {
		const t = setup();
		expect(rpIdOf(t.db)).toBe("example.test");
		expect(t.pk.rpId()).toBe("example.test");
		const none = setup({ names: null });
		expect(rpIdOf(none.db)).toBeNull();
		expect(none.pk.rpId()).toBeNull();
	});

	test("the override replaces the base domain on the mock host only", () => {
		expect(rpIdOf(setup().db, "localhost")).toBe("localhost");
		expect(setup({ override: "localhost", mock: true }).pk.rpId()).toBe(
			"localhost",
		);
		// Not on a real host, whatever the seam says.
		expect(setup({ override: "localhost" }).pk.rpId()).toBe("example.test");
	});

	test("rpOrigins keeps the https origins at or under the RP ID", () => {
		const origins = rpOrigins(
			"example.test",
			[
				"https://neo.lab.example.test",
				"https://pub.example.test",
				"https://example.test",
				"https://neo.lab.other.test",
				"https://notexample.test",
				"http://neo.lab.example.test",
				"http://127.0.0.1:8080",
				"http://localhost:8080",
			],
			false,
		);
		expect(origins).toEqual([
			"https://neo.lab.example.test",
			"https://pub.example.test",
			"https://example.test",
		]);
	});

	test("on the mock host with RP ID localhost the http://localhost origins count", () => {
		const allowed = [
			"http://localhost:8080",
			"http://127.0.0.1:8080",
			"https://localhost",
			"https://neo.lab.example.test",
		];
		expect(rpOrigins("localhost", allowed, true)).toEqual([
			"http://localhost:8080",
		]);
		// Off the mock host only an https origin can match, and a plain-http loopback one never does.
		expect(rpOrigins("localhost", allowed, false)).toEqual([
			"https://localhost",
		]);
	});
});

describe("registration", () => {
	test("a round trip stores the passkey and audits it, with 2FA off", async () => {
		const t = setup();
		expect(t.totp.on).toBe(false);
		const { view, auth } = await t.register();
		expect(view).toMatchObject({
			name: "MacBook Touch ID",
			rpId: "example.test",
			works: true,
			deviceType: "singleDevice",
			backedUp: false,
			lastUsedAt: null,
			lastUsedNetwork: null,
			counterAlertAt: null,
		});
		const row = t.db.select().from(passkey).get();
		expect(row?.credentialId).toBe(auth.credentialId);
		expect(row?.counter).toBe(0);
		expect(row?.transports).toEqual(["internal"]);
		expect(row?.publicKey.length).toBeGreaterThan(30);
		expect(row?.createdAt).toBe(T0);
		const added = t.db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "passkey.added");
		expect(added?.target).toBe(row?.id);
		expect(added?.detail).toEqual({
			name: "MacBook Touch ID",
			rpId: "example.test",
			deviceType: "singleDevice",
			backedUp: false,
		});
		expect(JSON.stringify(t.db.select().from(audit).all())).not.toContain(
			"publicKey",
		);
	});

	test("offers ES256, EdDSA and RS256 only, whatever the Node runtime can do (no ML-DSA)", async () => {
		const t = setup();
		const options = await t.pk.registrationOptions(
			t.b({ purpose: "register", sessionId: "s1" }),
		);
		expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -8, -257]);
	});

	test("a synced credential is stored as multiDevice and backed up", async () => {
		const t = setup();
		const auth = createSoftAuthenticator();
		const bind = t.b({ purpose: "register", sessionId: "s1" });
		const options = await t.pk.registrationOptions(bind);
		const view = await t.pk.verifyRegistration(
			bind,
			options.challenge,
			"iPhone",
			auth.register(options, { origin: ORIGIN, backedUp: true }),
		);
		expect(view).toMatchObject({ deviceType: "multiDevice", backedUp: true });
	});

	test("the options ask for a resident key and user verification, one stable user id, and name the RP", async () => {
		const t = setup();
		const bind = t.b({ purpose: "register", sessionId: "s1" });
		const a = await t.pk.registrationOptions(bind);
		expect(a.rp).toEqual({ id: "example.test", name: "neod" });
		expect(a.user).toMatchObject({ name: "neod", displayName: "neod" });
		expect(a.authenticatorSelection).toMatchObject({
			residentKey: "required",
			userVerification: "required",
		});
		expect(a.attestation).toBe("none");
		expect(a.timeout).toBe(60_000);
		const b2 = await t.pk.registrationOptions(bind);
		expect(b2.user.id).toBe(a.user.id);
		expect(Buffer.from(a.user.id, "base64url")).toHaveLength(32);
		expect(
			t.db
				.select()
				.from(setting)
				.where(eq(setting.key, "passkey.user_id"))
				.get()?.value,
		).toBe(a.user.id);
	});

	test("user verification false is refused", async () => {
		const t = setup();
		const auth = createSoftAuthenticator();
		const bind = t.b({ purpose: "register", sessionId: "s1" });
		const options = await t.pk.registrationOptions(bind);
		await expect(
			t.pk.verifyRegistration(
				bind,
				options.challenge,
				"x",
				auth.register(options, { origin: ORIGIN, uv: false }),
			),
		).rejects.toThrow("That passkey did not work");
		expect(t.db.select().from(passkey).all()).toEqual([]);
	});

	test("excludeCredentials lists the existing passkeys of this RP ID", async () => {
		const t = setup();
		const { auth } = await t.register();
		addPasskeyRow(t.db, { rpId: "old.example", credentialId: "other-domain" });
		const options = await t.pk.registrationOptions(
			t.b({ purpose: "register", sessionId: "s1" }),
		);
		expect(options.excludeCredentials).toEqual([
			{ id: auth.credentialId, type: "public-key", transports: ["internal"] },
		]);
	});

	test("the same credential twice is PASSKEY_EXISTS", async () => {
		const t = setup();
		const auth = createSoftAuthenticator();
		await t.register(auth);
		await expect(t.register(auth, "again")).rejects.toThrow(
			"This passkey is added already.",
		);
		expect(t.db.select().from(passkey).all()).toHaveLength(1);
	});

	test("the 21st passkey is PASSKEY_LIMIT, at the options and again at the insert", async () => {
		const t = setup();
		for (let i = 0; i < 20; i++) addPasskeyRow(t.db, { rpId: "example.test" });
		await expect(
			t.pk.registrationOptions(t.b({ purpose: "register", sessionId: "s1" })),
		).rejects.toThrow("You have 20 passkeys. Remove one first.");
		// Options asked for at 19, the 20th added meanwhile: the insert checks again.
		const u = setup();
		for (let i = 0; i < 19; i++) addPasskeyRow(u.db, { rpId: "example.test" });
		const auth = createSoftAuthenticator();
		const bind = u.b({ purpose: "register", sessionId: "s1" });
		const options = await u.pk.registrationOptions(bind);
		addPasskeyRow(u.db, { rpId: "example.test" });
		await expect(
			u.pk.verifyRegistration(
				bind,
				options.challenge,
				"x",
				auth.register(options, { origin: ORIGIN }),
			),
		).rejects.toThrow("You have 20 passkeys");
	});

	test("without an RP: PASSKEYS_NEED_NAME", async () => {
		const t = setup({ names: null });
		await expect(
			t.pk.registrationOptions(t.b({ purpose: "register", sessionId: "s1" })),
		).rejects.toThrow("Passkeys work once the panel has its https name");
	});

	test("options from an origin outside the RP's origins: PASSKEY_WRONG_ADDRESS", async () => {
		const t = setup();
		for (const origin of [
			"https://neo.lab.other.test",
			"http://neo.lab.example.test",
			"http://127.0.0.1:8080",
			undefined,
		]) {
			await expect(
				t.pk.registrationOptions(
					t.b({
						purpose: "register",
						sessionId: "s1",
						origin,
						allowedOrigins: [...ALLOWED, "http://127.0.0.1:8080"],
					}),
				),
			).rejects.toThrow("Passkeys work only at the panel's https address.");
		}
		// An https origin under the base that is not on the allow-list is refused too.
		await expect(
			t.pk.registrationOptions(
				t.b({
					purpose: "register",
					sessionId: "s1",
					origin: "https://blog.example.test",
				}),
			),
		).rejects.toThrow("Passkeys work only at the panel's https address.");
	});

	test("a verify whose Origin differs from the options' fails", async () => {
		const t = setup();
		const auth = createSoftAuthenticator();
		const options = await t.pk.registrationOptions(
			t.b({ purpose: "register", sessionId: "s1" }),
		);
		await expect(
			t.pk.verifyRegistration(
				t.b({
					purpose: "register",
					sessionId: "s1",
					origin: "https://pub.example.test",
				}),
				options.challenge,
				"x",
				auth.register(options, { origin: ORIGIN }),
			),
		).rejects.toThrow("That passkey did not work");
	});

	test("a response signed for a sibling origin under the base fails", async () => {
		const t = setup();
		const auth = createSoftAuthenticator();
		const bind = t.b({ purpose: "register", sessionId: "s1" });
		const options = await t.pk.registrationOptions(bind);
		await expect(
			t.pk.verifyRegistration(
				bind,
				options.challenge,
				"x",
				auth.register(options, { origin: "https://blog.example.test" }),
			),
		).rejects.toThrow("That passkey did not work");
		expect(t.db.select().from(passkey).all()).toEqual([]);
	});

	test("a response made for another RP ID fails", async () => {
		const t = setup();
		const auth = createSoftAuthenticator();
		const bind = t.b({ purpose: "register", sessionId: "s1" });
		const options = await t.pk.registrationOptions(bind);
		await expect(
			t.pk.verifyRegistration(
				bind,
				options.challenge,
				"x",
				auth.register(options, { origin: ORIGIN, rpId: "other.test" }),
			),
		).rejects.toThrow("That passkey did not work");
	});

	test("a registration challenge of another session fails", async () => {
		const t = setup();
		const auth = createSoftAuthenticator();
		const options = await t.pk.registrationOptions(
			t.b({ purpose: "register", sessionId: "s1" }),
		);
		await expect(
			t.pk.verifyRegistration(
				t.b({ purpose: "register", sessionId: "s2" }),
				options.challenge,
				"x",
				auth.register(options, { origin: ORIGIN }),
			),
		).rejects.toThrow("That passkey did not work");
	});

	test("the name is trimmed and checked", async () => {
		const t = setup();
		const { view } = await t.register(undefined, "  iPhone  ");
		expect(view.name).toBe("iPhone");
		await expect(t.register(undefined, "")).rejects.toThrow();
		await expect(t.register(undefined, "a\nb")).rejects.toThrow();
		await expect(t.register(undefined, "x".repeat(61))).rejects.toThrow();
	});
});

describe("challenges", () => {
	const registered = async () => {
		const t = setup();
		const { auth } = await t.register();
		return { t, auth };
	};

	test("a challenge works once, also after a failed first try", async () => {
		const { t, auth } = await registered();
		const options = await t.pk.authenticationOptions(t.b());
		const ok = auth.assert(options, { origin: ORIGIN });
		expect(
			await t.pk.verifyAuthentication(t.b(), options.challenge, ok),
		).toMatchObject({ ok: true });
		expect(
			await t.pk.verifyAuthentication(t.b(), options.challenge, ok),
		).toEqual({
			ok: false,
			reason: "challenge",
		});
		// A failure spends it as well.
		const again = await t.pk.authenticationOptions(t.b());
		const bad = auth.assert(again, { origin: ORIGIN, badSignature: true });
		expect(
			await t.pk.verifyAuthentication(t.b(), again.challenge, bad),
		).toMatchObject({ ok: false, reason: "signature" });
		expect(
			await t.pk.verifyAuthentication(
				t.b(),
				again.challenge,
				auth.assert(again, { origin: ORIGIN }),
			),
		).toEqual({ ok: false, reason: "challenge" });
	});

	test("it lives 120 seconds", async () => {
		const { t, auth } = await registered();
		const options = await t.pk.authenticationOptions(t.b());
		t.clock.now += 120_001;
		expect(
			await t.pk.verifyAuthentication(
				t.b(),
				options.challenge,
				auth.assert(options, { origin: ORIGIN }),
			),
		).toEqual({ ok: false, reason: "challenge" });
		const fresh = await t.pk.authenticationOptions(t.b());
		t.clock.now += 119_000;
		expect(
			await t.pk.verifyAuthentication(
				t.b(),
				fresh.challenge,
				auth.assert(fresh, { origin: ORIGIN }),
			),
		).toMatchObject({ ok: true });
	});

	test.each([
		["another IP", { ip: "10.0.0.6" }],
		["another network", { network: "tailscale" as const }],
		["another purpose", { purpose: "confirm" as const }],
		["another origin", { origin: "https://pub.example.test" }],
		["another session", { sessionId: "s9" }],
	])("%s fails", async (_name, over) => {
		const { t, auth } = await registered();
		const options = await t.pk.authenticationOptions(t.b());
		expect(
			await t.pk.verifyAuthentication(
				t.b(over),
				options.challenge,
				auth.assert(options, { origin: ORIGIN }),
			),
		).toEqual({ ok: false, reason: "challenge" });
	});

	test("a confirm challenge is bound to its session", async () => {
		const { t, auth } = await registered();
		const bind = t.b({ purpose: "confirm", sessionId: "s1" });
		const options = await t.pk.authenticationOptions(bind);
		expect(
			await t.pk.verifyAuthentication(
				t.b({ purpose: "confirm", sessionId: "s2" }),
				options.challenge,
				auth.assert(options, { origin: ORIGIN }),
			),
		).toEqual({ ok: false, reason: "challenge" });
		const second = await t.pk.authenticationOptions(bind);
		expect(
			await t.pk.verifyAuthentication(
				bind,
				second.challenge,
				auth.assert(second, { origin: ORIGIN }),
			),
		).toMatchObject({ ok: true });
	});

	test("the RP ID changing between options and verify fails", async () => {
		const { t, auth } = await registered();
		const options = await t.pk.authenticationOptions(t.b());
		setGatewayNames(t.db, "other.test");
		expect(
			await t.pk.verifyAuthentication(
				t.b(),
				options.challenge,
				auth.assert(options, { origin: ORIGIN }),
			),
		).toEqual({ ok: false, reason: "challenge" });
	});

	test("the 6th options call of one IP drops that IP's oldest", async () => {
		const { t, auth } = await registered();
		const first = await t.pk.authenticationOptions(t.b());
		for (let i = 0; i < 5; i++) await t.pk.authenticationOptions(t.b());
		expect(
			await t.pk.verifyAuthentication(
				t.b(),
				first.challenge,
				auth.assert(first, { origin: ORIGIN }),
			),
		).toEqual({ ok: false, reason: "challenge" });
		// Another IP's challenge stays.
		const other = await t.pk.authenticationOptions(t.b({ ip: "10.0.0.9" }));
		for (let i = 0; i < 5; i++) await t.pk.authenticationOptions(t.b());
		expect(
			await t.pk.verifyAuthentication(
				t.b({ ip: "10.0.0.9" }),
				other.challenge,
				auth.assert(other, { origin: ORIGIN }),
			),
		).toMatchObject({ ok: true });
	});

	test("a flood from the Internet never evicts the LAN's challenge (each network has its own budget)", async () => {
		const { t, auth } = await registered();
		const lan = await t.pk.authenticationOptions(t.b({ ip: "10.9.0.1" }));
		for (let i = 0; i < 250; i++)
			await t.pk.authenticationOptions(
				t.b({ network: "internet", ip: `8.8.${i >> 8}.${i & 255}` }),
			);
		expect(
			await t.pk.verifyAuthentication(
				t.b({ ip: "10.9.0.1" }),
				lan.challenge,
				auth.assert(lan, { origin: ORIGIN }),
			),
		).toMatchObject({ ok: true });
	});

	/** Whether the options asked first from `over` still verify. */
	const stillOpen = async (
		setup: Awaited<ReturnType<typeof registered>>,
		options: Awaited<ReturnType<typeof setup.t.pk.authenticationOptions>>,
		over: Parameters<typeof setup.t.b>[0],
	) =>
		(
			await setup.t.pk.verifyAuthentication(
				setup.t.b(over),
				options.challenge,
				setup.auth.assert(options, { origin: ORIGIN }),
			)
		).ok;

	test("open requests of many other addresses leave one address's request open", async () => {
		const setup = await registered();
		const { pk, b } = setup.t;
		const mine = { ip: "10.1.0.0" };
		const first = await pk.authenticationOptions(b(mine));
		for (let i = 1; i < 700; i++)
			await pk.authenticationOptions(b({ ip: `10.1.${i >> 8}.${i & 255}` }));
		expect(await stillOpen(setup, first, mine)).toBe(true);
	});

	test("an approved browser's open requests are its own, apart from its address", async () => {
		const setup = await registered();
		const { pk, b } = setup.t;
		const mine = { deviceId: "d1" };
		const first = await pk.authenticationOptions(b(mine));
		for (let i = 0; i < 20; i++) await pk.authenticationOptions(b());
		expect(await stillOpen(setup, first, mine)).toBe(true);
	});

	test("from the Internet an IPv6 /64 is one sender", async () => {
		const setup = await registered();
		const { pk, b } = setup.t;
		const at = (i: number) => ({
			network: "internet" as const,
			ip: `2001:db8:1:2::${i.toString(16)}`,
		});
		const first = await pk.authenticationOptions(b(at(1)));
		for (let i = 2; i < 7; i++) await pk.authenticationOptions(b(at(i)));
		expect(await stillOpen(setup, first, at(1))).toBe(false);
	});

	test("a full network drops from the sender that holds the most, an approved browser's last", async () => {
		const setup = await registered();
		const { pk, b } = setup.t;
		const known = { ip: "10.3.0.1", deviceId: "d1" };
		const approved = await pk.authenticationOptions(b(known));
		const single = await pk.authenticationOptions(b({ ip: "10.3.0.2" }));
		const many = { ip: "10.3.0.3" };
		const oldestOfMany = await pk.authenticationOptions(b(many));
		await pk.authenticationOptions(b(many));
		// up to the ceiling of 5000, and one more
		for (let i = 0; i < 4997; i++)
			await pk.authenticationOptions(b({ ip: `10.4.${i >> 8}.${i & 255}` }));
		expect(await stillOpen(setup, oldestOfMany, many)).toBe(false);
		expect(await stillOpen(setup, single, { ip: "10.3.0.2" })).toBe(true);
		expect(await stillOpen(setup, approved, known)).toBe(true);
	}, 60_000);

	test("a full network of one request each keeps an approved browser's, though it is the oldest", async () => {
		const setup = await registered();
		const { pk, b } = setup.t;
		const known = { ip: "10.3.0.1", deviceId: "d1" };
		const approved = await pk.authenticationOptions(b(known));
		const next = { ip: "10.3.0.2" };
		const nextOldest = await pk.authenticationOptions(b(next));
		// up to the ceiling of 5000, and one more
		for (let i = 0; i < 4999; i++)
			await pk.authenticationOptions(b({ ip: `10.4.${i >> 8}.${i & 255}` }));
		expect(await stillOpen(setup, nextOldest, next)).toBe(false);
		expect(await stillOpen(setup, approved, known)).toBe(true);
	}, 60_000);

	test("expired challenges are swept when new options are issued", async () => {
		const { t, auth } = await registered();
		const old = await t.pk.authenticationOptions(t.b({ ip: "10.3.0.1" }));
		t.clock.now += 130_000;
		await t.pk.authenticationOptions(t.b({ ip: "10.3.0.2" }));
		// Not just refused for age: it is gone, so even a rewound clock finds nothing.
		t.clock.now -= 130_000;
		expect(
			await t.pk.verifyAuthentication(
				t.b({ ip: "10.3.0.1" }),
				old.challenge,
				auth.assert(old, { origin: ORIGIN }),
			),
		).toEqual({ ok: false, reason: "challenge" });
	});
});

describe("authentication", () => {
	test("login options: no allowCredentials, user verification required, the RP ID", async () => {
		const t = setup();
		await t.register();
		const options = await t.pk.authenticationOptions(t.b());
		expect(options.rpId).toBe("example.test");
		expect(options.allowCredentials ?? []).toEqual([]);
		expect(options.userVerification).toBe("required");
		expect(options.timeout).toBe(60_000);
	});

	test("confirm options list every working passkey, with transports", async () => {
		const t = setup();
		const { auth } = await t.register();
		addPasskeyRow(t.db, { rpId: "old.example" });
		const options = await t.pk.authenticationOptions(
			t.b({ purpose: "confirm", sessionId: "s1" }),
		);
		expect(options.allowCredentials).toEqual([
			{ id: auth.credentialId, type: "public-key", transports: ["internal"] },
		]);
	});

	test("options need a working passkey and an https address that belongs to the RP", async () => {
		const none = setup();
		await expect(none.pk.authenticationOptions(none.b())).rejects.toThrow(
			"No passkey works here.",
		);
		const noRp = setup({ names: null });
		addPasskeyRow(noRp.db, { rpId: "example.test" });
		await expect(noRp.pk.authenticationOptions(noRp.b())).rejects.toThrow(
			"No passkey works here.",
		);
		const wrong = setup();
		await wrong.register();
		await expect(
			wrong.pk.authenticationOptions(
				wrong.b({ origin: "http://neo.lab.example.test" }),
			),
		).rejects.toThrow("Passkeys work only at the panel's https address.");
		await expect(
			wrong.pk.authenticationOptions(wrong.b({ origin: undefined })),
		).rejects.toThrow("Passkeys work only at the panel's https address.");
	});

	test("an unknown credential, and a row of another RP ID, read as unknown", async () => {
		const t = setup();
		await t.register();
		const stranger = createSoftAuthenticator();
		expect(await t.login(stranger)).toEqual({ ok: false, reason: "unknown" });
		// Same credential id, but the row was made for another domain.
		const t2 = setup();
		const { auth } = await t2.register();
		t2.db.update(passkey).set({ rpId: "old.example" }).run();
		addPasskeyRow(t2.db, { rpId: "example.test" });
		expect(await t2.login(auth)).toEqual({ ok: false, reason: "unknown" });
	});

	test("a user handle that is not ours is refused, an absent one is fine", async () => {
		const t = setup();
		const { view, auth } = await t.register();
		expect(
			await t.login(auth, {
				origin: ORIGIN,
				userHandle: Buffer.from("someone else").toString("base64url"),
			}),
		).toEqual({ ok: false, reason: "user", passkeyId: view.id });
		expect(await t.login(auth, { origin: ORIGIN, userHandle: null })).toEqual({
			ok: true,
			passkeyId: view.id,
		});
	});

	test("a bad signature, a missing UV flag and another origin are refused", async () => {
		const t = setup();
		const { view, auth } = await t.register();
		expect(
			await t.login(auth, { origin: ORIGIN, badSignature: true }),
		).toMatchObject({ ok: false, reason: "signature", passkeyId: view.id });
		expect(await t.login(auth, { origin: ORIGIN, uv: false })).toMatchObject({
			ok: false,
			reason: "signature",
		});
		expect(
			await t.login(auth, { origin: "https://blog.example.test" }),
		).toMatchObject({ ok: false, reason: "signature" });
		expect(await t.login(auth, { origin: ORIGIN })).toMatchObject({ ok: true });
	});

	test("the counter: 0 to 0 and 5 to 6 are fine; 5 to 5 and 5 to 3 are refused with an alert", async () => {
		const t = setup();
		const { view, auth } = await t.register();
		expect(await t.login(auth, { origin: ORIGIN, counter: 0 })).toMatchObject({
			ok: true,
		});
		expect(await t.login(auth, { origin: ORIGIN, counter: 0 })).toMatchObject({
			ok: true,
		});
		expect(await t.login(auth, { origin: ORIGIN, counter: 5 })).toMatchObject({
			ok: true,
		});
		expect(t.db.select().from(passkey).get()?.counter).toBe(5);
		expect(await t.login(auth, { origin: ORIGIN, counter: 6 })).toMatchObject({
			ok: true,
		});
		for (const bad of [6, 3, 0]) {
			t.clock.now += 1000;
			expect(await t.login(auth, { origin: ORIGIN, counter: bad })).toEqual({
				ok: false,
				reason: "counter",
				passkeyId: view.id,
			});
		}
		const row = t.db.select().from(passkey).get();
		expect(row?.counter).toBe(6);
		expect(row?.counterAlertAt).toBe(T0 + 3000);
		const alert = t.db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "passkey.counter-regression");
		expect(alert?.target).toBe(view.id);
		expect(alert?.detail).toMatchObject({
			network: "lan",
			stored: 6,
			received: 6,
		});
		expect(t.pk.list()[0]?.counterAlertAt).toBe(T0 + 3000);
	});

	test("two assertions with the same next counter that arrive together: one passes, the other is a regression", async () => {
		const t = setup();
		const { view, auth } = await t.register();
		expect(await t.login(auth, { origin: ORIGIN, counter: 5 })).toMatchObject({
			ok: true,
		});
		// A cloned authenticator and the real one both answer with 6, on two live challenges, and both reach the server at once.
		const first = await t.pk.authenticationOptions(t.b());
		const second = await t.pk.authenticationOptions(t.b());
		const results = await Promise.all(
			[first, second].map((options) =>
				t.pk.verifyAuthentication(
					t.b(),
					options.challenge,
					auth.assert(options, { origin: ORIGIN, counter: 6 }),
				),
			),
		);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results.filter((r) => !r.ok)).toEqual([
			{ ok: false, reason: "counter", passkeyId: view.id },
		]);
		const row = t.db.select().from(passkey).get();
		expect(row?.counter).toBe(6);
		expect(row?.counterAlertAt).toBe(T0);
		const alerts = t.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "passkey.counter-regression");
		expect(alerts).toHaveLength(1);
		expect(alerts[0]?.detail).toMatchObject({ stored: 6, received: 6 });
	});

	test("a success writes the use, the network and the backup state", async () => {
		const t = setup();
		const { auth } = await t.register();
		t.clock.now += 5000;
		await t.login(
			auth,
			{ origin: ORIGIN, counter: 2, backedUp: true },
			{ network: "tailscale" },
		);
		const row = t.db.select().from(passkey).get();
		expect(row).toMatchObject({
			counter: 2,
			backedUp: true,
			lastUsedAt: T0 + 5000,
			lastUsedNetwork: "tailscale",
		});
		expect(t.pk.list()[0]).toMatchObject({
			lastUsedAt: T0 + 5000,
			lastUsedNetwork: "tailscale",
			backedUp: true,
		});
	});

	test("this module writes no login or confirm audit rows", async () => {
		const t = setup();
		const { auth } = await t.register();
		await t.login(auth);
		await t.login(auth, { origin: ORIGIN, badSignature: true });
		expect(t.actions().filter((a) => /^(login|confirm)\./.test(a))).toEqual([]);
	});
});

describe("the rules in force (spec 3.3)", () => {
	test("nothing is off with no passkey, whatever is stored", () => {
		const t = setup();
		t.setPolicy((p) => {
			p.signin.internet.passkeyOnly = true;
			p.signin.tailscale.passkeyOnly = true;
		});
		t.setOwner({ passwordless: true });
		for (const n of ["lan", "tailscale", "internet"] as const)
			expect(t.pk.passwordOffIn(n)).toBe(false);
		expect(t.pk.passwordlessInForce()).toBe(false);
		expect(t.pk.status("lan")).toEqual({
			rpId: "example.test",
			usable: false,
			passwordOff: false,
			passwordless: false,
			withCode: false,
		});
	});

	test("a per-network Passkey only is in force off the LAN; on the LAN a stored value does nothing", () => {
		const t = setup();
		addPasskeyRow(t.db, { rpId: "example.test" });
		t.setPolicy((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		expect(t.pk.passwordOffIn("internet")).toBe(true);
		expect(t.pk.passwordOffIn("tailscale")).toBe(false);
		expect(t.pk.passwordOffIn("lan")).toBe(false);
		expect(t.pk.passwordlessInForce()).toBe(false);
		// The LAN's flag written directly into the stored policy is never read as true.
		t.db
			.update(setting)
			.set({
				value: {
					...readPolicy(t.db),
					signin: {
						...readPolicy(t.db).signin,
						lan: { ...readPolicy(t.db).signin.lan, passkeyOnly: true },
					},
				},
			})
			.where(eq(setting.key, "access.policy"))
			.run();
		expect(t.pk.passwordOffIn("lan")).toBe(false);
	});

	test("passwordless turns password off on every network, the LAN included", () => {
		const t = setup();
		addPasskeyRow(t.db, { rpId: "example.test" });
		t.setOwner({ passwordless: true });
		for (const n of ["lan", "tailscale", "internet"] as const)
			expect(t.pk.passwordOffIn(n)).toBe(true);
		expect(t.pk.passwordlessInForce()).toBe(true);
		expect(t.pk.status("lan")).toMatchObject({
			usable: true,
			passwordOff: true,
			passwordless: true,
		});
	});

	test("passwordlessInForce tells the two reasons apart", () => {
		const t = setup();
		addPasskeyRow(t.db, { rpId: "example.test" });
		t.setPolicy((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		expect(t.pk.passwordOffIn("internet")).toBe(true);
		expect(t.pk.passwordlessInForce()).toBe(false);
		t.setOwner({ passwordless: true });
		expect(t.pk.passwordlessInForce()).toBe(true);
	});

	test("a base-domain change or no names makes both inert", () => {
		const t = setup();
		addPasskeyRow(t.db, { rpId: "example.test" });
		t.setPolicy((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		t.setOwner({ passwordless: true });
		expect(t.pk.passwordOffIn("lan")).toBe(true);
		setGatewayNames(t.db, "new.test");
		for (const n of ["lan", "tailscale", "internet"] as const)
			expect(t.pk.passwordOffIn(n)).toBe(false);
		expect(t.pk.status("lan").usable).toBe(false);
		setGatewayNames(t.db, null);
		expect(t.pk.passwordOffIn("lan")).toBe(false);
		expect(t.pk.status("lan").rpId).toBeNull();
		// A passkey for the new domain brings them back.
		setGatewayNames(t.db, "new.test");
		addPasskeyRow(t.db, { rpId: "new.test" });
		expect(t.pk.passwordOffIn("lan")).toBe(true);
	});

	test("codeWithPasskey needs the flag and 2FA", () => {
		const t = setup();
		t.setOwner({ codeWithPasskey: true });
		expect(t.pk.codeWithPasskey()).toBe(false);
		t.totp.on = true;
		expect(t.pk.codeWithPasskey()).toBe(true);
		expect(t.pk.status("lan").withCode).toBe(true);
		expect(t.pk.account()).toEqual({
			passwordless: false,
			codeWithPasskey: true,
		});
	});
});

describe("account settings", () => {
	test("passwordless needs a working passkey", () => {
		const t = setup();
		const next = { passwordless: true, codeWithPasskey: false };
		expect(() => t.pk.checkAccount(next)).toThrow(
			"Add a passkey that works here first.",
		);
		expect(() => t.pk.setAccount(next)).toThrow("Add a passkey that works");
		// A passkey of another domain does not count.
		addPasskeyRow(t.db, { rpId: "old.example" });
		expect(() => t.pk.checkAccount(next)).toThrow("Add a passkey that works");
		addPasskeyRow(t.db, { rpId: "example.test" });
		expect(() => t.pk.checkAccount(next)).not.toThrow();
	});

	test("code with a passkey needs 2FA", () => {
		const t = setup();
		const next = { passwordless: false, codeWithPasskey: true };
		expect(() => t.pk.checkAccount(next)).toThrow(
			"Set up two-factor authentication first.",
		);
		t.totp.on = true;
		expect(() => t.pk.checkAccount(next)).not.toThrow();
	});

	test("setAccount writes the flags and audits only what changed", () => {
		const t = setup();
		addPasskeyRow(t.db, { rpId: "example.test" });
		t.totp.on = true;
		t.pk.setAccount({ passwordless: true, codeWithPasskey: false });
		expect(t.pk.account()).toEqual({
			passwordless: true,
			codeWithPasskey: false,
		});
		t.pk.setAccount({ passwordless: true, codeWithPasskey: true });
		// Nothing changed: no row.
		t.pk.setAccount({ passwordless: true, codeWithPasskey: true });
		t.pk.setAccount({ passwordless: false, codeWithPasskey: true });
		const rows = t.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "passkey.account");
		expect(rows.map((r) => r.detail)).toEqual([
			{ changes: ["passwordless: false -> true"] },
			{ changes: ["codeWithPasskey: false -> true"] },
			{ changes: ["passwordless: true -> false"] },
		]);
	});

	test("an unchanged flag that is not in force does not block turning off the other", () => {
		const t = setup();
		t.setOwner({ passwordless: true });
		// No working passkey: passwordless is stored but inert. Turning it off is always fine.
		expect(() =>
			t.pk.setAccount({ passwordless: false, codeWithPasskey: false }),
		).not.toThrow();
		expect(t.pk.account().passwordless).toBe(false);
	});

	test("clearCodeWithPasskey and clearPasswordless return whether the flag was on, and audit only then", () => {
		const t = setup();
		expect(t.pk.clearCodeWithPasskey("panel")).toBe(false);
		expect(t.pk.clearPasswordless()).toBe(false);
		expect(t.actions()).toEqual([]);
		t.setOwner({ codeWithPasskey: true, passwordless: true });
		expect(t.pk.clearCodeWithPasskey("cli")).toBe(true);
		expect(t.pk.clearPasswordless()).toBe(true);
		expect(t.pk.account()).toEqual({
			passwordless: false,
			codeWithPasskey: false,
		});
		const rows = t.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toEqual([
			"passkey.code-off",
			"passkey.passwordless-off",
		]);
		expect(rows[0]?.detail).toEqual({ by: "cli" });
	});
});

describe("list, rename, remove", () => {
	test("list is newest first and marks the passkeys of another RP ID", () => {
		const t = setup();
		addPasskeyRow(t.db, { id: "a", createdAt: 10, name: "old" });
		addPasskeyRow(t.db, { id: "b", createdAt: 30, name: "new" });
		addPasskeyRow(t.db, {
			id: "c",
			createdAt: 20,
			name: "elsewhere",
			rpId: "old.example",
		});
		expect(t.pk.list().map((p) => [p.id, p.works])).toEqual([
			["b", true],
			["c", false],
			["a", true],
		]);
		expect(t.pk.countWorking()).toBe(2);
		expect(countWorkingPasskeys(t.db, "example.test")).toBe(2);
		expect(countWorkingPasskeys(t.db, null)).toBe(0);
	});

	test("rename checks the name, audits and answers NOT_FOUND for an unknown id", () => {
		const t = setup();
		addPasskeyRow(t.db, { id: "a", name: "old" });
		expect(t.pk.rename("a", "  iPhone ").name).toBe("iPhone");
		expect(() => t.pk.rename("a", "")).toThrow();
		expect(() => t.pk.rename("zz", "x")).toThrow(/no such passkey/i);
		const row = t.db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "passkey.renamed");
		expect(row?.detail).toEqual({ from: "old", to: "iPhone" });
	});

	test("remove: passwordBack is all for the last working passkey with passwordless on", () => {
		const t = setup();
		addPasskeyRow(t.db, { id: "a" });
		t.setOwner({ passwordless: true });
		t.setPolicy((p) => {
			p.signin.internet.passkeyOnly = true;
		});
		expect(t.pk.remove("a", "panel")).toEqual({
			name: "Test passkey",
			passwordBack: "all",
		});
		expect(t.db.select().from(passkey).all()).toEqual([]);
		const row = t.db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "passkey.removed");
		expect(row?.target).toBe("a");
		expect(row?.detail).toEqual({
			name: "Test passkey",
			by: "panel",
			passwordBack: "all",
		});
	});

	test("remove: passwordBack lists the networks whose own Passkey only stops", () => {
		const t = setup();
		addPasskeyRow(t.db, { id: "a" });
		t.setPolicy((p) => {
			p.signin.tailscale.passkeyOnly = true;
			p.signin.internet.passkeyOnly = true;
		});
		expect(t.pk.remove("a", "cli").passwordBack).toEqual([
			"tailscale",
			"internet",
		]);
	});

	test("remove: null when nothing changes", () => {
		const t = setup();
		addPasskeyRow(t.db, { id: "a" });
		addPasskeyRow(t.db, { id: "b" });
		t.setOwner({ passwordless: true });
		// Another working passkey is left: still in force.
		expect(t.pk.remove("a", "panel").passwordBack).toBeNull();
		// A passkey of another domain never mattered.
		addPasskeyRow(t.db, { id: "c", rpId: "old.example" });
		expect(t.pk.remove("c", "panel").passwordBack).toBeNull();
		// Nothing was on.
		const u = setup();
		addPasskeyRow(u.db, { id: "a" });
		expect(u.pk.remove("a", "panel").passwordBack).toBeNull();
		expect(() => u.pk.remove("a", "panel")).toThrow(/no such passkey/i);
	});
});

describe("onlyOff", () => {
	test("turns Passkey only off everywhere and passwordless off, with one audit row", () => {
		const t = setup();
		addPasskeyRow(t.db);
		t.setOwner({ passwordless: true });
		t.setPolicy((p) => {
			p.signin.tailscale.passkeyOnly = true;
			p.signin.internet.passkeyOnly = true;
		});
		const before = t.db.select().from(audit).all().length;
		expect(t.pk.onlyOff()).toEqual({
			networks: ["tailscale", "internet"],
			passwordless: true,
		});
		const p = readPolicy(t.db);
		expect(p.signin.tailscale.passkeyOnly).toBe(false);
		expect(p.signin.internet.passkeyOnly).toBe(false);
		expect(t.pk.account().passwordless).toBe(false);
		const rows = t.db.select().from(audit).all().slice(before);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.action).toBe("passkey.only-off");
		expect(rows[0]?.detail).toMatchObject({
			networks: ["tailscale", "internet"],
			passwordless: true,
		});
		// The rest of the policy stays.
		expect(p.levels).toEqual(PRESET.levels);
	});

	test("with nothing on it says so", () => {
		const t = setup();
		expect(t.pk.onlyOff()).toEqual({ networks: [], passwordless: false });
	});
});
