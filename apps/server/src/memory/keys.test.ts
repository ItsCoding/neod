import { memoryKeyName } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeStorage, type StorageHarness } from "./test-support.js";

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	await h.cleanup();
});

describe("project keys", () => {
	test("32 random bytes per project, in the secret store as memory/project/<id>", () => {
		expect(h.keys.get("p1")).toBeNull();
		const key = h.keys.ensure("p1");
		expect(key).toHaveLength(32);
		expect(h.keys.ensure("p1")).toEqual(key);
		expect(h.keys.get("p1")).toEqual(key);
		expect(h.keys.ensure("p2")).not.toEqual(key);
		expect(h.secrets.has(memoryKeyName("p1"))).toBe(true);
		h.keys.remove("p1");
		expect(h.keys.get("p1")).toBeNull();
		expect(h.keys.get("p2")).not.toBeNull();
	});
});
