import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { logoSvg } from "@neo/shared";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WRONG_SECRETS_PER_APP } from "./limits.js";
import { createSignInServer, type SignInServer } from "./server.js";
import {
	authorizeUrl,
	type Browser,
	basic,
	createBrowser,
	fakeNeod,
	HOST,
	ISSUER,
	ONE,
	pkce,
	ROBIN,
	SAM,
	type TestClient,
	TWO,
	testKey,
} from "./test-support.js";

const key = await testKey("key-1");
const config = {
	hostname: HOST,
	rpId: "example.com",
	version: "1",
	keys: [key as unknown as Record<string, unknown>],
	// the stand-in answers with its own list
	clients: [],
};

const open: SignInServer[] = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const app of open.splice(0)) await app.close();
});

async function serve(
	options: Partial<Parameters<typeof createSignInServer>[0]> = {},
	given: Parameters<typeof fakeNeod>[0] = { config },
) {
	const neod = fakeNeod(given);
	const app = await createSignInServer({
		api: neod.api,
		trustForwardedFrom: "loopback",
		...options,
	});
	open.push(app);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
	/** A browser at the address `ip`. */
	const browser = (ip = "203.0.113.1") =>
		createBrowser(port, { "x-forwarded-for": ip });
	return { app, port, browser, ...neod };
}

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

/** An app sends the browser here; the answer is the sign-in page's path, or where the browser goes. */
async function authorize(
	browser: Browser,
	app: TestClient = ONE,
	over: Record<string, string | undefined> = {},
) {
	const { verifier, challenge } = pkce();
	const answer = await browser.get(authorizeUrl(app, challenge, over));
	return { verifier, answer, page: answer.location ?? "" };
}

/** The passkey on the page at `page`, and on to where it leads. */
async function passkey(browser: Browser, page: string, as: string) {
	const done = await post(browser, `${page}/verify`, { response: { as } });
	if (done.status !== 200) return { done, back: null };
	const { redirectTo } = JSON.parse(done.body) as { redirectTo: string };
	const resumed = await browser.get(redirectTo);
	return {
		done,
		resumed,
		back: resumed.location ? new URL(resumed.location, ISSUER) : null,
	};
}

async function signIn(browser: Browser, app = ONE, as = SAM.sub) {
	const { verifier, page } = await authorize(browser, app);
	const { back } = await passkey(browser, page, as);
	return { verifier, code: back?.searchParams.get("code") ?? null };
}

const redeem = (
	browser: Browser,
	code: string,
	verifier: string,
	app: TestClient = ONE,
	headers: Record<string, string> = basic(app),
) =>
	browser.form(
		"/token",
		{
			grant_type: "authorization_code",
			code,
			redirect_uri: app.redirect_uris[0] as string,
			code_verifier: verifier,
		},
		headers,
	);

describe("the public sign-in", () => {
	test("these routes and no other", async () => {
		const { app, browser } = await serve();
		expect(app.printRoutes({ commonPrefix: false })).toMatchInlineSnapshot(`
			"└── / (GET)
			    ├── .well-known/openid-configuration (GET)
			    ├── jwks (GET)
			    ├── token (POST)
			    ├── userinfo (GET, POST)
			    ├── authorize (GET)
			    │   └── /:uid (GET)
			    ├── interaction/:uid (GET)
			    │   ├── /options (POST)
			    │   └── /verify (POST)
			    ├── signin.js (GET)
			    └── signout (POST)
			"
		`);
		const agent = browser();
		for (const [method, path] of [
			["GET", "/token"],
			["GET", "/signout"],
			["POST", "/authorize"],
			["POST", "/jwks"],
			["GET", "/.well-known/jwks.json"],
			["GET", "/me"],
			["GET", "/auth"],
			["POST", "/reg"],
			["GET", "/session/end"],
			["POST", "/token/introspection"],
			["POST", "/token/revocation"],
			["POST", "/request"],
			["GET", "/interaction/a/abort"],
			["GET", "/interaction"],
			["HEAD", "/jwks"],
			["OPTIONS", "/token"],
			["PUT", "/token"],
			["GET", "/config"],
			["GET", "/account/person-sam"],
		] as const) {
			const answer = await agent.send(method, path, {
				origin: ISSUER,
			});
			expect(answer.status, `${method} ${path}`).toBe(404);
		}
	});

	test("a whole sign-in: passkey, code, tokens, and the code only once", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const { verifier, code } = await signIn(agent);
		const answer = await redeem(agent, code as string, verifier);
		expect(answer.status).toBe(200);
		const tokens = JSON.parse(answer.body);
		const jwks = JSON.parse((await agent.get("/jwks")).body);
		const { payload } = await jwtVerify(
			tokens.id_token,
			createLocalJWKSet(jwks),
			{ issuer: ISSUER, audience: ONE.client_id },
		);
		expect(payload).toMatchObject({ sub: SAM.sub, email: SAM.email });
		const info = await agent.get("/userinfo", {
			authorization: `Bearer ${tokens.access_token}`,
		});
		expect(JSON.parse(info.body)).toMatchObject({ sub: SAM.sub });
		// neod holds no id of a record inside it
		for (const [at, record] of state.records) {
			expect(record.payload, at).not.toHaveProperty("jti");
		}
		const again = await redeem(agent, code as string, verifier);
		expect(JSON.parse(again.body).error).toBe("invalid_grant");
		expect(
			(
				await agent.get("/userinfo", {
					authorization: `Bearer ${tokens.access_token}`,
				})
			).status,
		).toBe(401);
	});

	test("a foreign Host is 421 and discovery never names it", async () => {
		const { browser } = await serve();
		const agent = browser();
		for (const headers of [
			{ host: "evil.example.com" },
			{ host: `${HOST}:8443` },
			{ host: `${HOST}.evil.example.com` },
			{ "x-forwarded-host": "evil.example.com" },
			{ "x-forwarded-host": `${HOST}, evil.example.com` },
		] as Record<string, string>[])
			for (const path of [
				"/",
				"/.well-known/openid-configuration",
				"/nothing",
			]) {
				const answer = await agent.get(path, headers);
				expect(answer.status, JSON.stringify(headers) + path).toBe(421);
				expect(answer.body).not.toContain("evil");
			}
		const found = await agent.get("/.well-known/openid-configuration", {
			// what a visitor says about the protocol counts for nothing
			"x-forwarded-proto": "http",
			forwarded: "host=evil.example.com;proto=http",
		});
		expect(found.status).toBe(200);
		const urls = Object.values(JSON.parse(found.body)).filter(
			(v) => typeof v === "string" && v.includes("://"),
		);
		expect(urls.length).toBeGreaterThan(3);
		for (const url of urls) expect(url).toMatch(`${ISSUER}`);
	});

	test("without its flow cookie, or with another's, the interaction refuses", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const { page } = await authorize(agent);
		const name = `__Host-neo_flow_${page.split("/").at(-1)} /`;
		const flow = agent.jar.get(name);
		if (!flow) throw new Error("no flow cookie");
		const other = browser();
		const second = await authorize(other);
		expect(second.page).not.toBe(page);
		for (const held of [null, ...other.jar.keys()]) {
			agent.jar.delete(name);
			// somebody else's flow cookie says nothing about this sign-in
			const theirs = held?.startsWith("__Host-neo_flow_")
				? other.jar.get(held)
				: undefined;
			if (held && theirs) agent.jar.set(held, theirs);
			expect((await agent.get(page)).status).toBe(403);
			for (const step of ["options", "verify"]) {
				const answer = await post(agent, `${page}/${step}`, {
					response: { as: SAM.sub },
				});
				expect(answer.status, step).toBe(403);
			}
		}
		expect(state.calls).not.toContain("passkeyVerify");
		// nor is a sign-in finished in a browser that did not start it
		agent.jar.set(name, flow);
		const done = await post(agent, `${page}/verify`, {
			response: { as: SAM.sub },
		});
		const { redirectTo } = JSON.parse(done.body);
		agent.jar.delete(name);
		const resumed = await agent.get(redirectTo);
		expect(resumed.status).toBe(403);
		expect(resumed.location).toBeNull();
	});

	test("two tabs sign in, each to its own app", async () => {
		const { browser } = await serve();
		const agent = browser();
		const first = await authorize(agent, ONE);
		const second = await authorize(agent, TWO);
		for (const [tab, app] of [
			[first, ONE],
			[second, TWO],
		] as const) {
			const { back } = await passkey(agent, tab.page, SAM.sub);
			expect(back?.origin).toBe(new URL(app.redirect_uris[0] as string).origin);
			const code = back?.searchParams.get("code") as string;
			expect((await redeem(agent, code, tab.verifier, app)).status).toBe(200);
		}
		// a finished sign-in leaves no flow cookie behind
		expect([...agent.jar.keys()].filter((k) => k.includes("flow"))).toEqual([]);
	});

	test("two tabs, two people: the second gets no logout page either", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const first = await authorize(agent, ONE);
		const second = await authorize(agent, TWO);
		await passkey(agent, first.page, SAM.sub);
		const { back, resumed } = await passkey(agent, second.page, ROBIN.sub);
		expect(resumed?.body).not.toContain("end_session");
		expect(back?.searchParams.get("code")).toBeTruthy();
		const sessions = [...state.records].filter(([at]) =>
			at.startsWith("Session "),
		);
		expect(sessions.map(([, r]) => r.payload.accountId)).toEqual([ROBIN.sub]);
	});

	test("five sign-ins at a time: the oldest goes", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2027-01-01T10:00:00Z");
		const { browser } = await serve();
		const agent = browser();
		const pages: string[] = [];
		for (let i = 0; i < 7; i++) {
			vi.setSystemTime(t0 + i * 1000);
			pages.push((await authorize(agent)).page);
		}
		expect(
			[...agent.jar.keys()].filter((k) => k.includes("flow")),
		).toHaveLength(5);
		for (const [i, page] of pages.entries())
			expect((await agent.get(page)).status, `${i}`).toBe(i < 2 ? 403 : 200);
	});

	test("the sign-in page: its own script only, and the options of a passkey", async () => {
		const { browser } = await serve();
		const agent = browser();
		const { page } = await authorize(agent);
		const answer = await agent.get(page);
		expect(answer.status).toBe(200);
		expect(answer.headers["content-security-policy"]).toBe(
			"default-src 'none'; script-src 'self'; style-src-attr 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
		);
		expect(answer.headers["cache-control"]).toBe("no-store");
		expect(answer.headers["referrer-policy"]).toBe("no-referrer");
		expect(answer.headers["strict-transport-security"]).toMatch(/max-age=/);
		expect(answer.body).not.toMatch(/<script(?![^>]*\bsrc=)|\son[a-z]+=|<form/);
		// styled by attributes only, which is all the policy allows
		expect(answer.body).not.toMatch(/<style|<link/);
		expect(answer.body).toContain('name="viewport"');
		expect(answer.body).toContain("light-dark(");
		const script = await agent.get("/signin.js");
		expect(script.status).toBe(200);
		expect(script.headers["content-type"]).toContain("text/javascript");
		// it is JavaScript a browser can read
		expect(() => new Function(script.body)).not.toThrow();
		const options = await post(agent, `${page}/options`, {});
		expect(JSON.parse(options.body)).toEqual({ challenge: "stand-in" });
	});

	test("the sign-in page carries neod's logo above the heading and names the app as the owner did", async () => {
		const { browser, api } = await serve();
		const client = api.client;
		api.client = async (id) => {
			const found = await client(id);
			return found && { ...found, client_name: `Sam's <Photos> & "more"` };
		};
		const agent = browser();
		const { page } = await authorize(agent);
		const { body, statusCode } = await agent.get(page).then((answer) => ({
			body: answer.body,
			statusCode: answer.status,
		}));
		expect(statusCode).toBe(200);
		expect(body).toContain(logoSvg(30));
		expect(body.indexOf("<svg")).toBeLessThan(body.indexOf("<h1"));
		expect(body).toContain(
			"Sign in to continue to Sam&#39;s &lt;Photos&gt; &amp; &quot;more&quot;",
		);
		expect(body).not.toContain("<Photos>");
	});

	test("an app that was removed after the sign-in began gets no sign-in page", async () => {
		const { browser, api } = await serve();
		const agent = browser();
		const { page } = await authorize(agent);
		api.client = async () => null;
		const answer = await agent.get(page);
		expect(answer.status).not.toBe(200);
		expect(answer.body).not.toContain("Use your passkey");
	});

	test("neod is told the address with the passkey, and of every code an app is given", async () => {
		const { browser, state } = await serve();
		const agent = browser("203.0.113.77");
		await signIn(agent);
		const { answer } = await authorize(agent, TWO);
		expect(answer.location).toContain("code=");
		await vi.waitFor(() =>
			expect(state.signedIn).toEqual([
				{ sub: SAM.sub, client: ONE.client_id, ip: "203.0.113.77" },
				{ sub: SAM.sub, client: TWO.client_id, ip: "203.0.113.77" },
			]),
		);
		expect(state.asked).toEqual([
			{ client: ONE.client_id, ip: "203.0.113.77" },
		]);
	});

	test("the ten minutes count from the passkey, also when a consent step is finished late", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2027-01-01T10:00:00Z");
		vi.setSystemTime(t0);
		const { browser } = await serve();
		const agent = browser();
		const { page } = await authorize(agent, ONE, {
			prompt: "login consent",
		});
		const { resumed } = await passkey(agent, page, SAM.sub);
		const consent = resumed?.location ?? "";
		expect(consent).toMatch(/^\/interaction\//);
		vi.setSystemTime(t0 + 9.5 * 60_000);
		const agreed = await agent.get(consent);
		const done = await agent.get(agreed.location ?? "");
		expect(done.location).toContain("code=");
		vi.setSystemTime(t0 + 10 * 60_000 + 2_000);
		const later = await authorize(agent, TWO, { prompt: "none" });
		// the passkey is asked for again, which `prompt=none` cannot do
		expect(later.answer.location).toContain("error=interaction_required");
	});

	test("a passkey answer not yet followed is over after a sign-out", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const { page } = await authorize(agent);
		const done = await post(agent, `${page}/verify`, {
			response: { as: SAM.sub },
		});
		const { redirectTo } = JSON.parse(done.body) as { redirectTo: string };
		state.ended.set(SAM.sub, Math.floor(Date.now() / 1000));
		const resumed = await agent.get(redirectTo);
		expect(resumed.location).toMatch(/^\/interaction\//);
	});

	test("discovery offers the one response mode the service takes", async () => {
		const { browser } = await serve();
		const found = await browser().get("/.well-known/openid-configuration");
		expect(JSON.parse(found.body).response_modes_supported).toEqual(["query"]);
	});

	test("endless wrong secrets for an app stop reaching neod, the right one still goes through", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const { verifier, code } = await signIn(agent);
		const wrong = () =>
			redeem(agent, "nothing", "x".repeat(43), ONE, {
				authorization: basic({ ...ONE, client_secret: "wrong" })
					.authorization as string,
			});
		const statuses: number[] = [];
		for (let n = 0; n < WRONG_SECRETS_PER_APP; n += 1)
			statuses.push((await wrong()).status);
		expect(new Set(statuses)).toEqual(new Set([401]));
		const before = state.calls.length;
		for (let n = 0; n < 20; n += 1) expect((await wrong()).status).toBe(429);
		// at most one look, for a secret that was made anew
		expect(
			state.calls.slice(before).filter((c) => c === "client").length,
		).toBeLessThanOrEqual(1);
		const right = await redeem(agent, code as string, verifier);
		expect(right.status).toBe(200);
		// another app is not held by this one's
		const other = await signIn(browser(), TWO);
		expect(
			(await redeem(agent, other.code as string, other.verifier, TWO)).status,
		).toBe(200);
	}, 60_000);

	test("a post from another origin changes nothing", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		await signIn(agent);
		const { page } = await authorize(browser("203.0.113.9"));
		const other = browser("203.0.113.9");
		const waiting = await authorize(other);
		const before = state.calls.length;
		const wrong: Record<string, string>[] = [
			{ origin: "https://evil.example.com" },
			{ origin: "null" },
			{ origin: "" },
			{ origin: ISSUER.replace("https", "http") },
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
			{ "content-type": "text/plain" },
			{ "content-type": "application/x-www-form-urlencoded" },
		];
		for (const headers of wrong) {
			for (const path of [
				`${waiting.page}/verify`,
				`${waiting.page}/options`,
				"/signout",
			]) {
				const answer = await post(
					path === "/signout" ? agent : other,
					path,
					{ response: { as: SAM.sub } },
					headers,
				);
				expect([403, 415], `${path} ${JSON.stringify(headers)}`).toContain(
					answer.status,
				);
			}
		}
		expect(page).toBeTruthy();
		expect(state.calls.slice(before)).toEqual([]);
		expect((await agent.get("/")).body).toContain("Sign out");
	});

	test("a second person in the same browser signs in without a logout page", async () => {
		const { browser, state } = await serve();
		state.denied.add(`${SAM.sub} ${TWO.client_id}`);
		const agent = browser();
		await signIn(agent, ONE, SAM.sub);
		const { verifier, page } = await authorize(agent, TWO);
		expect(page).toMatch(/^\/interaction\//);
		const { back, resumed } = await passkey(agent, page, ROBIN.sub);
		expect(resumed?.body).not.toContain("end_session");
		expect(back?.origin).toBe(new URL(TWO.redirect_uris[0] as string).origin);
		const answer = await redeem(
			agent,
			back?.searchParams.get("code") as string,
			verifier,
			TWO,
		);
		expect(answer.status).toBe(200);
		const sessions = [...state.records].filter(([at]) =>
			at.startsWith("Session "),
		);
		expect(sessions.map(([, r]) => r.payload.accountId)).toEqual([ROBIN.sub]);
	});

	test("the same person again after ten minutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2027-01-01T10:00:00Z");
		vi.setSystemTime(t0);
		const { browser } = await serve();
		const agent = browser();
		await signIn(agent);
		vi.setSystemTime(t0 + 5 * 60_000);
		expect((await authorize(agent, TWO)).page).toContain("/callback?code=");
		vi.setSystemTime(t0 + 11 * 60_000);
		const late = await authorize(agent, TWO);
		expect(late.page).toMatch(/^\/interaction\//);
		const { back } = await passkey(agent, late.page, SAM.sub);
		expect(back?.searchParams.get("code")).toBeTruthy();
	});

	test("an app that asks for consent gets no screen", async () => {
		const { browser } = await serve();
		const agent = browser();
		const { page } = await authorize(agent, ONE, { prompt: "consent" });
		const first = await passkey(agent, page, SAM.sub);
		expect(first.back?.pathname).toMatch(/^\/interaction\//);
		const consent = await agent.get(first.back?.pathname as string);
		expect(consent.status).toBe(303);
		const resumed = await agent.get(consent.location as string);
		expect(resumed.location).toContain("/callback?code=");
	});

	test("GET / says what this is, and signs out who is signed in", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const plain = await agent.get("/");
		expect(plain.status).toBe(200);
		expect(plain.body).toContain("sign-in for apps");
		expect(plain.body).not.toContain("Sign out");
		await signIn(agent);
		expect((await agent.get("/")).body).toContain("Sign out");
		const out = await post(agent, "/signout", {});
		expect(out.status).toBe(200);
		expect(
			[...state.records.keys()].filter((k) => k.startsWith("Session ")),
		).toEqual([]);
		expect((await agent.get("/")).body).not.toContain("Sign out");
		expect((await authorize(agent)).page).toMatch(/^\/interaction\//);
	});

	test("response modes other than query are refused", async () => {
		const { browser, state } = await serve();
		for (const mode of ["fragment", "form_post", "web_message", "jwt"]) {
			const { answer } = await authorize(browser(), ONE, {
				response_mode: mode,
			});
			expect(answer.status, mode).toBe(400);
			expect(answer.location, mode).toBeNull();
		}
		expect(state.calls.filter((c) => c === "client")).toEqual([]);
		const { page } = await authorize(browser(), ONE, {
			response_mode: "query",
		});
		expect(page).toMatch(/^\/interaction\//);
	});

	test("without neod everything is 503", async () => {
		const { app, browser, state } = await serve({}, { config: null });
		const agent = browser();
		for (const [method, path] of [
			["GET", "/"],
			["GET", "/.well-known/openid-configuration"],
			["GET", "/jwks"],
			["GET", "/authorize?client_id=app-one"],
			["POST", "/token"],
			["GET", "/signin.js"],
			["GET", "/anything"],
		] as const)
			expect((await agent.send(method, path)).status, path).toBe(503);
		expect(await app.refresh()).toBe(false);
		state.config = config;
		expect(await app.refresh()).toBe(true);
		expect((await agent.get("/jwks")).status).toBe(200);

		// neod goes away while there is a configuration: what needs it is 503
		const { verifier, code } = await signIn(agent);
		const { page } = await authorize(browser("203.0.113.2"));
		state.down = true;
		expect((await authorize(agent)).answer.status).toBe(503);
		expect((await redeem(agent, code as string, verifier)).status).toBe(503);
		expect(page).toBeTruthy();
		expect((await agent.get("/")).status).toBe(503);
		// and everything once the configuration is asked again
		expect(await app.refresh()).toBe(false);
		expect((await agent.get("/jwks")).status).toBe(503);
		// neod says there is nothing to sign in with
		state.down = false;
		state.config = null;
		expect(await app.refresh()).toBe(false);
		expect((await agent.get("/")).status).toBe(503);
	});

	test("a new version of the configuration brings the new keys; a sign-in in progress goes on", async () => {
		const { app, browser, state } = await serve();
		const agent = browser();
		const { verifier, page } = await authorize(agent);
		const next = await testKey("key-2");
		state.config = {
			...config,
			version: "2",
			keys: [next as unknown as Record<string, unknown>, ...config.keys],
		};
		expect(await app.refresh()).toBe(true);
		const { back } = await passkey(agent, page, SAM.sub);
		const answer = await redeem(
			agent,
			back?.searchParams.get("code") as string,
			verifier,
		);
		const jwks = JSON.parse((await agent.get("/jwks")).body);
		expect(jwks.keys.map((k: { kid: string }) => k.kid)).toEqual([
			"key-2",
			"key-1",
		]);
		const header = JSON.parse(
			Buffer.from(
				JSON.parse(answer.body).id_token.split(".")[0],
				"base64url",
			).toString(),
		);
		expect(header.kid).toBe("key-2");
	});

	test("thirty starts, then 429, another sender is served", async () => {
		const { browser, state } = await serve();
		for (let i = 0; i < 30; i++)
			expect((await authorize(browser())).answer.status, `${i}`).toBe(303);
		expect((await authorize(browser())).answer.status).toBe(429);
		expect((await authorize(browser("203.0.113.2"))).answer.status).toBe(303);
		expect(state.events).toEqual(["limit-authorize"]);
		// an IPv6 network of a /64 is one sender
		for (let i = 0; i < 30; i++) await authorize(browser(`2001:db8:1:2::${i}`));
		expect((await authorize(browser("2001:db8:1:2::ffff"))).answer.status).toBe(
			429,
		);
		expect((await authorize(browser("2001:db8:1:3::1"))).answer.status).toBe(
			303,
		);
	});

	test("ten wrong passkeys, then 429", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const { page } = await authorize(agent);
		for (let i = 0; i < 10; i++) {
			const answer = await post(agent, `${page}/verify`, {
				response: { as: "nobody" },
			});
			expect(answer.status, `${i}`).toBe(403);
			expect(JSON.parse(answer.body)).toEqual({ reason: "passkey" });
		}
		const before = state.calls.filter((c) => c === "passkeyVerify").length;
		for (const step of ["verify", "options"])
			expect(
				(await post(agent, `${page}/${step}`, { response: { as: SAM.sub } }))
					.status,
			).toBe(429);
		expect(state.calls.filter((c) => c === "passkeyVerify").length).toBe(
			before,
		);
		expect(state.events).toContain("limit-passkey");
		const other = browser("203.0.113.2");
		expect((await signIn(other)).code).toBeTruthy();
	});

	test("wrong passkeys sent at once are counted as they arrive", async () => {
		const { browser, api } = await serve();
		const verify = api.passkeyVerify;
		api.passkeyVerify = async (input) => {
			await new Promise((done) => setTimeout(done, 100));
			return verify(input);
		};
		const agent = browser();
		const { page } = await authorize(agent);
		const answers = await Promise.all(
			Array.from({ length: 30 }, () =>
				post(agent, `${page}/verify`, { response: { as: "nobody" } }),
			),
		);
		expect(answers.filter((a) => a.status === 403)).toHaveLength(10);
		expect(answers.filter((a) => a.status === 429)).toHaveLength(20);
	});

	test("a person who may not is told why, and that is not a wrong passkey", async () => {
		const { browser, state } = await serve();
		state.denied.add(`${ROBIN.sub} ${ONE.client_id}`);
		const agent = browser();
		const { page } = await authorize(agent);
		for (let i = 0; i < 12; i++) {
			const answer = await post(agent, `${page}/verify`, {
				response: { as: ROBIN.sub },
			});
			expect(JSON.parse(answer.body)).toEqual({ reason: "no-access" });
		}
	});

	test("300 requests a minute for a sender", async () => {
		const { browser } = await serve();
		for (let i = 0; i < 300; i++) await browser().get("/jwks");
		expect((await browser().get("/jwks")).status).toBe(429);
		expect((await browser("203.0.113.2").get("/jwks")).status).toBe(200);
	});

	test("a right client secret is served after many wrong ones from the same address", async () => {
		const { browser, state } = await serve();
		const agent = browser();
		const { verifier, code } = await signIn(agent);
		for (let i = 0; i < WRONG_SECRETS_PER_APP + 120; i++) {
			const answer = await redeem(
				browser(),
				code as string,
				verifier,
				ONE,
				basic({ ...ONE, client_secret: "wrong" }),
			);
			expect(answer.status).toBe(i < WRONG_SECRETS_PER_APP ? 401 : 429);
		}
		expect((await redeem(agent, code as string, verifier)).status).toBe(200);
		expect(state.events.filter((e) => e === "client-secret")).toEqual([
			"client-secret",
		]);
	});

	/** A call to `/token` in the name of an app nobody registered. */
	const stranger = (browser: Browser, id = "nobody") =>
		redeem(browser, "c", "v".repeat(43), ONE, basic({ ...ONE, client_id: id }));
	const asked = (calls: string[]) => calls.filter((c) => c === "client").length;

	test("an unknown app is refused without the provider; twenty of a sender, then not even looked up", async () => {
		const { browser, state } = await serve();
		for (let i = 0; i < 20; i++) {
			const answer = await stranger(browser(), `nobody-${i}`);
			expect(answer.status, `${i}`).toBe(401);
			expect(JSON.parse(answer.body).error).toBe("invalid_client");
		}
		expect(asked(state.calls)).toBe(20);
		expect((await stranger(browser())).status).toBe(429);
		expect(asked(state.calls)).toBe(20);
		expect((await stranger(browser("203.0.113.2"))).status).toBe(401);
		// no id at all, or one that cannot be one, counts the same and is not asked about
		for (const fields of [{}, { client_id: "../config" }] as Record<
			string,
			string
		>[]) {
			const answer = await browser("203.0.113.3").form("/token", fields);
			expect(answer.status).toBe(401);
		}
		expect(asked(state.calls)).toBe(21);
		expect(state.events).toContain("client-secret");
		// the app with the right secret, from the same address as all of the first
		const agent = browser();
		const { verifier, code } = await signIn(agent);
		expect((await redeem(agent, code as string, verifier)).status).toBe(200);
		expect(
			(
				await agent.form("/token", {
					grant_type: "authorization_code",
					client_id: ONE.client_id,
					client_secret: ONE.client_secret,
					code: "spent",
					redirect_uri: ONE.redirect_uris[0] as string,
					code_verifier: verifier,
				})
			).status,
		).toBe(400);
	});

	test("two hundred unknown apps in all, whoever sends them", async () => {
		const { browser, state } = await serve();
		for (let i = 0; i < 200; i++)
			expect((await stranger(browser(`198.51.100.${i % 40}`))).status).toBe(
				401,
			);
		expect((await stranger(browser("203.0.113.7"))).status).toBe(429);
		expect(asked(state.calls)).toBe(200);
		const agent = browser();
		const { verifier, code } = await signIn(agent);
		expect((await redeem(agent, code as string, verifier)).status).toBe(200);
	});

	test("four unknown apps are looked up at a time; a known one does not wait for them", async () => {
		const { browser, api } = await serve();
		const agent = browser();
		const { verifier, code } = await signIn(agent);
		const client = api.client;
		let release = () => {};
		const held = new Promise<void>((done) => {
			release = done;
		});
		api.client = async (id) => {
			if (id === "nobody") await held;
			return client(id);
		};
		const sent = Array.from({ length: 10 }, (_, i) =>
			stranger(browser(`198.51.100.${i}`)),
		);
		const early: number[] = [];
		for (const answer of sent) void answer.then((a) => early.push(a.status));
		await vi.waitFor(() => expect(early).toEqual(Array(6).fill(429)));
		expect((await redeem(agent, code as string, verifier)).status).toBe(200);
		release();
		const all = (await Promise.all(sent)).map((a) => a.status);
		expect(all.filter((status) => status === 401)).toHaveLength(4);
		expect((await stranger(browser("198.51.100.99"))).status).toBe(401);
	});

	test("after a restart the apps are known before strangers can spend their share", async () => {
		const first = await serve();
		const agent = first.browser();
		const { verifier, code } = await signIn(agent);
		const app = await createSignInServer({
			api: first.api,
			trustForwardedFrom: "loopback",
		});
		open.push(app);
		await app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.server.address() as AddressInfo;
		const after = createBrowser(port, { "x-forwarded-for": "203.0.113.1" });
		for (let i = 0; i < 21; i++) await stranger(after);
		expect((await redeem(after, code as string, verifier)).status).toBe(200);
	});

	test("an app registered since the configuration was read is served", async () => {
		const { browser, state } = await serve();
		const later: TestClient = {
			client_id: "app-three",
			client_secret: "secret-three-0123456789abcdefghij",
			redirect_uris: ["https://three.example.com/callback"],
		};
		state.clients.push(later);
		const agent = browser();
		const { verifier, code } = await signIn(agent, later);
		expect((await redeem(agent, code as string, verifier, later)).status).toBe(
			200,
		);
	});

	test("while neod gives two secrets for one app, either redeems a code, no third, and no other app's", async () => {
		const next = "next-secret-of-app-one-0123456789";
		const { browser, state } = await serve();
		state.clients = [{ ...ONE, client_secret_next: next }, TWO];
		const tried = async (app: TestClient, secret: string) => {
			const agent = browser();
			const { verifier, code } = await signIn(agent, app);
			const as = basic({ ...app, client_secret: secret });
			return (await redeem(agent, code as string, verifier, app, as)).status;
		};

		expect(await tried(ONE, ONE.client_secret)).toBe(200);
		expect(await tried(ONE, next)).toBe(200);
		expect(await tried(ONE, "a-third-secret-0123456789abcdefg")).toBe(401);
		expect(await tried(TWO, next)).toBe(401);

		// neod is certain now and gives one: the other is over at once
		state.clients = [{ ...ONE, client_secret: next }, TWO];
		expect(await tried(ONE, ONE.client_secret)).toBe(401);
		expect(await tried(ONE, next)).toBe(200);
	});

	test("the second secret is not held by the wrong ones somebody else tried", async () => {
		const next = "next-secret-of-app-one-0123456789";
		const { browser, state } = await serve();
		state.clients = [{ ...ONE, client_secret_next: next }, TWO];
		const stranger = browser("203.0.113.9");
		for (let i = 0; i <= WRONG_SECRETS_PER_APP; i++)
			await stranger.form(
				"/token",
				{ grant_type: "authorization_code", code: "x" },
				basic({ ...ONE, client_secret: "wrong" }),
			);
		const agent = browser();
		const { verifier, code } = await signIn(agent);
		const as = basic({ ...ONE, client_secret: next });
		expect((await redeem(agent, code as string, verifier, ONE, as)).status).toBe(
			200,
		);
	});

	test("a body of 1 MiB, a URL of 20 KiB and headers of 40 KiB are refused", async () => {
		const { port, browser, state } = await serve();
		const big = `code=${"a".repeat(1024 * 1024)}`;
		const status = await new Promise<number>((resolve, reject) => {
			const req = request(
				{
					host: "127.0.0.1",
					port,
					method: "POST",
					path: "/token",
					headers: {
						host: HOST,
						"content-type": "application/x-www-form-urlencoded",
					},
				},
				(res) => {
					res.resume();
					resolve(res.statusCode ?? 0);
				},
			);
			// the service stops reading and closes: writing the rest may fail
			req.on("error", reject);
			req.end(big);
		});
		expect(status).toBe(413);
		const agent = browser();
		expect(
			(await agent.form("/token", { code: "a".repeat(17 * 1024) })).status,
		).toBe(413);
		expect(
			(await agent.get(`/authorize?x=${"a".repeat(20 * 1024)}`)).status,
		).toBe(414);
		expect(
			(await agent.get("/jwks", { "x-long": "a".repeat(40 * 1024) })).status,
		).toBe(431);
		expect(state.calls.filter((c) => c === "client")).toEqual([]);
	});

	test("a server error prints no part of the request", async () => {
		const printed: string[] = [];
		for (const stream of [process.stdout, process.stderr])
			vi.spyOn(stream, "write").mockImplementation((chunk) => {
				printed.push(String(chunk));
				return true;
			});
		for (const method of ["log", "error", "warn", "info", "debug"] as const)
			vi.spyOn(console, method).mockImplementation((...args) => {
				printed.push(args.map(String).join(" "));
			});
		const { browser, api } = await serve();
		const marker = "SECRET-marker-4711";
		api.client = async (id) => {
			throw new TypeError(`cannot read ${id} ${marker}`);
		};
		const { answer } = await authorize(browser(), ONE, { state: marker });
		expect(answer.status).toBe(500);
		expect(answer.body).not.toContain(marker);
		const token = await browser().form(
			"/token",
			{ grant_type: "authorization_code", code: marker },
			basic(ONE),
		);
		expect(token.status).toBe(500);
		const out = printed.join("\n");
		expect(out).toContain("server error");
		expect(out).not.toContain(marker);
		expect(out).not.toContain(ONE.client_secret);
		expect(out).not.toContain(ONE.client_id);
	});

	test("a test harness may bring its own page and ask for no PKCE", async () => {
		const { browser } = await serve({
			requirePkce: false,
			login: {
				show: (uid) => ({ html: `<p>${uid}</p>`, csp: "default-src 'none'" }),
				verify: async () => ({ sub: SAM.sub }),
			},
		});
		const agent = browser();
		const { page } = await authorize(agent, ONE, {
			code_challenge: undefined,
			code_challenge_method: undefined,
		});
		const shown = await agent.get(page);
		expect(shown.headers["content-security-policy"]).toBe("default-src 'none'");
		expect((await post(agent, `${page}/options`, {})).status).toBe(404);
		const { back } = await passkey(agent, page, "anything");
		expect(back?.searchParams.get("code")).toBeTruthy();
	});
});
