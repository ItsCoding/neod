import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import {
	accessCertsUrl,
	createJwtVerifier,
	extractAccessToken,
	type JwtError,
	type JwtVerifier,
} from "./access-jwt.js";

const AUD = "a".repeat(64);
let fake: FakeCloudflare;
let verifier: JwtVerifier;

beforeEach(async () => {
	fake = await startFakeCloudflare({ tokens: { x: {} } });
	verifier = createJwtVerifier({
		teamDomain: `${fake.team}.cloudflareaccess.com`,
		certsUrl: fake.certs,
		cooldownMs: 0,
	});
});
afterEach(async () => {
	await fake.close();
});

/** Counts the requests the fake gets for its JWKS. */
function countCerts(): () => number {
	let n = 0;
	const original = fake.server.listeners("request")[0] as (
		...a: unknown[]
	) => void;
	fake.server.removeAllListeners("request");
	fake.server.on("request", (req, res) => {
		if (req.url?.includes("certs")) n++;
		original(req, res);
	});
	return () => n;
}

const code = async (token: string, aud = AUD) =>
	((await verifier.verify(token, aud).catch((e) => e)) as JwtError).code;

describe("the Access JWT verifier", () => {
	test("accepts a fake-issued token with the right audience", async () => {
		const identity = await verifier.verify(
			fake.issueJwt({ aud: AUD, email: "me@example.test", sub: "u1" }),
			AUD,
		);
		expect(identity).toMatchObject({ subject: "u1", email: "me@example.test" });
		expect(identity.expiresAt).toBeGreaterThan(Date.now());
	});

	test("refuses another audience, such as a stack's application", async () => {
		expect(await code(fake.issueJwt({ aud: "b".repeat(64) }))).toBe(
			"wrong_audience",
		);
	});

	test("refuses an expired token, with 60 seconds of clock tolerance", async () => {
		const now = Math.floor(Date.now() / 1000);
		expect(await code(fake.issueJwt({ aud: AUD, exp: now - 600 }))).toBe(
			"expired",
		);
		await expect(
			verifier.verify(fake.issueJwt({ aud: AUD, exp: now - 30 }), AUD),
		).resolves.toBeTruthy();
	});

	test("refuses a token that is not valid yet", async () => {
		const now = Math.floor(Date.now() / 1000);
		expect(await code(fake.issueJwt({ aud: AUD, nbf: now + 600 }))).toBe(
			"expired",
		);
	});

	test("refuses a token from another team", async () => {
		expect(
			await code(
				fake.issueJwt({ aud: AUD, iss: "https://other.cloudflareaccess.com" }),
			),
		).toBe("wrong_issuer");
	});

	test("refuses a token signed by a key the JWKS does not publish", async () => {
		expect(await code(fake.issueJwt({ aud: AUD, foreignKey: true }))).toBe(
			"bad_signature",
		);
	});

	test("pins the algorithm: none and HS256 are refused", async () => {
		expect(await code(fake.issueJwt({ aud: AUD, alg: "none" }))).toMatch(
			/bad_algorithm|malformed/,
		);
		expect(await code(fake.issueJwt({ aud: AUD, alg: "HS256" }))).toBe(
			"bad_algorithm",
		);
	});

	test("an empty token or an empty expected audience fails closed", async () => {
		expect(await code("")).toBe("missing");
		expect(await code(fake.issueJwt({ aud: AUD }), "")).toBe("wrong_audience");
	});

	test("garbage is malformed", async () => {
		expect(await code("not.a.jwt")).toBe("malformed");
		expect(await code("x")).toBe("malformed");
	});

	test("a key rotation is picked up and the retired key stops working", async () => {
		const before = fake.issueJwt({ aud: AUD });
		await verifier.verify(before, AUD);
		fake.rotateKey();
		// the old key is gone from the JWKS; a token of the new key makes the verifier fetch the set again
		await expect(
			verifier.verify(fake.issueJwt({ aud: AUD }), AUD),
		).resolves.toBeTruthy();
		expect(await code(before)).toBe("bad_signature");
	});

	test("the JWKS is cached: many tokens, one fetch", async () => {
		const cached = createJwtVerifier({
			teamDomain: `${fake.team}.cloudflareaccess.com`,
			certsUrl: fake.certs,
			cooldownMs: 60_000,
		});
		const fetched = countCerts();
		for (let i = 0; i < 5; i++)
			await cached.verify(fake.issueJwt({ aud: AUD }), AUD);
		expect(fetched()).toBe(1);
	});

	test("unknown key ids do not make the verifier fetch more than once per cooldown", async () => {
		const fetched = countCerts();
		const guarded = createJwtVerifier({
			teamDomain: `${fake.team}.cloudflareaccess.com`,
			certsUrl: fake.certs,
			cooldownMs: 60_000,
		});
		for (let i = 0; i < 8; i++)
			await guarded
				.verify(fake.issueJwt({ aud: AUD, kid: `unknown${i}` }), AUD)
				.catch(() => {});
		expect(fetched()).toBe(1);
	});

	test("probe is true with a key set and false when the endpoint is gone", async () => {
		expect(await verifier.probe()).toBe(true);
		const dead = createJwtVerifier({
			teamDomain: "x.cloudflareaccess.com",
			certsUrl: "http://127.0.0.1:9/certs",
		});
		expect(await dead.probe()).toBe(false);
	});
});

describe("what a pass says and why one is refused", () => {
	const at = (options: { cacheMaxAgeMs?: number; cooldownMs?: number } = {}) =>
		createJwtVerifier({
			teamDomain: `${fake.team}.cloudflareaccess.com`,
			certsUrl: fake.certs,
			cooldownMs: 0,
			...options,
		});
	const refusal = (of: JwtVerifier, token: string) =>
		of.verify(token, AUD).then(
			() => "accepted",
			(e: JwtError) => e.code,
		);

	test("an identity login is of type app and names an e-mail", async () => {
		const identity = await verifier.verify(
			fake.issueJwt({ aud: AUD, email: "me@example.test", sub: "u1" }),
			AUD,
		);
		expect(identity).toMatchObject({ type: "app", email: "me@example.test" });
	});

	test("the type of a pass is told as it is", async () => {
		const identity = await verifier.verify(
			fake.issueJwt({ aud: AUD, type: "org" }),
			AUD,
		);
		expect(identity.type).toBe("org");
	});

	test("a service token's pass has no e-mail and an empty subject", async () => {
		const identity = await verifier.verify(
			fake.issueJwt({ aud: AUD, commonName: "abc123.access" }),
			AUD,
		);
		expect(identity).toMatchObject({ subject: "", email: "", type: "app" });
	});

	test("a pass without a subject that is no service token is refused", async () => {
		expect(await code(fake.issueJwt({ aud: AUD, sub: "" }))).toBe("malformed");
	});

	test("keys that were fetched are used while the address is down, until they are too old", async () => {
		const cached = at({ cacheMaxAgeMs: 300 });
		const token = fake.issueJwt({ aud: AUD });
		expect(await refusal(cached, token)).toBe("accepted");
		fake.setCertsDown(true);
		expect(await refusal(cached, token)).toBe("accepted");
		await new Promise((r) => setTimeout(r, 400));
		expect(await refusal(cached, token)).toBe("keys_unreachable");
		fake.setCertsDown(false);
		expect(await refusal(cached, token)).toBe("accepted");
	});

	test("an address that was never reached refuses with keys_unreachable", async () => {
		fake.setCertsDown(true);
		expect(await refusal(at(), fake.issueJwt({ aud: AUD }))).toBe(
			"keys_unreachable",
		);
		const nowhere = createJwtVerifier({
			teamDomain: `${fake.team}.cloudflareaccess.com`,
			certsUrl: "http://127.0.0.1:9/certs",
		});
		expect(await refusal(nowhere, fake.issueJwt({ aud: AUD }))).toBe(
			"keys_unreachable",
		);
	});

	test("a new key is fetched once for an unknown key id", async () => {
		const fetched = countCerts();
		const cached = at();
		await cached.verify(fake.issueJwt({ aud: AUD }), AUD);
		fake.rotateKey(true);
		const after = fake.issueJwt({ aud: AUD });
		await cached.verify(after, AUD);
		await cached.verify(after, AUD);
		expect(fetched()).toBe(2);
	});
});

describe("extractAccessToken", () => {
	test("reads the header, then the CF_Authorization cookie, never a lookalike", () => {
		expect(extractAccessToken({ "cf-access-jwt-assertion": "h" })).toBe("h");
		expect(extractAccessToken({ cookie: "a=1; CF_Authorization=c; b=2" })).toBe(
			"c",
		);
		expect(extractAccessToken({ cookie: 'CF_Authorization="q"' })).toBe("q");
		expect(extractAccessToken({ cookie: "XCF_Authorization=bad" })).toBeNull();
		expect(
			extractAccessToken({ "cf-access-jwt-assertion": ["a", "b"] }),
		).toBeNull();
		expect(extractAccessToken({})).toBeNull();
	});

	test("the certs URL is the team's own", () => {
		expect(accessCertsUrl("t.cloudflareaccess.com")).toBe(
			"https://t.cloudflareaccess.com/cdn-cgi/access/certs",
		);
	});
});
