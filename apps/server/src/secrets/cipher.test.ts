import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decrypt, encrypt } from "./cipher.js";

const key = randomBytes(32);
const name = "cf-api-token";

describe("encrypt / decrypt", () => {
	it("round-trips a value", () => {
		const blob = encrypt(key, "cf-api-token-value", name);
		expect(decrypt(key, blob, name)).toBe("cf-api-token-value");
	});

	it("never contains the plaintext", () => {
		expect(encrypt(key, "cf-api-token-value", name)).not.toContain(
			"cf-api-token-value",
		);
	});

	it("produces different ciphertext for the same plaintext", () => {
		expect(encrypt(key, "same", name)).not.toBe(encrypt(key, "same", name));
	});

	it("rejects a tampered ciphertext", () => {
		const parts = encrypt(key, "value", name).split(".");
		const tampered = [parts[0], parts[1], parts[2], "AAAA"].join(".");
		expect(() => decrypt(key, tampered, name)).toThrow();
	});

	it("rejects a truncated auth tag, even the valid prefix of the real one", () => {
		const [version, iv, tag, ct] = encrypt(key, "value", name).split(".");
		const short = Buffer.from(tag as string, "base64url").subarray(0, 4);
		const blob = [version, iv, short.toString("base64url"), ct].join(".");
		expect(() => decrypt(key, blob, name)).toThrow();
	});

	it("rejects the wrong key", () => {
		const blob = encrypt(key, "value", name);
		expect(() => decrypt(randomBytes(32), blob, name)).toThrow();
	});

	it("rejects the wrong AAD (secret name)", () => {
		const blob = encrypt(key, "value", name);
		expect(() => decrypt(key, blob, "another-secret")).toThrow();
	});

	it("rejects an unknown version prefix", () => {
		expect(() => decrypt(key, "v9.a.b.c", name)).toThrow(/unsupported/i);
	});
});
