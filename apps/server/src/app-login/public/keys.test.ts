import { randomBytes } from "node:crypto";
import { CompactSign, compactVerify, importJWK, type JWK } from "jose";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { SecretStore } from "../../secrets/store.js";
import { createPassKeys } from "../keys.js";
import {
	createProviderKeys,
	PROVIDER_KEY_OVERLAP_MS,
	PROVIDER_KEY_PREFIX,
	PROVIDER_KEY_TAIL_MS,
} from "./keys.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const HOUR = 60 * 60_000;

function setup(vault: Buffer | null = randomBytes(32)) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { now: 1_800_000_000_000 };
	const secrets = new SecretStore(db, vault ?? undefined, () => clock.now);
	const keys = createProviderKeys(db, secrets, () => clock.now);
	/** The ids of the private keys, in the order the provider is given them. */
	const held = async () =>
		(await keys.privateJwks())?.map((k) => k.kid) ?? null;
	const sealed = () =>
		db.$client
			.prepare("select name from sealed_secret order by name")
			.pluck()
			.all();
	return { db, clock, secrets, keys, held, sealed };
}

describe("the key that signs for apps outside", () => {
	test("is RS256 of 2048 bits, and its private half works with what is published", async () => {
		const { keys } = setup();
		const [first] = (await keys.privateJwks()) as JWK[];
		expect(first).toMatchObject({ kty: "RSA", alg: "RS256", use: "sig" });
		expect(Buffer.from(first?.n as string, "base64url")).toHaveLength(256);
		const [shown] = keys.published().keys as JWK[];
		expect(Object.keys(shown as JWK).sort()).toEqual([
			"alg",
			"e",
			"kid",
			"kty",
			"n",
			"use",
		]);
		expect(shown?.kid).toBe(first?.kid);
		const signed = await new CompactSign(Buffer.from("said"))
			.setProtectedHeader({ alg: "RS256" })
			.sign(await importJWK(first as JWK, "RS256"));
		const { payload } = await compactVerify(
			signed,
			await importJWK(shown as JWK, "RS256"),
		);
		expect(Buffer.from(payload).toString()).toBe("said");
	});

	test("the signing key comes first; a new one is listed at once and signs an hour later", async () => {
		const { keys, clock, held } = setup();
		expect(PROVIDER_KEY_OVERLAP_MS).toBe(HOUR);
		const old = (await keys.signing())?.kid;
		const { kid, signsFrom } = await keys.rotate(false);
		expect(signsFrom).toBe(clock.now + HOUR);
		expect(await held()).toEqual([old, kid]);
		clock.now += HOUR;
		expect(await held()).toEqual([kid, old]);
		expect((await keys.signing())?.kid).toBe(kid);
	});

	test("the old one is gone an hour after that, with its secret", async () => {
		const { keys, clock, held, sealed } = setup();
		expect(PROVIDER_KEY_TAIL_MS).toBe(HOUR);
		const old = (await keys.signing())?.kid;
		const { kid } = await keys.rotate(false);
		clock.now += 2 * HOUR - 1;
		expect(await held()).toEqual([kid, old]);
		clock.now += 1;
		expect(await held()).toEqual([kid]);
		expect(sealed()).toEqual([PROVIDER_KEY_PREFIX + kid]);
	});

	test("`--now` drops the old one at once", async () => {
		const { keys, held, sealed } = setup();
		await keys.signing();
		const { kid } = await keys.rotate(true);
		expect(await held()).toEqual([kid]);
		expect(sealed()).toEqual([PROVIDER_KEY_PREFIX + kid]);
	});

	test("no key of this list is in the pass keys' list, nor the other way round", async () => {
		const { db, secrets, clock, keys } = setup();
		const pass = createPassKeys(db, secrets, () => clock.now);
		const ofPass = (await pass.signing())?.kid;
		const own = (await keys.signing())?.kid;
		await keys.rotate(false);
		await pass.rotate(true);
		expect(keys.published().keys.map((k) => k.kid)).toContain(own);
		const passKids = pass.published().keys.map((k) => k.kid);
		expect(passKids).not.toContain(ofPass);
		for (const { kid } of keys.published().keys)
			expect(passKids).not.toContain(kid);
		expect(pass.published().keys.every((k) => k.alg === "ES256")).toBe(true);
		expect(keys.published().keys.every((k) => k.alg === "RS256")).toBe(true);
	});

	test("without the vault key there is none and nothing throws", async () => {
		const { keys, held } = setup(null);
		expect(await keys.signing()).toBeNull();
		expect(await held()).toBeNull();
		expect(keys.published().keys).toEqual([]);
		expect(keys.usable()).toBe(false);
	});

	test("a signing key that does not open leaves none", async () => {
		const { db, keys } = setup();
		await keys.signing();
		const other = createProviderKeys(
			db,
			new SecretStore(db, randomBytes(32), Date.now),
			Date.now,
		);
		expect(await other.privateJwks()).toBeNull();
		expect(other.usable()).toBe(false);
	});

	test("the database holds no private member in the clear", async () => {
		const { db, keys } = setup();
		const [first] = (await keys.privateJwks()) as JWK[];
		const rows = JSON.stringify([
			db.$client.prepare("select * from oidc_key").all(),
			db.$client.prepare("select name, blob from sealed_secret").all(),
		]);
		for (const member of ["d", "p", "q", "dp", "dq", "qi"] as const) {
			expect(first?.[member]).toEqual(expect.any(String));
			expect(rows).not.toContain(first?.[member]);
		}
		expect(rows).not.toMatch(/\\?"d\\?"\s*:/);
	});
});
