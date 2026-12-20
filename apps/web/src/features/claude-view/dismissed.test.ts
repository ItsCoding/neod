import { afterEach, describe, expect, it, vi } from "vitest";
import { dismiss, readDismissed } from "./dismissed";

afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
});

describe("dismissed notices", () => {
	it("survive a reload", () => {
		dismiss("abcdefghij", "mate-idle:scout@1");
		expect(readDismissed("abcdefghij").has("mate-idle:scout@1")).toBe(true);
		expect(readDismissed("klmnopqrst").size).toBe(0);
	});

	it("keep the 50 newest keys", () => {
		for (let i = 0; i < 60; i++) dismiss("abcdefghij", `k${i}`);
		const keys = readDismissed("abcdefghij");
		expect(keys.size).toBe(50);
		expect(keys.has("k59")).toBe(true);
		expect(keys.has("k9")).toBe(false);
		expect(keys.has("k10")).toBe(true);
	});

	it("never throw: a blocked storage reads as empty and writes nothing", () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		expect(readDismissed("abcdefghij").size).toBe(0);
		expect(() => dismiss("abcdefghij", "a@1")).not.toThrow();
	});

	it("a damaged value reads as empty", () => {
		localStorage.setItem("neo.claude.dismissed.abcdefghij", "{not json");
		expect(readDismissed("abcdefghij").size).toBe(0);
		localStorage.setItem(
			"neo.claude.dismissed.abcdefghij",
			JSON.stringify([1, "ok", null]),
		);
		expect([...readDismissed("abcdefghij")]).toEqual(["ok"]);
	});
});
