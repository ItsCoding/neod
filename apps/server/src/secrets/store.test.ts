import { randomBytes } from "node:crypto";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "./store.js";

const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.$client.close();
});

function setup(key: Buffer | null = randomBytes(32)) {
	const db = openDb(":memory:");
	dbs.push(db);
	runMigrations(db);
	return { db, store: new SecretStore(db, key ?? undefined, () => 1000) };
}

describe("SecretStore", () => {
	test("a value round-trips and the table holds no plain text", () => {
		const { db, store } = setup();
		store.put("stack/aaaaaaaaaaaa/env/DB_PASSWORD", "hunter2-value");
		expect(store.get("stack/aaaaaaaaaaaa/env/DB_PASSWORD")?.reveal()).toBe(
			"hunter2-value",
		);
		const raw = JSON.stringify(
			db.$client.prepare("select * from sealed_secret").all(),
		);
		expect(raw).not.toContain("hunter2-value");
	});

	test("a blob opens only under its own name", () => {
		const { db, store } = setup();
		store.put("stack/aaaaaaaaaaaa/env/A", "one");
		db.$client
			.prepare("update sealed_secret set name = ? where name = ?")
			.run("stack/bbbbbbbbbbbb/env/A", "stack/aaaaaaaaaaaa/env/A");
		expect(() => store.get("stack/bbbbbbbbbbbb/env/A")).toThrow(
			/cannot be decrypted/,
		);
	});

	test("put replaces, get of an unknown name is null, delete removes", () => {
		const { store } = setup();
		store.put("x/one", "1");
		store.put("x/one", "2");
		expect(store.get("x/one")?.reveal()).toBe("2");
		expect(store.get("x/two")).toBeNull();
		expect(store.has("x/one")).toBe(true);
		store.delete("x/one");
		expect(store.has("x/one")).toBe(false);
	});

	test("deletePrefix removes only that stack", () => {
		const { store } = setup();
		store.put("stack/aaaaaaaaaaaa/env/A", "1");
		store.put("stack/aaaaaaaaaaaa/env/B", "2");
		store.put("stack/aaaaaaaaaaaaX/env/A", "3");
		store.put("stack/bbbbbbbbbbbb/env/A", "4");
		store.deletePrefix("stack/aaaaaaaaaaaa/");
		expect(store.has("stack/aaaaaaaaaaaa/env/A")).toBe(false);
		expect(store.has("stack/aaaaaaaaaaaa/env/B")).toBe(false);
		expect(store.has("stack/aaaaaaaaaaaaX/env/A")).toBe(true);
		expect(store.has("stack/bbbbbbbbbbbb/env/A")).toBe(true);
	});

	test("a prefix is never a pattern", () => {
		const { store } = setup();
		store.put("a/b", "1");
		expect(() => store.deletePrefix("%")).toThrow(NeoError);
		expect(() => store.deletePrefix("")).toThrow(NeoError);
		expect(store.has("a/b")).toBe(true);
	});

	test("hostile names are INVALID", () => {
		const { store } = setup();
		for (const name of ["", "-a", "a b", "a\nb", "../x", "a".repeat(250)])
			expect(() => store.put(name, "v")).toThrow(/not a valid secret name/);
	});

	test("without the key every call is UNAVAILABLE", () => {
		const { store } = setup(null);
		expect(store.available).toBe(false);
		for (const call of [() => store.put("a/b", "v"), () => store.get("a/b")])
			expect(call).toThrow(/the secret key is not loaded/);
	});
});
