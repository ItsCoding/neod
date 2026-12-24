import { randomBytes } from "node:crypto";
import { calculateJwkThumbprint } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPassKey, sealedSecret } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import {
	createPassKeys,
	PASS_KEY_OVERLAP_MS,
	PASS_KEY_PREFIX,
	PASS_KEY_TAIL_MS,
} from "./keys.js";

const MIN = 60_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

function world(options: { vaultKey?: boolean } = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { now: 1_800_000_000_000 };
	const vault = (key: Buffer | undefined) =>
		new SecretStore(db, key, () => clock.now);
	const secrets = vault(
		options.vaultKey === false ? undefined : randomBytes(32),
	);
	/** Another program on the same database: the command line, or neod with another `secret.key`. */
	const open = (store = secrets) => createPassKeys(db, store, () => clock.now);
	const rows = () => db.select().from(appPassKey).all();
	const keys = open();
	const listed = () => keys.published().keys.map((k) => k.kid);
	return { db, clock, secrets, vault, open, rows, keys, listed };
}

describe("the keys that sign the pass", () => {
	test("the first use makes one key and the next ones use it", async () => {
		const w = world();
		const first = await w.keys.signing();
		const second = await w.keys.signing();
		expect(first?.kid).toEqual(expect.any(String));
		expect(second?.kid).toBe(first?.kid);
		expect(w.rows()).toHaveLength(1);
		expect(w.secrets.has(`${PASS_KEY_PREFIX}${first?.kid}`)).toBe(true);
		expect(w.keys.usable()).toBe(true);
	});

	test("a key that is there is found with one read of the database", async () => {
		const w = world();
		await w.keys.signing();
		const reads = vi.spyOn(w.db, "select");
		expect(await w.keys.signing()).not.toBeNull();
		expect(reads).toHaveBeenCalledTimes(1);
		reads.mockRestore();
	});

	test("two first uses at the same moment make one key", async () => {
		const w = world();
		const [a, b] = await Promise.all([w.keys.signing(), w.keys.signing()]);
		expect(a?.kid).toBe(b?.kid);
		expect(w.rows()).toHaveLength(1);
		expect(w.db.select().from(sealedSecret).all()).toHaveLength(1);
	});

	test("the database holds no private key in the clear", async () => {
		const w = world();
		await w.keys.signing();
		const stored = JSON.stringify({
			keys: w.rows(),
			secrets: w.db.select().from(sealedSecret).all(),
		});
		expect(stored).toContain("app-login/pass-key/");
		expect(stored).not.toContain('"d":');
		expect(stored).not.toContain('\\"d\\":');
	});

	test("what is published is public", async () => {
		const w = world();
		const signing = await w.keys.signing();
		const [key, ...more] = w.keys.published().keys;
		expect(more).toEqual([]);
		expect(Object.keys(key ?? {}).sort()).toEqual([
			"alg",
			"crv",
			"kid",
			"kty",
			"use",
			"x",
			"y",
		]);
		expect(key).toMatchObject({ alg: "ES256", use: "sig", crv: "P-256" });
		expect(key?.kid).toBe(signing?.kid);
		expect(key?.kid).toBe(await calculateJwkThumbprint(key ?? {}));
	});

	test("a new key is listed at once and signs an hour later", async () => {
		const w = world();
		const old = (await w.keys.signing())?.kid;
		const next = await w.keys.rotate(false);
		expect(next.signsFrom).toBe(w.clock.now + PASS_KEY_OVERLAP_MS);
		expect(w.listed()).toEqual([old, next.kid]);
		w.clock.now += 59 * MIN;
		expect((await w.keys.signing())?.kid).toBe(old);
		w.clock.now += MIN;
		expect((await w.keys.signing())?.kid).toBe(next.kid);
	});

	test("the old key stays listed until its last pass has run out", async () => {
		const w = world();
		const old = (await w.keys.signing())?.kid;
		const next = await w.keys.rotate(false);
		w.clock.now = next.signsFrom + PASS_KEY_TAIL_MS - 1;
		expect(w.listed()).toEqual([old, next.kid]);
		w.clock.now += 1;
		expect(w.listed()).toEqual([next.kid]);
		// the next change takes the row and its secret away
		await w.keys.rotate(false);
		expect(w.secrets.has(`${PASS_KEY_PREFIX}${old}`)).toBe(false);
		expect(w.rows()).toHaveLength(2);
	});

	test("a key that left the list goes as soon as it is seen, its private half with it", async () => {
		for (const see of ["signing", "sweep"] as const) {
			const w = world();
			const old = (await w.keys.signing())?.kid;
			const next = await w.keys.rotate(false);
			w.keys.sweep();
			expect(w.rows()).toHaveLength(2);
			w.clock.now = next.signsFrom + PASS_KEY_TAIL_MS;
			await w.keys[see]();
			expect(
				w.rows().map((r) => r.id),
				see,
			).toEqual([next.kid]);
			expect(w.secrets.has(`${PASS_KEY_PREFIX}${old}`), see).toBe(false);
		}
	});

	test("a key that cannot be taken away does not stop the signing", async () => {
		const w = world();
		await w.keys.signing();
		const next = await w.keys.rotate(false);
		w.clock.now = next.signsFrom + PASS_KEY_TAIL_MS;
		vi.spyOn(w.secrets, "delete").mockImplementation(() => {
			throw new Error("the disk is full");
		});
		expect((await w.keys.signing())?.kid).toBe(next.kid);
		expect(w.rows()).toHaveLength(2);
	});

	test("says when the next key leaves the list", async () => {
		const w = world();
		await w.keys.signing();
		expect(w.keys.retiring()).toBeNull();
		const next = await w.keys.rotate(false);
		expect(w.keys.retiring()).toBe(next.signsFrom + PASS_KEY_TAIL_MS);
		w.clock.now = next.signsFrom + PASS_KEY_TAIL_MS;
		expect(w.keys.retiring()).toBeNull();
	});

	test("what is written beside a change is written with it or not at all", async () => {
		const w = world();
		const old = (await w.keys.signing())?.kid;
		const seen: string[] = [];
		await expect(
			w.keys.rotate(true, (kid) => {
				seen.push(kid);
				throw new Error("the disk is full");
			}),
		).rejects.toThrow("the disk is full");
		expect(w.listed()).toEqual([old]);
		expect(w.secrets.has(`${PASS_KEY_PREFIX}${old}`)).toBe(true);
		expect(w.secrets.has(`${PASS_KEY_PREFIX}${seen[0]}`)).toBe(false);
		const next = await w.keys.rotate(true, (kid) => seen.push(kid));
		expect(seen[1]).toBe(next.kid);
	});

	test("with immediately the old key is gone at once", async () => {
		const w = world();
		const old = (await w.keys.signing())?.kid;
		const next = await w.keys.rotate(true);
		expect(next.signsFrom).toBe(w.clock.now);
		expect(w.listed()).toEqual([next.kid]);
		expect((await w.keys.signing())?.kid).toBe(next.kid);
		expect(w.secrets.has(`${PASS_KEY_PREFIX}${old}`)).toBe(false);
	});

	test("a second change before the first took over drops the key that never signed", async () => {
		const w = world();
		const old = (await w.keys.signing())?.kid;
		const first = await w.keys.rotate(false);
		w.clock.now += 10 * MIN;
		const second = await w.keys.rotate(false);
		expect(w.listed()).toEqual([old, second.kid]);
		expect(w.secrets.has(`${PASS_KEY_PREFIX}${first.kid}`)).toBe(false);
		// past the time the first one would have gone, the old key is still the one and still listed
		w.clock.now = second.signsFrom - 1;
		expect((await w.keys.signing())?.kid).toBe(old);
		expect(w.listed()).toEqual([old, second.kid]);
		w.clock.now += 1;
		expect((await w.keys.signing())?.kid).toBe(second.kid);
	});

	test("a change made by the command line is seen at the next call", async () => {
		const w = world();
		await w.keys.signing();
		const next = await w.open().rotate(true);
		expect((await w.keys.signing())?.kid).toBe(next.kid);
	});

	test("a clock that went back still has a key that signs", async () => {
		const w = world();
		const old = (await w.keys.signing())?.kid;
		w.clock.now -= 24 * 60 * MIN;
		expect((await w.keys.signing())?.kid).toBe(old);
		// and a change then keeps the one that signs
		const next = await w.keys.rotate(false);
		expect((await w.keys.signing())?.kid).toBe(old);
		expect(w.listed()).toContain(next.kid);
		expect(w.rows()).toHaveLength(2);
	});

	test("without the vault key there is none and nothing throws", async () => {
		const w = world({ vaultKey: false });
		expect(await w.keys.signing()).toBeNull();
		expect(w.keys.usable()).toBe(false);
		expect(w.keys.published()).toEqual({ keys: [] });
		await expect(w.keys.rotate(true)).rejects.toThrow();
		expect(w.rows()).toEqual([]);
	});

	test("a key that does not open is none", async () => {
		const w = world();
		const kid = (await w.keys.signing())?.kid;
		const other = w.open(w.vault(randomBytes(32)));
		expect(await other.signing()).toBeNull();
		expect(other.usable()).toBe(false);
		expect(other.published().keys.map((k) => k.kid)).toEqual([kid]);
		expect(w.rows()).toHaveLength(1);
	});
});
