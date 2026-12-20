import { describe, expect, test } from "vitest";
import {
	EnvImportInput,
	EnvKey,
	EnvSetInput,
	EnvValue,
	SECRET_KEY_RE,
} from "./stack-env.js";

describe("EnvKey", () => {
	test.each([
		"1A",
		"A-B",
		"A B",
		"",
		"A=B",
		"A\nB",
		"A".repeat(129),
		"$A",
		"a.b",
	])("rejects %j", (value) => {
		expect(EnvKey.safeParse(value).success).toBe(false);
	});
	test.each(["A", "_x", "DB_PASSWORD", "a1", "A".repeat(128)])(
		"accepts %j",
		(value) => {
			expect(EnvKey.safeParse(value).success).toBe(true);
		},
	);
});

describe("EnvValue", () => {
	test("up to 32768 characters, no NUL", () => {
		expect(EnvValue.safeParse("x".repeat(32768)).success).toBe(true);
		expect(EnvValue.safeParse("x".repeat(32769)).success).toBe(false);
		expect(EnvValue.safeParse("a\0b").success).toBe(false);
	});
	test("hostile characters are legal values (the env file writer escapes them)", () => {
		for (const v of [
			"a b",
			"'q'",
			'"q"',
			"$(id)",
			"`id`",
			"a\nb",
			"${X}",
			"$$",
			"#c",
		])
			expect(EnvValue.safeParse(v).success).toBe(true);
	});
});

describe("SECRET_KEY_RE", () => {
	test.each([
		"DB_PASSWORD",
		"api_key",
		"APIKEY",
		"SECRET_X",
		"AUTH_TOKEN",
		"PRIVATE_KEY",
		"CREDENTIALS",
	])("%s looks like a secret", (key) =>
		expect(SECRET_KEY_RE.test(key)).toBe(true),
	);
	test.each(["TZ", "PORT", "DB_HOST"])("%s does not", (key) =>
		expect(SECRET_KEY_RE.test(key)).toBe(false),
	);
});

describe("inputs", () => {
	test("EnvSetInput", () => {
		expect(
			EnvSetInput.safeParse({
				name: "jellyfin",
				key: "TZ",
				kind: "plain",
				value: "UTC",
			}).success,
		).toBe(true);
		expect(
			EnvSetInput.safeParse({
				name: "jellyfin",
				key: "T Z",
				kind: "plain",
				value: "UTC",
			}).success,
		).toBe(false);
	});
	test("EnvImportInput is capped at 256 KiB", () => {
		const base = { name: "jellyfin", secretsByName: true };
		expect(
			EnvImportInput.safeParse({ ...base, text: "x".repeat(262144) }).success,
		).toBe(true);
		expect(
			EnvImportInput.safeParse({ ...base, text: "x".repeat(262145) }).success,
		).toBe(false);
	});
});
