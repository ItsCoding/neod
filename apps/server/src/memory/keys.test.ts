import { memoryKeyName } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createFactKeys } from "./keys.js";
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

describe("fact keys", () => {
	test("a key of its own per project, and one for facts without a project", () => {
		const facts = createFactKeys(h.secrets);
		const raw = h.keys.ensure("p1");
		expect(facts.get("p1")).toBeNull();
		const own = facts.ensure("p1");
		const everywhere = facts.ensure(null);
		expect(own).toHaveLength(32);
		expect(own).not.toEqual(raw);
		expect(everywhere).not.toEqual(own);
		expect(h.secrets.has("memory/facts/p1")).toBe(true);
		expect(h.secrets.has("memory/facts/everywhere")).toBe(true);
		// the conversations' key goes when the last conversation does; facts stay readable
		h.keys.remove("p1");
		expect(facts.get("p1")).toEqual(own);
		facts.remove("p1");
		expect(facts.get("p1")).toBeNull();
		expect(facts.get(null)).toEqual(everywhere);
	});
});
