import { describe, expect, test } from "vitest";
import { DownloadTokens } from "./tokens.js";

const grant = { itemId: "stack-a", pointId: "p1", paths: ["/data/v/x"] };

describe("download tokens", () => {
	test("32 random bytes as hex, never the same twice", () => {
		const t = new DownloadTokens();
		const a = t.issue("s1", grant).token;
		const b = t.issue("s1", grant).token;
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(a).not.toBe(b);
	});

	test("works once, for the session that asked", () => {
		const t = new DownloadTokens();
		const { token } = t.issue("s1", grant);
		expect(t.redeem("s1", token)).toEqual(grant);
		expect(t.redeem("s1", token)).toBeUndefined();
	});

	test("another session gets nothing and does not use it up", () => {
		const t = new DownloadTokens();
		const { token } = t.issue("s1", grant);
		expect(t.redeem("s2", token)).toBeUndefined();
		expect(t.redeem("", token)).toBeUndefined();
		expect(t.redeem("s1", token)).toEqual(grant);
	});

	test("ends after 60 seconds", () => {
		let now = 1_000;
		const t = new DownloadTokens({ clock: () => now });
		const { token, expiresAt } = t.issue("s1", grant);
		expect(expiresAt).toBe(61_000);
		now = 60_999;
		expect(t.size).toBe(1);
		now = 61_000;
		expect(t.redeem("s1", token)).toBeUndefined();
		expect(t.size).toBe(0);
	});

	test("an unknown or malformed token gives nothing", () => {
		const t = new DownloadTokens();
		t.issue("s1", grant);
		for (const bad of ["", "x", "a".repeat(64), "__proto__", "constructor"])
			expect(t.redeem("s1", bad)).toBeUndefined();
	});

	test("what was granted cannot be changed afterwards by the caller", () => {
		const t = new DownloadTokens();
		const mine = { ...grant, paths: ["/data/v/x"] };
		const { token } = t.issue("s1", mine);
		mine.paths.push("/data/v/secret");
		expect(t.redeem("s1", token)?.paths).toEqual(["/data/v/x"]);
	});

	test("at most 32 are held; expired ones make room", () => {
		let now = 0;
		const t = new DownloadTokens({ clock: () => now });
		for (let i = 0; i < 32; i++) t.issue("s", grant);
		expect(() => t.issue("s", grant)).toThrow(/Too many/);
		now = 61_000;
		expect(() => t.issue("s", grant)).not.toThrow();
	});
});
