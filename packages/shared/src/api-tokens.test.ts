import { describe, expect, test } from "vitest";
import {
	ApiTokenCallsInput,
	CreateTokenInput,
	TokenCeiling,
	TokenLifetime,
} from "./api-tokens.js";

describe("CreateTokenInput", () => {
	test("defaults: control, no shell, 90 days", () => {
		expect(CreateTokenInput.parse({ name: "laptop" })).toEqual({
			name: "laptop",
			kind: "mcp",
			ceiling: "control",
			allowShell: false,
			lifetime: "90d",
		});
	});

	test("trims the name and bounds it to 1..60 characters", () => {
		expect(CreateTokenInput.parse({ name: "  mac  " }).name).toBe("mac");
		expect(CreateTokenInput.safeParse({ name: "   " }).success).toBe(false);
		expect(CreateTokenInput.safeParse({ name: "x".repeat(61) }).success).toBe(
			false,
		);
		expect(CreateTokenInput.safeParse({ name: "x".repeat(60) }).success).toBe(
			true,
		);
	});

	test("rejects an unknown ceiling, lifetime or field", () => {
		expect(
			CreateTokenInput.safeParse({ name: "a", ceiling: "shell" }).success,
		).toBe(false);
		expect(
			CreateTokenInput.safeParse({ name: "a", lifetime: "7d" }).success,
		).toBe(false);
		expect(CreateTokenInput.safeParse({ name: "a", extra: 1 }).success).toBe(
			false,
		);
	});

	test("the enums are the spec's", () => {
		expect(TokenCeiling.options).toEqual(["read", "safe", "control", "always"]);
		expect(TokenLifetime.options).toEqual(["30d", "90d", "1y", "none"]);
	});
});

describe("ApiTokenCallsInput", () => {
	test("limit defaults to 50 and is 1..200", () => {
		expect(ApiTokenCallsInput.parse({ id: "t" }).limit).toBe(50);
		expect(ApiTokenCallsInput.safeParse({ id: "t", limit: 0 }).success).toBe(
			false,
		);
		expect(ApiTokenCallsInput.safeParse({ id: "t", limit: 201 }).success).toBe(
			false,
		);
	});
});
