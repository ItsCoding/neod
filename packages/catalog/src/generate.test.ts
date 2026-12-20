import { describe, expect, test } from "vitest";
import { generate, isKnownKind } from "./generate.js";

/** Counts up, so that every byte value comes by and a test run is always the same. */
export function counter(start = 0): (bytes: number) => Uint8Array {
	let next = start;
	return (bytes) => Uint8Array.from({ length: bytes }, () => next++ % 256);
}

const make = (kind: Parameters<typeof generate>[0]) =>
	generate(kind, counter(7));

describe("generate", () => {
	test.each([
		["PASSWORD", 32, /^[A-Za-z0-9]+$/],
		["PASSWORD_64", 64, /^[A-Za-z0-9]+$/],
		["USER", 16, /^[A-Za-z0-9]+$/],
		["LOWERCASEUSER", 16, /^[a-z0-9]+$/],
		["BASE64", 32, /^[A-Za-z0-9]+$/],
		["BASE64_32", 32, /^[A-Za-z0-9]+$/],
		["BASE64_64", 64, /^[A-Za-z0-9]+$/],
		["BASE64_128", 128, /^[A-Za-z0-9]+$/],
		["HEX_32", 32, /^[0-9a-f]+$/],
		["HEX_64", 64, /^[0-9a-f]+$/],
		["HEX_128", 128, /^[0-9a-f]+$/],
	] as const)("%s is %i characters of its alphabet", (kind, length, chars) => {
		const value = make(kind);
		expect(value).toHaveLength(length);
		expect(value).toMatch(chars);
	});

	test.each([
		["REALBASE64", 32],
		["REALBASE64_32", 32],
		["REALBASE64_64", 64],
		["REALBASE64_128", 128],
	] as const)("%s is real base64 of %i random bytes", (kind, bytes) => {
		const value = make(kind);
		expect(Buffer.from(value, "base64")).toHaveLength(bytes);
		expect(Buffer.from(value, "base64").toString("base64")).toBe(value);
	});

	test.each([
		["PASSWORDWITHSYMBOLS", 32],
		["PASSWORDWITHSYMBOLS_64", 64],
	] as const)("%s has symbols that are safe in an env file", (kind, length) => {
		const value = make(kind);
		expect(value).toHaveLength(length);
		expect(value).toMatch(/[^A-Za-z0-9]/);
		expect(value).not.toMatch(/["'$#\\\s`]/);
	});

	test("UUID is a version 4 UUID that a field can ask for, and no SERVICE_ variable is one", () => {
		expect(make("UUID")).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(isKnownKind("SERVICE_UUID_APP")).toBe(false);
	});

	test("two calls give two values", () => {
		const random = counter();
		expect(generate("PASSWORD", random)).not.toBe(generate("PASSWORD", random));
	});

	test("refuses a kind that is only an address", () => {
		expect(() => generate("URL", counter())).toThrow();
	});
});
