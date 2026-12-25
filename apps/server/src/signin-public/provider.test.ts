import { createLocalJWKSet, jwtVerify } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SSO_MS } from "./provider.js";
import {
	authorizeUrl,
	type Browser,
	basic,
	ISSUER,
	ONE,
	pkce,
	ROBIN,
	SAM,
	startTestProvider,
	type TestClient,
	type TestProvider,
	TWO,
	testKey,
	visit,
} from "./test-support.js";

let provider: TestProvider;
const start = async (options?: Parameters<typeof startTestProvider>[0]) => {
	provider = await startTestProvider(options);
	return provider;
};
afterEach(async () => {
	vi.useRealTimers();
	await provider?.close();
});

/** Signs `as` in at `app` and redeems the code. */
async function redeem(
	browser: Browser,
	app: TestClient = ONE,
	as: string = SAM.sub,
	over: Record<string, string | undefined> = {},
) {
	const { verifier, challenge } = pkce();
	const { back, asked } = await visit(
		browser,
		authorizeUrl(app, challenge, over),
		as,
	);
	const code = back?.searchParams.get("code");
	if (!code) throw new Error(`no code: ${back?.searchParams.get("error")}`);
	const answer = await browser.form(
		"/token",
		{
			grant_type: "authorization_code",
			code,
			redirect_uri: app.redirect_uris[0] as string,
			code_verifier: verifier,
		},
		basic(app),
	);
	return { asked, answer, body: JSON.parse(answer.body) };
}

/** The claims of an ID token, checked against the published keys. */
async function claimsOf(browser: Browser, idToken: string, audience: string) {
	const jwks = JSON.parse((await browser.get("/jwks")).body);
	return jwtVerify(idToken, createLocalJWKSet(jwks), {
		issuer: ISSUER,
		audience,
		algorithms: ["RS256"],
	});
}

describe("the sign-in provider", () => {
	test("discovery says only what is on", async () => {
		const { browser } = await start();
		const found = JSON.parse(
			(await browser().get("/.well-known/openid-configuration")).body,
		);
		expect(found.issuer).toBe(ISSUER);
		expect(found.authorization_endpoint).toBe(`${ISSUER}/authorize`);
		expect(found.token_endpoint).toBe(`${ISSUER}/token`);
		expect(found.jwks_uri).toBe(`${ISSUER}/jwks`);
		expect(found.userinfo_endpoint).toBe(`${ISSUER}/userinfo`);
		expect(found.response_types_supported).toEqual(["code"]);
		expect(found.grant_types_supported).toEqual(["authorization_code"]);
		expect(found.code_challenge_methods_supported).toEqual(["S256"]);
		expect(found.id_token_signing_alg_values_supported).toEqual(["RS256"]);
		expect([...found.scopes_supported].sort()).toEqual([
			"email",
			"groups",
			"openid",
			"profile",
		]);
		expect(found.token_endpoint_auth_methods_supported).toEqual([
			"client_secret_basic",
			"client_secret_post",
		]);
		for (const off of [
			"registration_endpoint",
			"revocation_endpoint",
			"introspection_endpoint",
			"end_session_endpoint",
			"pushed_authorization_request_endpoint",
			"device_authorization_endpoint",
			"backchannel_authentication_endpoint",
		])
			expect(found, off).not.toHaveProperty(off);
		expect(found.request_parameter_supported).not.toBe(true);
		expect(found.claims_parameter_supported).not.toBe(true);
	});

	test("a code without a challenge is refused, and plain is refused", async () => {
		const { browser } = await start();
		for (const over of [
			{ code_challenge: undefined, code_challenge_method: undefined },
			{ code_challenge_method: "plain" },
			{ code_challenge_method: undefined },
		]) {
			const { back } = await visit(
				browser(),
				authorizeUrl(ONE, pkce().challenge, over),
				SAM.sub,
			);
			expect(back?.searchParams.get("error"), JSON.stringify(over)).toBe(
				"invalid_request",
			);
			expect(back?.searchParams.has("code")).toBe(false);
		}
	});

	test("without a challenge only where a harness says so", async () => {
		const { browser } = await start({ requirePkce: false });
		const { back } = await visit(
			browser(),
			authorizeUrl(ONE, "", {
				code_challenge: undefined,
				code_challenge_method: undefined,
			}),
			SAM.sub,
		);
		expect(back?.searchParams.get("code")).toBeTruthy();
	});

	test("other response types and grant types are refused", async () => {
		const { browser } = await start();
		for (const type of ["token", "id_token", "code id_token", "none"]) {
			const { back, last } = await visit(
				browser(),
				authorizeUrl(ONE, pkce().challenge, { response_type: type }),
				SAM.sub,
			);
			const given = `${back?.search ?? ""}${back?.hash ?? ""}${last.body}`;
			expect(given, type).toMatch(/unsupported_response_type/);
			expect(given, type).not.toMatch(/[?#&](code|access_token|id_token)=/);
		}
		for (const grant_type of [
			"client_credentials",
			"refresh_token",
			"password",
		]) {
			const answer = await browser().form(
				"/token",
				{ grant_type, refresh_token: "x", username: "x", password: "x" },
				basic(ONE),
			);
			expect(answer.status, grant_type).toBe(400);
			expect(JSON.parse(answer.body).error, grant_type).toBe(
				"unsupported_grant_type",
			);
		}
	});

	test("a redirect address that differs by one character is not followed", async () => {
		const { browser } = await start();
		const own = ONE.redirect_uris[0] as string;
		for (const redirect_uri of [
			`${own}/`,
			`${own}x`,
			own.slice(0, -1),
			own.replace("https:", "http:"),
			TWO.redirect_uris[0] as string,
		]) {
			const answer = await browser().get(
				authorizeUrl(ONE, pkce().challenge, { redirect_uri }),
			);
			expect(answer.status, redirect_uri).toBe(400);
			expect(answer.location, redirect_uri).toBeNull();
			// the page says what went wrong by its code, and nothing that was sent
			expect(answer.headers["content-type"]).toContain("text/plain");
			expect(answer.body).toMatch(/^Sign-in refused: [a-z_]+$/);
		}
	});

	test("the ID token carries the claims", async () => {
		const { browser } = await start();
		const agent = browser();
		const { answer, body } = await redeem(agent);
		expect(answer.status).toBe(200);
		expect(body.expires_in).toBe(300);
		const { payload, protectedHeader } = await claimsOf(
			agent,
			body.id_token,
			ONE.client_id,
		);
		expect(protectedHeader.alg).toBe("RS256");
		expect(payload).toMatchObject({
			sub: SAM.sub,
			email: SAM.email,
			email_verified: true,
			name: SAM.name,
			preferred_username: SAM.preferred_username,
			groups: SAM.groups,
			aud: ONE.client_id,
			nonce: "nonce-1",
		});
		expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300);
		const info = await agent.get("/userinfo", {
			authorization: `Bearer ${body.access_token}`,
		});
		expect(JSON.parse(info.body)).toMatchObject({
			sub: SAM.sub,
			email: SAM.email,
			email_verified: true,
			groups: SAM.groups,
		});
	});

	test("a client may send its secret in the body", async () => {
		const { browser } = await start();
		const agent = browser();
		const { verifier, challenge } = pkce();
		const { back } = await visit(agent, authorizeUrl(ONE, challenge), SAM.sub);
		const answer = await agent.form("/token", {
			grant_type: "authorization_code",
			code: back?.searchParams.get("code") as string,
			redirect_uri: ONE.redirect_uris[0] as string,
			code_verifier: verifier,
			client_id: ONE.client_id,
			client_secret: ONE.client_secret,
		});
		expect(answer.status).toBe(200);
	});

	test("no refresh token, also when offline_access is asked", async () => {
		const { browser } = await start();
		for (const over of [
			{ scope: "openid email offline_access" },
			{ scope: "openid email offline_access", prompt: "consent" },
		]) {
			const { body } = await redeem(browser(), ONE, SAM.sub, over);
			expect(body.id_token).toBeTruthy();
			expect(body).not.toHaveProperty("refresh_token");
			expect(body.scope).not.toContain("offline_access");
		}
	});

	test("a second app within ten minutes needs no page, after ten minutes it does", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2027-01-01T10:00:00Z");
		vi.setSystemTime(t0);
		expect(SSO_MS).toBe(600_000);
		const { browser } = await start();
		const agent = browser();
		expect((await redeem(agent)).asked).toEqual(["no_session"]);
		vi.setSystemTime(t0 + 9 * 60_000);
		expect((await redeem(agent, TWO)).asked).toEqual([]);
		// counted from the passkey, not from the last app
		vi.setSystemTime(t0 + 11 * 60_000);
		const late = await redeem(agent, TWO);
		expect(late.asked.length).toBeGreaterThan(0);
	});

	test("a sign-in made while the clock was ahead is asked for again once the clock is right", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2027-01-01T10:00:00Z");
		vi.setSystemTime(t0 + 5 * 60_000);
		const { browser } = await start();
		const agent = browser();
		await redeem(agent);
		vi.setSystemTime(t0);
		expect((await redeem(agent, TWO)).asked.length).toBeGreaterThan(0);
	});

	test("a session whose person may not use an app is asked again there, and gets no code", async () => {
		const { browser, denied } = await start();
		denied.add(`${ROBIN.sub} ${TWO.client_id}`);
		const agent = browser();
		await redeem(agent, ONE, ROBIN.sub);
		const { asked, back } = await visit(
			agent,
			authorizeUrl(TWO, pkce().challenge),
			ROBIN.sub,
		);
		expect(asked).toEqual(["no_access"]);
		expect(back).toBeNull();
	});

	test("a person who is gone is asked again and no code is redeemed for them", async () => {
		const { browser, people } = await start();
		const agent = browser();
		const { verifier, challenge } = pkce();
		const { back } = await visit(
			agent,
			authorizeUrl(ONE, challenge),
			ROBIN.sub,
		);
		people.delete(ROBIN.sub);
		const answer = await agent.form(
			"/token",
			{
				grant_type: "authorization_code",
				code: back?.searchParams.get("code") as string,
				redirect_uri: ONE.redirect_uris[0] as string,
				code_verifier: verifier,
			},
			basic(ONE),
		);
		expect(answer.status).toBe(400);
		expect(JSON.parse(answer.body).error).toBe("invalid_grant");
		const again = await visit(
			agent,
			authorizeUrl(ONE, pkce().challenge),
			ROBIN.sub,
		);
		expect(again.back).toBeNull();
		expect(again.asked.length).toBeGreaterThan(0);
	});

	test("the session cookie is the host's own and ends with the browser", async () => {
		const { browser } = await start();
		const agent = browser();
		const { challenge } = pkce();
		let answer = await agent.get(authorizeUrl(ONE, challenge));
		answer = await agent.get(`${answer.location}?as=${SAM.sub}`);
		answer = await agent.get(answer.location as string);
		const set = (answer.headers["set-cookie"] ?? []).filter((c) =>
			c.startsWith("__Host-neo_signin"),
		);
		expect(set.length).toBeGreaterThan(0);
		for (const cookie of set) {
			const parts = cookie.toLowerCase().split("; ").slice(1);
			expect(parts).toEqual(
				expect.arrayContaining([
					"secure",
					"httponly",
					"samesite=lax",
					"path=/",
				]),
			);
			expect(cookie.toLowerCase()).not.toMatch(/domain=|expires=|max-age=/);
		}
	});

	test("the first key signs and every key is published", async () => {
		const { browser } = await start({
			keys: [await testKey("new"), await testKey("old")],
		});
		const agent = browser();
		const { body } = await redeem(agent);
		const { protectedHeader } = await claimsOf(
			agent,
			body.id_token,
			ONE.client_id,
		);
		expect(protectedHeader.kid).toBe("new");
		const jwks = JSON.parse((await agent.get("/jwks")).body);
		expect(jwks.keys.map((k: { kid: string }) => k.kid).sort()).toEqual([
			"new",
			"old",
		]);
		for (const key of jwks.keys)
			expect(Object.keys(key).sort()).not.toContain("d");
	});
});
