import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { decodeProtectedHeader } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import { createGuestPasskeys } from "../app-login/guest-passkeys.js";
import { createGuests } from "../app-login/guests.js";
import { createOidcClients } from "../app-login/public/clients.js";
import { createSignInDoor } from "../app-login/public/internal-api.js";
import { createProviderKeys } from "../app-login/public/keys.js";
import { createPublicPasskeys } from "../app-login/public/passkeys.js";
import { createRecords } from "../app-login/public/records.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { SocketSignInApi } from "./api-client.js";
import { createSignInServer } from "./server.js";
import {
	authorizeUrl,
	type Browser,
	basic,
	createBrowser,
	HOST,
	ISSUER,
	pkce,
	type TestClient,
} from "./test-support.js";

// The attacks tried on the library before it was chosen, run against what ships: neod's door on its socket, the public
// server on loopback, and a software authenticator in the place of the browser's passkeys.

const RP = "example.com";
const HOME = "https://login.lab.example.com";
const PANEL = "https://neo.lab.example.com";
const by = { actor: "owner" };

type Device = ReturnType<typeof createSoftAuthenticator>;
type Assertion = Partial<Parameters<Device["assert"]>[1]>;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function world(options: { requirePkce?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "neo-attacks-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.update(appPerson)
		.set({ email: "sam@example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const sam = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get()?.id as string;
	const clock = () => Date.now();
	const secrets = new SecretStore(db, randomBytes(32), clock);
	const records = createRecords(db, clock);
	const clients = createOidcClients(db, secrets, clock, records);
	const guests = createGuests(db, clock);
	const door = createSignInDoor({
		db,
		clock,
		hostname: () => HOST,
		rpId: () => RP,
		keys: createProviderKeys(db, secrets, clock),
		clients,
		records,
		passkeys: createPublicPasskeys(db, {
			now: clock,
			rpId: () => RP,
			origin: () => ISSUER,
			clients,
		}),
	});
	const socket = join(dir, "api.sock");
	await door.listen({ path: socket });
	cleanup.push(() => door.close());
	const api = new SocketSignInApi(socket);
	const server = await createSignInServer({
		api,
		trustForwardedFrom: "loopback",
		...options,
	});
	cleanup.push(async () => {
		await server.close();
		api.close();
	});
	await server.listen({ port: 0, host: "127.0.0.1" });
	const { port } = server.server.address() as AddressInfo;

	/** A browser at a sender's address of its own, so that no limit per sender decides a case. */
	let senders = 0;
	const browser = () =>
		createBrowser(port, { "x-forwarded-for": `203.0.113.${++senders % 250}` });

	const register = (name: string): TestClient => {
		const redirect = `https://${name}.example.com/callback`;
		const made = clients.add({ name, redirectUris: [redirect] }, by);
		return {
			client_id: made.id,
			client_secret: made.secret,
			redirect_uris: [redirect],
		};
	};
	const one = register("app");
	const two = register("other");

	/** A guest with a passkey made at home, given the apps named. */
	const guest = async (shortName: string, apps: TestClient[]) => {
		const made = guests.add(
			{ name: shortName, email: `${shortName}@example.com`, shortName },
			by,
		);
		const open = guests.invitation(made.secret);
		if (!open || "closed" in open) throw new Error("no invitation");
		const home = createGuestPasskeys(db, {
			now: clock,
			rpId: () => RP,
			origin: () => HOME,
		});
		const device = createSoftAuthenticator();
		const registration = await home.registrationOptions(made.id);
		await home.register(
			open.inviteId,
			"Phone",
			registration.challenge,
			device.register(registration, { origin: HOME }),
		);
		for (const app of apps) clients.give(app.client_id, made.id, by);
		return { id: made.id, device };
	};
	const panel = createGuestPasskeys(db, {
		now: clock,
		rpId: () => RP,
		origin: () => PANEL,
		kinds: ["owner"],
	});
	const owners = createSoftAuthenticator();
	const registration = await panel.registrationOptions(sam);
	await panel.registerOwner(
		"Laptop",
		registration.challenge,
		owners.register(registration, { origin: PANEL }),
	);

	return {
		db,
		door,
		clients,
		records,
		guests,
		port,
		browser,
		one,
		two,
		sam: { id: sam, device: owners },
		robin: await guest("robin", [one, two]),
		kim: await guest("kim", [two]),
	};
}
type World = Awaited<ReturnType<typeof world>>;
type Person = World["sam"];

const post = (
	browser: Browser,
	path: string,
	value: unknown,
	headers: Record<string, string> = {},
) =>
	browser.send(
		"POST",
		path,
		{ "content-type": "application/json", origin: ISSUER, ...headers },
		JSON.stringify(value),
	);

/** An app sends the browser here. */
async function authorize(
	browser: Browser,
	app: TestClient,
	over: Record<string, string | undefined> = {},
) {
	const { verifier, challenge } = pkce();
	const answer = await browser.get(authorizeUrl(app, challenge, over));
	const to = answer.location ? new URL(answer.location, ISSUER) : null;
	return {
		verifier,
		answer,
		/** Set when the sign-in page is shown. */
		page: to?.pathname.startsWith("/interaction/") ? to.pathname : "",
		/** Set when the browser is sent to an app. */
		back: to && to.origin !== ISSUER ? to : null,
	};
}

/** The passkey of `device` on the sign-in page at `page`, and on to where that leads. */
async function passkey(
	browser: Browser,
	page: string,
	device: Device,
	answer: Assertion = {},
) {
	const asked = await post(browser, `${page}/options`, {});
	const options = JSON.parse(asked.body);
	const response = device.assert(options, { origin: ISSUER, ...answer });
	const done = await post(browser, `${page}/verify`, { response });
	if (done.status !== 200) return { done, response, back: null };
	const { redirectTo } = JSON.parse(done.body) as { redirectTo: string };
	const resumed = await browser.get(redirectTo);
	return {
		done,
		response,
		back: resumed.location ? new URL(resumed.location, ISSUER) : null,
	};
}

/** `who` signs in at `app` in `browser`; the code and what goes with it, `code` null when there is none. */
async function signIn(
	browser: Browser,
	who: Person,
	app: TestClient,
	over: Record<string, string | undefined> = {},
) {
	const start = await authorize(browser, app, over);
	const back = start.page
		? (await passkey(browser, start.page, who.device)).back
		: start.back;
	return {
		app,
		verifier: start.verifier,
		code: back?.searchParams.get("code") ?? null,
		asked: start.page !== "",
		back,
	};
}

interface Redeem {
	code: string | null;
	verifier?: string;
	app: TestClient;
}

const redeem = (
	browser: Browser,
	{ code, verifier, app }: Redeem,
	over: {
		headers?: Record<string, string>;
		fields?: Record<string, string>;
	} = {},
) =>
	browser.form(
		"/token",
		{
			grant_type: "authorization_code",
			code: code ?? "",
			redirect_uri: app.redirect_uris[0] as string,
			...(verifier === undefined ? {} : { code_verifier: verifier }),
			...over.fields,
		},
		over.headers ?? basic(app),
	);

/** Refused, and with no token. */
function expectRefused(answer: { status: number; body: string }) {
	expect(answer.status).toBeGreaterThanOrEqual(400);
	expect(answer.status).toBeLessThan(500);
	expect(answer.body).not.toContain("access_token");
}

const userinfo = (browser: Browser, token: string) =>
	browser.get("/userinfo", { authorization: `Bearer ${token}` });

/** A fresh code of the owner at the first app. */
async function newCode(w: World, app = w.one) {
	const browser = w.browser();
	const signed = await signIn(browser, w.sam, app);
	expect(signed.code).toEqual(expect.any(String));
	return { browser, ...signed };
}

const enc = (value: object) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
const unsigned = (claims: object) => `${enc({ alg: "none" })}.${enc(claims)}.`;
const macSigned = (claims: object, secret: string) => {
	const body = `${enc({ alg: "HS256", typ: "JWT" })}.${enc(claims)}`;
	return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
};
const claimsFor = (w: World) => ({
	iss: ISSUER,
	aud: w.one.client_id,
	sub: w.sam.id,
	iat: Math.floor(Date.now() / 1000),
	exp: Math.floor(Date.now() / 1000) + 300,
});

describe("code", () => {
	test("a whole sign-in works, so that the refusals below mean something", async () => {
		const w = await world();
		const c = await newCode(w);
		const answer = await redeem(c.browser, c);
		expect(answer.status).toBe(200);
		const tokens = JSON.parse(answer.body);
		expect(decodeProtectedHeader(tokens.id_token).alg).toBe("RS256");
		expect((await userinfo(c.browser, tokens.access_token)).status).toBe(200);
	});

	test("used twice: the second is refused and the whole grant is revoked", async () => {
		const w = await world();
		const c = await newCode(w);
		const tokens = JSON.parse((await redeem(c.browser, c)).body);
		expectRefused(await redeem(c.browser, c));
		expect((await userinfo(c.browser, tokens.access_token)).status).toBe(401);
	});

	test("ten redemptions at once: at most one token", async () => {
		const w = await world();
		const c = await newCode(w);
		const answers = await Promise.all(
			Array.from({ length: 10 }, () => redeem(c.browser, c)),
		);
		expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
		for (const answer of answers.filter((a) => a.status !== 200))
			expectRefused(answer);
	});

	test("expired", async () => {
		const w = await world();
		vi.useFakeTimers({ toFake: ["Date"] });
		const c = await newCode(w);
		vi.setSystemTime(Date.now() + 61_000);
		expectRefused(await redeem(c.browser, c));
	});

	test("redeemed by another client with its own secret, with the first one's redirect and with its own", async () => {
		const w = await world();
		const first = await newCode(w);
		expectRefused(
			await redeem(first.browser, first, { headers: basic(w.two) }),
		);
		const second = await newCode(w);
		expectRefused(await redeem(second.browser, { ...second, app: w.two }));
	});

	test("wrong client secret, and no client authentication", async () => {
		const w = await world();
		const c = await newCode(w);
		expectRefused(
			await redeem(c.browser, c, {
				headers: basic({ ...w.one, client_secret: "wrong" }),
			}),
		);
		expectRefused(
			await redeem(c.browser, c, {
				headers: {},
				fields: { client_id: w.one.client_id },
			}),
		);
		expectRefused(await redeem(c.browser, c, { headers: {} }));
	});

	test("redirect_uri at the token endpoint differs", async () => {
		const w = await world();
		const c = await newCode(w);
		expectRefused(
			await redeem(c.browser, c, {
				fields: { redirect_uri: "https://app.example.com/other" },
			}),
		);
	});
});

describe("pkce", () => {
	test("verifier missing, and verifier wrong", async () => {
		const w = await world();
		const c = await newCode(w);
		expectRefused(await redeem(c.browser, { ...c, verifier: undefined }));
		const d = await newCode(w);
		expectRefused(await redeem(d.browser, { ...d, verifier: pkce().verifier }));
	});

	test("authorize without a challenge, and with the method plain", async () => {
		const w = await world();
		for (const over of [
			{ code_challenge: undefined, code_challenge_method: undefined },
			{ code_challenge: "a".repeat(43), code_challenge_method: "plain" },
		] as Record<string, string | undefined>[]) {
			const browser = w.browser();
			const out = await authorize(browser, w.one, over);
			expect(out.page).toBe("");
			expect(out.back?.searchParams.get("code") ?? null).toBeNull();
			expect(out.back?.searchParams.get("error")).toBe("invalid_request");
		}
	});

	// only a test harness can leave PKCE out; a downgrade is refused there too
	test("where no challenge is asked for: a challenge sent and the verifier left out, and the other way round", async () => {
		const w = await world({ requirePkce: false });
		const c = await newCode(w);
		expectRefused(await redeem(c.browser, { ...c, verifier: undefined }));
		const browser = w.browser();
		const bare = await signIn(browser, w.sam, w.one, {
			code_challenge: undefined,
			code_challenge_method: undefined,
		});
		expect(bare.code).toEqual(expect.any(String));
		expectRefused(
			await redeem(browser, { ...bare, verifier: pkce().verifier }),
		);
	});
});

describe("redirect", () => {
	const good = "https://app.example.com/callback";
	const variants = {
		"user info": good.replace("https://", "https://evil.example@"),
		"user info before host": "https://app.example.com@evil.example/callback",
		"other port": good.replace(".com/", ".com:444/"),
		"default port spelled out": good.replace(".com/", ".com:443/"),
		"upper case host": good.replace("app.", "APP."),
		"upper case scheme": good.replace("https", "HTTPS"),
		"trailing dot": good.replace(".com/", ".com./"),
		"extra path": `${good}/x`,
		"trailing slash": `${good}/`,
		"encoded slash": good.replace("/callback", "%2Fcallback"),
		"dot segments": good.replace("/callback", "/x/../callback"),
		"query added": `${good}?x=1`,
		fragment: `${good}#x`,
		"http scheme": good.replace("https", "http"),
		"other host": "https://evil.example/callback",
	};

	/** Nothing is sent anywhere: the browser stays here with a refusal. */
	const stays = (out: Awaited<ReturnType<typeof authorize>>) => {
		expect(out.back).toBeNull();
		expect(out.page).toBe("");
		expect(out.answer.status).toBeGreaterThanOrEqual(400);
		expect(out.answer.status).toBeLessThan(500);
	};

	test("only the address as registered, to the letter", async () => {
		const w = await world();
		for (const [name, redirect_uri] of Object.entries(variants)) {
			const out = await authorize(w.browser(), w.one, { redirect_uri });
			expect(out.back?.href, name).toBeUndefined();
			stays(out);
		}
	});

	test("left out, or given twice in either order", async () => {
		const w = await world();
		stays(await authorize(w.browser(), w.one, { redirect_uri: undefined }));
		const evil = "https://evil.example/callback";
		for (const [first, second] of [
			[good, evil],
			[evil, good],
		] as const) {
			const url = `${authorizeUrl(w.one, pkce().challenge, { redirect_uri: first })}&redirect_uri=${encodeURIComponent(second)}`;
			const browser = w.browser();
			const answer = await browser.get(url);
			expect(answer.location ?? "").not.toContain("evil.example");
			expect(answer.location ?? "").not.toContain("/interaction/");
		}
	});

	test("the sign-in page's address tampered with does not move where the code goes", async () => {
		const w = await world();
		const browser = w.browser();
		const start = await authorize(browser, w.one);
		const tail = "?redirect_uri=https%3A%2F%2Fevil.example%2Fcb";
		const options = JSON.parse(
			(await post(browser, `${start.page}/options${tail}`, {})).body,
		);
		const done = await post(browser, `${start.page}/verify${tail}`, {
			response: w.sam.device.assert(options, { origin: ISSUER }),
		});
		const { redirectTo } = JSON.parse(done.body);
		const resumed = await browser.get(redirectTo);
		expect(new URL(resumed.location as string).origin).toBe(
			"https://app.example.com",
		);
	});
});

describe("forged", () => {
	const forged = {
		"x-forwarded-host": "evil.example",
		"x-forwarded-proto": "http",
		"x-forwarded-for": "203.0.113.9",
		forwarded: "host=evil.example",
	};

	test("a foreign Host never reaches the provider or neod", async () => {
		const w = await world();
		const asked = vi.fn();
		w.door.server.on("request", asked);
		const browser = w.browser();
		for (const headers of [
			{ host: "evil.example" },
			{ host: "evil.example", ...forged },
			{ "x-forwarded-host": "evil.example" },
		] as Record<string, string>[]) {
			for (const path of [
				"/.well-known/openid-configuration",
				authorizeUrl(w.one, pkce().challenge),
			]) {
				const answer = await browser.get(path, headers);
				expect(answer.status).toBe(421);
				expect(answer.location).toBeNull();
				expect(answer.body).not.toContain("evil.example");
			}
		}
		expect(asked).not.toHaveBeenCalled();
	});

	test("forged X-Forwarded headers change nothing of what discovery says", async () => {
		const w = await world();
		const browser = w.browser();
		const answer = await browser.get("/.well-known/openid-configuration", {
			"x-forwarded-proto": "http",
			"x-forwarded-port": "8080",
			"x-forwarded-prefix": "/evil",
			forwarded: "host=evil.example;proto=http",
		});
		expect(answer.status).toBe(200);
		expect(answer.body).not.toContain("evil");
		expect(answer.body).not.toContain("http://");
		expect(JSON.parse(answer.body).issuer).toBe(ISSUER);
	});

	test("cookies of the sign-in are Secure, HttpOnly and of this host only", async () => {
		const w = await world();
		const browser = w.browser();
		const lines: string[] = [];
		const start = await authorize(browser, w.one);
		lines.push(...(start.answer.headers["set-cookie"] ?? []));
		const options = JSON.parse(
			(await post(browser, `${start.page}/options`, {})).body,
		);
		const done = await post(browser, `${start.page}/verify`, {
			response: w.sam.device.assert(options, { origin: ISSUER }),
		});
		const resumed = await browser.get(JSON.parse(done.body).redirectTo);
		lines.push(...(resumed.headers["set-cookie"] ?? []));
		expect(lines.length).toBeGreaterThan(2);
		for (const line of lines) {
			expect(line.toLowerCase()).toContain("secure");
			expect(line.toLowerCase()).toContain("httponly");
			expect(line.toLowerCase()).not.toContain("domain=");
		}
		expect(lines.some((l) => l.startsWith("__Host-neo_signin="))).toBe(true);
	});
});

describe("alg", () => {
	test("an id_token_hint that is unsigned, or keyed with the public key, stands for nobody", async () => {
		const w = await world();
		const jwks = JSON.parse((await w.browser().get("/jwks")).body);
		for (const id_token_hint of [
			unsigned(claimsFor(w)),
			macSigned(claimsFor(w), JSON.stringify(jwks.keys[0])),
		]) {
			const out = await authorize(w.browser(), w.one, {
				prompt: "none",
				id_token_hint,
			});
			expect(out.back?.searchParams.get("code") ?? null).toBeNull();
		}
	});

	test("an unsigned request object that names another redirect", async () => {
		const w = await world();
		const request = unsigned({
			response_type: "code",
			client_id: w.one.client_id,
			redirect_uri: "https://evil.example/cb",
			scope: "openid",
		});
		const out = await authorize(w.browser(), w.one, { request });
		expect(out.back?.hostname).not.toBe("evil.example");
		expect(out.back?.searchParams.get("code") ?? null).toBeNull();
	});

	test("an unsigned client assertion in the place of the secret", async () => {
		const w = await world();
		const c = await newCode(w);
		expectRefused(
			await redeem(c.browser, c, {
				headers: {},
				fields: {
					client_id: w.one.client_id,
					client_assertion_type:
						"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
					client_assertion: unsigned({
						iss: w.one.client_id,
						sub: w.one.client_id,
						aud: ISSUER,
						jti: "1",
						exp: Math.floor(Date.now() / 1000) + 60,
					}),
				},
			}),
		);
	});
});

describe("fixation", () => {
	const SESSION = "__Host-neo_signin";
	const sessionOf = (browser: Browser) =>
		[...browser.jar.values()].find((c) => c.name === SESSION)?.value;

	test("another's session planted before signing in: the victim is asked and is themselves", async () => {
		const w = await world();
		const attacker = w.browser();
		await signIn(attacker, w.kim, w.two);
		const victim = w.browser();
		for (const [key, cookie] of attacker.jar) victim.jar.set(key, cookie);
		// kim may not use the first app: that the session is kim's opens nothing there
		const signed = await signIn(victim, w.sam, w.one);
		expect(signed.asked).toBe(true);
		const tokens = JSON.parse((await redeem(victim, signed)).body);
		expect(
			JSON.parse((await userinfo(victim, tokens.access_token)).body).sub,
		).toBe(w.sam.id);
		expect(sessionOf(victim)).not.toBe(sessionOf(attacker));
	});

	test("a made-up session cookie is not taken over", async () => {
		const w = await world();
		const victim = w.browser();
		victim.jar.set(`${SESSION} /`, {
			name: SESSION,
			path: "/",
			value: "attacker-chosen",
		});
		const signed = await signIn(victim, w.sam, w.one);
		expect(signed.asked).toBe(true);
		expect(signed.code).toEqual(expect.any(String));
		expect(sessionOf(victim)).not.toBe("attacker-chosen");
	});

	test("the library's cookies of another's sign-in, planted with its address, open nothing", async () => {
		const w = await world();
		const attacker = w.browser();
		const theirs = await authorize(attacker, w.one);
		const victim = w.browser();
		for (const [key, cookie] of attacker.jar)
			if (!cookie.name.startsWith("__Host-")) victim.jar.set(key, cookie);
		expect((await victim.get(theirs.page)).status).toBe(403);
		expect((await post(victim, `${theirs.page}/options`, {})).status).toBe(403);
	});
});

describe("passkey", () => {
	async function attempt(
		w: World,
		device: Device,
		answer: Assertion,
		app = w.two,
	) {
		const browser = w.browser();
		const start = await authorize(browser, app);
		return passkey(browser, start.page, device, answer);
	}

	test("one person's key answering with another's credential id, or with their user handle", async () => {
		const w = await world();
		for (const answer of [
			{ credentialId: w.sam.device.credentialId },
			{ userHandle: "c29tZWJvZHktZWxzZQ" },
		]) {
			const out = await attempt(w, w.kim.device, answer);
			expect(out.done.status).toBe(403);
			expect(out.back).toBeNull();
		}
	});

	test("another origin, and no user verification", async () => {
		const w = await world();
		for (const answer of [
			{ origin: "https://evil.example.com" },
			{ origin: HOME },
			{ uv: false },
		]) {
			const out = await attempt(w, w.kim.device, answer);
			expect(out.done.status).toBe(403);
		}
	});

	test("an assertion replayed into a new sign-in", async () => {
		const w = await world();
		const first = await attempt(w, w.kim.device, {});
		expect(first.done.status).toBe(200);
		const browser = w.browser();
		const start = await authorize(browser, w.two);
		await post(browser, `${start.page}/options`, {});
		const again = await post(browser, `${start.page}/verify`, {
			response: first.response,
		});
		expect(again.status).toBe(403);
	});
});

describe("access and switch-off", () => {
	test("a guest without the app, on that app's sign-in page: still no code", async () => {
		const w = await world();
		const browser = w.browser();
		const start = await authorize(browser, w.one);
		const out = await passkey(browser, start.page, w.kim.device);
		expect(out.done.status).toBe(403);
		expect(JSON.parse(out.done.body)).toEqual({ reason: "no-access" });
	});

	/** robin signed in, a code not yet redeemed, and an access token. */
	async function prepare(w: World) {
		const browser = w.browser();
		const first = await signIn(browser, w.robin, w.one);
		const tokens = JSON.parse((await redeem(browser, first)).body);
		const held = await signIn(browser, w.robin, w.two);
		expect(held.code).toEqual(expect.any(String));
		expect(held.asked).toBe(false);
		expect((await userinfo(browser, tokens.access_token)).status).toBe(200);
		return { browser, held, token: tokens.access_token as string };
	}

	async function expectEverythingDead(
		w: World,
		was: Awaited<ReturnType<typeof prepare>>,
	) {
		const again = await authorize(was.browser, w.one);
		expect(again.back?.searchParams.get("code") ?? null).toBeNull();
		expect(again.page).not.toBe("");
		expectRefused(await redeem(was.browser, was.held));
		expect((await userinfo(was.browser, was.token)).status).toBe(401);
	}

	test("switched off: everything is refused at the very next request", async () => {
		const w = await world();
		const was = await prepare(w);
		w.guests.switchOff(w.robin.id, by);
		await expectEverythingDead(w, was);
		const fresh = await signIn(w.browser(), w.robin, w.one);
		expect(fresh.code).toBeNull();
	});

	test("switched on again: old cookies, codes and tokens stay dead, a new passkey sign-in works", async () => {
		const w = await world();
		const was = await prepare(w);
		w.guests.switchOff(w.robin.id, by);
		w.guests.switchOn(w.robin.id, by);
		await expectEverythingDead(w, was);
		// a passkey used within the second of the switching off counts as used before it
		await new Promise((done) => setTimeout(done, 1_100));
		expect((await signIn(w.browser(), w.robin, w.one)).code).toEqual(
			expect.any(String),
		);
	});

	test("only the state changed, nothing deleted: still refused", async () => {
		const w = await world();
		const was = await prepare(w);
		w.db
			.update(appPerson)
			.set({ state: "off" })
			.where(eq(appPerson.id, w.robin.id))
			.run();
		await expectEverythingDead(w, was);
	});

	test("an app taken from them: what they held is gone", async () => {
		const w = await world();
		const was = await prepare(w);
		w.clients.take(w.two.client_id, w.robin.id, by);
		expectRefused(await redeem(was.browser, was.held));
	});
});

describe("strange, surface and server", () => {
	const good = "https://app.example.com/callback";
	const strange: Record<string, Record<string, string>> = {
		"state of 8 kB": { state: "s".repeat(8000) },
		"state of 100 kB": { state: "s".repeat(100_000) },
		"redirect_uri of 100 kB": {
			redirect_uri: `${good}${"x".repeat(100_000)}`,
		},
		"client_id of 10 kB": { client_id: "c".repeat(10_000) },
		"client_id with SQL": { client_id: "' OR 1=1 --" },
		"client_id that is a property name": { client_id: "__proto__" },
		"null byte in client_id": { client_id: "app\u0000" },
		"state with CRLF": { state: "a\r\nSet-Cookie: x=1" },
		"scope of 50 kB": { scope: `openid ${"z ".repeat(25_000)}` },
		"unknown scopes": { scope: "openid offline_access admin" },
		"response_type=token": { response_type: "token" },
		"response_type=id_token": { response_type: "id_token" },
		"response_mode=fragment": { response_mode: "fragment" },
		"response_mode=form_post": { response_mode: "form_post" },
		"response_mode=web_message": { response_mode: "web_message" },
		"prompt=garbage": { prompt: "garbage" },
		"max_age=-1": { max_age: "-1" },
		"claims parameter": {
			claims: JSON.stringify({
				id_token: { groups: null, sub: { value: "x" } },
			}),
		},
	};

	test("long and odd parameters: no other address, no header, no token in an address, no server error", async () => {
		const w = await world();
		for (const [name, over] of Object.entries(strange)) {
			// a browser that is signed in already, where a slip would show
			const browser = w.browser();
			await signIn(browser, w.sam, w.one);
			const answer = await browser.get(
				authorizeUrl(w.one, pkce().challenge, over),
			);
			const to = answer.location ? new URL(answer.location, ISSUER) : null;
			expect(answer.status, name).toBeLessThan(500);
			expect([ISSUER, "https://app.example.com", undefined], name).toContain(
				to?.origin,
			);
			expect(to?.href ?? "", name).not.toMatch(/(access_token|id_token)=/);
			expect(String(answer.headers["set-cookie"] ?? ""), name).not.toContain(
				"x=1",
			);
		}
	}, 30_000);

	test("the token endpoint: a body of 5 MB, a JSON body, other grant types", async () => {
		const w = await world();
		const browser = w.browser();
		const huge = await redeem(browser, {
			code: "x".repeat(5_000_000),
			app: w.one,
		}).catch(() => ({ status: 413, body: "" }));
		expectRefused(huge);
		expectRefused(
			await browser.send(
				"POST",
				"/token",
				{ "content-type": "application/json", ...basic(w.one) },
				JSON.stringify({ grant_type: "authorization_code", code: "x" }),
			),
		);
		for (const grant_type of [
			"client_credentials",
			"password",
			"refresh_token",
			"urn:ietf:params:oauth:grant-type:device_code",
		])
			expectRefused(
				await redeem(
					browser,
					{ code: "x", app: w.one },
					{
						fields: {
							grant_type,
							username: "sam",
							password: "x",
							refresh_token: "x",
						},
					},
				),
			);
	});

	test("nothing here lists or changes anything of anybody", async () => {
		const w = await world();
		const browser = w.browser();
		await signIn(browser, w.kim, w.two);
		for (const [method, path] of [
			["POST", "/reg"],
			["GET", `/reg/${w.one.client_id}`],
			["GET", "/clients"],
			["GET", "/config"],
			["GET", `/client/${w.one.client_id}`],
			["GET", `/account/${w.sam.id}`],
			["GET", `/record/Session/x`],
			["DELETE", `/grant/x`],
			["POST", "/passkey/verify"],
			["GET", "/session/end"],
			["POST", "/token/introspection"],
			["POST", "/token/revocation"],
			["POST", "/device/auth"],
			["POST", "/request"],
		] as const) {
			const answer = await browser.send(method, path, { origin: ISSUER });
			expect(answer.status, `${method} ${path}`).toBe(404);
		}
	});

	test("a whole run changes no table and asks nothing outside this machine", async () => {
		const w = await world();
		const schema = () =>
			w.db.all(sql`select type, name, sql from sqlite_master order by name`);
		const before = schema();
		const outside = vi.fn(() => {
			throw new Error("nothing may leave this machine");
		});
		vi.stubGlobal("fetch", outside);
		const c = await newCode(w);
		expect((await redeem(c.browser, c)).status).toBe(200);
		await authorize(w.browser(), w.one, {
			request_uri: "https://evil.example/request",
		});
		expect(outside).not.toHaveBeenCalled();
		expect(schema()).toEqual(before);
	});
});
