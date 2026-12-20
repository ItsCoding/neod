import { describe, expect, test } from "vitest";
import { isPlaceholder } from "./placeholders.js";

describe("isPlaceholder", () => {
	test.each([
		"YOUR_RD_API_TOKEN_HERE",
		"your-token-here",
		"Your Key Here",
		"changeme",
		"CHANGE_ME",
		"change-me",
		"!changeme!",
		"pls-changeme",
		"pls-change-me-please",
		"replaceme",
		"replace_me",
		"<api key>",
		"<your-token>",
		"xxx",
		"XXXXXXXX",
		"todo",
		"FIXME",
		"your_password",
		"your-secret-goes-here",
		"your token",
		"yourdomain.com",
		"your_api_key",
		"your-email@host.test",
		"example",
		"example.com",
		"user@example.com",
		"insert your token here",
		"insert_token_here",
		"put-the-key-here",
		"put your secret here",
	])("%s is a placeholder", (value) => {
		expect(isPlaceholder(value)).toBe(true);
	});

	test.each([
		"",
		"   ",
		"postgres",
		"admin",
		"8080",
		"https://example.org/docs",
		"true",
		"UTC",
		"latest",
		"a3f9c1e07b5d42f88e6b19d0c47a5e23",
		"xx",
		"xxxy",
		"changed",
		"changemeister-1",
		"change the world",
		"insert",
		"put",
		"input here",
		"yours",
		"your",
		"<unclosed",
		"closed>",
		"!!!",
	])("%s is not", (value) => {
		expect(isPlaceholder(value)).toBe(false);
	});

	test("ignores case and surrounding blanks", () => {
		expect(isPlaceholder("  ChangeMe  ")).toBe(true);
	});

	describe("on hostile text", () => {
		const shapes = (n: number): string[] => [
			"your_" + "a".repeat(n),
			`<${"a".repeat(n)}`,
			"!".repeat(n) + "a",
			"!".repeat(n) + "changem",
			"insert " + "a ".repeat(n / 2),
			"put-" + "here".repeat(n / 4) + "x",
			"x".repeat(n) + "y",
			"pls-change" + "-".repeat(n),
			"your" + " ".repeat(n),
			"a".repeat(n),
		];
		test.each([
			["64 KiB", 64 * 1024, 100],
			["4 MiB", 4 * 1024 * 1024, 1500],
		])(
			"%s of non-matching or almost matching text is read in linear time",
			(_label, size, limit) => {
				for (const text of shapes(size)) {
					const start = performance.now();
					isPlaceholder(text);
					expect(performance.now() - start).toBeLessThan(limit);
				}
			},
		);
	});
});
