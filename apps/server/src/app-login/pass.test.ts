import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { afterEach, describe, expect, test } from "vitest";
import { createJwtVerifier } from "../cloudflare/access-jwt.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { type PassPerson, personOf } from "./identity.js";
import { createPassKeys } from "./keys.js";
import { PASS_TYPE, signPass } from "./pass.js";

const ISSUER = "https://login.lab.example.net";
const APP = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

const SAM: PassPerson = {
	id: "00112233445566778899aabbccddeeff",
	shortName: "sam",
	email: "sam@example.com",
	name: "Sam",
	groups: ["owner"],
};

function world() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const now = 1_800_000_000_000;
	const keys = createPassKeys(
		db,
		new SecretStore(db, randomBytes(32), () => now),
		() => now,
	);
	const sign = async (person: PassPerson = SAM) => {
		const key = await keys.signing();
		if (!key) throw new Error("no signing key");
		return signPass(key, { person, issuer: ISSUER, audience: APP, now });
	};
	/** As an app checks it, `after` seconds later. */
	const check = (
		pass: string,
		{ audience = APP, after = 0, tolerance = 0 } = {},
	) =>
		jwtVerify(pass, createLocalJWKSet(keys.published()), {
			issuer: ISSUER,
			audience,
			typ: PASS_TYPE,
			algorithms: ["ES256"],
			currentDate: new Date(now + after * 1000),
			clockTolerance: tolerance,
		});
	return { db, now, keys, sign, check };
}

describe("the signed pass", () => {
	test("says when Cloudflare named the person, and says nothing of it otherwise", async () => {
		const w = world();
		const elsewhere = await w.sign({ ...SAM, via: "cloudflare" });
		expect((await w.check(elsewhere)).payload.via).toBe("cloudflare");
		expect((await w.check(await w.sign())).payload).not.toHaveProperty("via");
	});

	test("carries exactly these claims", async () => {
		const w = world();
		const pass = await w.sign();
		const kid = (await w.keys.signing())?.kid;
		expect(decodeProtectedHeader(pass)).toEqual({
			alg: "ES256",
			typ: "neod-app+jwt",
			kid,
		});
		const { payload } = await w.check(pass);
		expect(Object.keys(payload).sort()).toEqual([
			"aud",
			"email",
			"exp",
			"groups",
			"iat",
			"iss",
			"name",
			"nbf",
			"preferred_username",
			"sub",
		]);
		expect(payload).toMatchObject({
			iss: ISSUER,
			aud: [APP],
			sub: SAM.id,
			email: "sam@example.com",
			preferred_username: "sam",
			name: "Sam",
			groups: ["owner"],
			iat: w.now / 1000,
		});
		expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300);
		expect((payload.iat ?? 0) - (payload.nbf ?? 0)).toBe(30);
	});

	test("a person without an e-mail has no email claim", async () => {
		const w = world();
		const { payload } = await w.check(await w.sign({ ...SAM, email: null }));
		expect(payload).not.toHaveProperty("email");
	});

	test("a name arrives as it is written", async () => {
		const w = world();
		const name = "Sam Müller 100% 日本";
		const { payload } = await w.check(await w.sign({ ...SAM, name }));
		expect(payload.name).toBe(name);
	});

	test("verifies with the published keys, for its own app", async () => {
		const w = world();
		await expect(w.check(await w.sign())).resolves.toBeDefined();
	});

	test("is refused for another app", async () => {
		const w = world();
		await expect(
			w.check(await w.sign(), { audience: OTHER }),
		).rejects.toMatchObject({
			code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
			claim: "aud",
		});
	});

	test("is refused six minutes later, also with a minute of tolerance", async () => {
		const w = world();
		await expect(
			w.check(await w.sign(), { after: 361, tolerance: 60 }),
		).rejects.toMatchObject({ code: "ERR_JWT_EXPIRED" });
	});

	test("the check for Cloudflare's passes refuses it", async () => {
		const w = world();
		const pass = await w.sign();
		const cloudflare = createJwtVerifier({
			teamDomain: "team.cloudflareaccess.com",
			keySet: createLocalJWKSet(w.keys.published()),
		});
		await expect(cloudflare.verify(pass, APP)).rejects.toMatchObject({
			name: "JwtError",
			code: "bad_algorithm",
		});
	});

	test("is about the active owner or about nobody", () => {
		const w = world();
		const owner = () =>
			w.db.select().from(appPerson).where(eq(appPerson.kind, "owner")).get();
		const id = owner()?.id ?? "";
		expect(personOf(w.db, id)).toEqual({
			id,
			shortName: "owner",
			email: null,
			name: "owner",
			groups: ["owner"],
		});
		expect(personOf(w.db, "0".repeat(32))).toBeNull();
	});
});
