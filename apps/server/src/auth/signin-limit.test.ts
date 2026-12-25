import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { signinFailure } from "../db/schema.js";
import {
	createSigninLimit,
	FORGET_MS,
	FREE_ATTEMPTS,
	MAX_WAIT_MS,
	signinKeyOf,
} from "./signin-limit.js";

const T0 = 1_800_000_000_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const limit = createSigninLimit(db);
	const rows = () => db.select().from(signinFailure).all();
	const seed = (key: string, failures: number, lastAt: number) =>
		db.insert(signinFailure).values({ key, failures, lastAt }).run();
	return { db, limit, rows, seed };
}

const KEY = "network:internet";

describe("signinKeyOf", () => {
	test("a known device counts for itself, everybody else per network", () => {
		expect(signinKeyOf("lan", "d1")).toBe("device:d1");
		expect(signinKeyOf("internet", "d1")).toBe("device:d1");
		expect(signinKeyOf("lan", null)).toBe("network:lan");
		expect(signinKeyOf("tailscale", undefined)).toBe("network:tailscale");
		expect(signinKeyOf("internet", "")).toBe("network:internet");
	});
});

describe("the count for the account", () => {
	test("ten attempts go straight through", () => {
		const { limit } = setup();
		const counted = Array.from({ length: FREE_ATTEMPTS }, () =>
			limit.take(KEY, T0),
		);
		expect(counted).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	});

	test("after them each one waits twice as long, up to five minutes", () => {
		const { limit } = setup();
		for (let i = 0; i < 10; i++) limit.take(KEY, T0);
		expect(limit.take(KEY, T0 + 999)).toBe(0);
		expect(limit.take(KEY, T0 + 1000)).toBe(11);
		let t = T0 + 1000;
		expect(limit.take(KEY, t + 1999)).toBe(0);
		t += 2000;
		expect(limit.take(KEY, t)).toBe(12);
		for (let i = 13; i <= 30; i++) {
			t += MAX_WAIT_MS;
			expect(limit.take(KEY, t)).toBe(i);
		}
		expect(limit.take(KEY, t + 299_999)).toBe(0);
		expect(limit.take(KEY, t + 300_000)).toBe(31);
	});

	test("an attempt that has to wait changes nothing", () => {
		const { limit, rows } = setup();
		for (let i = 0; i < 10; i++) limit.take(KEY, T0);
		for (let i = 0; i < 10; i++) expect(limit.take(KEY, T0 + 500)).toBe(0);
		expect(rows()).toEqual([{ key: KEY, failures: 10, lastAt: T0 }]);
	});

	test("a day without attempts starts the count again", () => {
		const { limit, seed } = setup();
		seed(KEY, 40, T0);
		expect(limit.take(KEY, T0 + FORGET_MS - 1)).toBe(41);
		expect(limit.take(KEY, T0 + FORGET_MS - 1 + FORGET_MS)).toBe(1);
	});

	test("a clock that went back never waits longer than the longest wait", () => {
		const { limit, seed } = setup();
		seed(KEY, 100, T0 + 365 * 24 * 60 * 60 * 1000);
		expect(limit.take(KEY, T0)).toBe(0);
		expect(limit.take(KEY, T0 + MAX_WAIT_MS - 1)).toBe(0);
		expect(limit.take(KEY, T0 + MAX_WAIT_MS)).toBe(101);
	});

	test("each key counts for itself", () => {
		const { limit } = setup();
		for (let i = 0; i < 10; i++) limit.take(KEY, T0);
		expect(limit.take(KEY, T0)).toBe(0);
		expect(limit.take("network:lan", T0)).toBe(1);
		expect(limit.take("device:d1", T0)).toBe(1);
	});

	test("clear removes one key, clearAll every key", () => {
		const { limit, rows } = setup();
		limit.take(KEY, T0);
		limit.take("network:lan", T0);
		limit.take("device:d1", T0);
		limit.clear(KEY);
		expect(rows().map((r) => r.key)).toEqual(["network:lan", "device:d1"]);
		expect(limit.clearAll()).toBe(2);
		expect(rows()).toEqual([]);
		expect(limit.clearAll()).toBe(0);
	});

	test("the count is in the database, so another instance sees it", () => {
		const { db, limit } = setup();
		for (let i = 0; i < 10; i++) limit.take(KEY, T0);
		expect(createSigninLimit(db).take(KEY, T0)).toBe(0);
	});
});
