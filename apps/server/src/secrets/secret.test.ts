import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { Secret } from "./secret.js";

describe("Secret", () => {
	const token = new Secret("cf-token-abc123");

	it("exposes the value only through reveal()", () => {
		expect(token.reveal()).toBe("cf-token-abc123");
	});

	it("redacts in string interpolation", () => {
		expect(`${token}`).toBe("[secret]");
	});

	it("redacts in JSON.stringify", () => {
		expect(JSON.stringify(new Secret("x"))).not.toContain("x");
		expect(JSON.stringify({ token })).toBe('{"token":"[secret]"}');
	});

	it("redacts in util.inspect", () => {
		expect(inspect(token)).toBe("[secret]");
	});

	it("redacts inside a nested log object", () => {
		expect(inspect({ config: { apiToken: token } })).not.toContain(
			"cf-token-abc123",
		);
	});
});
