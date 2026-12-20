import { describe, expect, test } from "vitest";
import { NeoError, NeoErrorCode } from "./errors.js";

describe("NeoError", () => {
	test("serialises without a stack", () => {
		const error = new NeoError("NOT_FOUND", "machine not found");
		const json = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;

		expect(json).toEqual({
			name: "NeoError",
			code: "NOT_FOUND",
			message: "machine not found",
		});
		expect(json).not.toHaveProperty("stack");
	});

	test("keeps its code and message", () => {
		const error = new NeoError("CONFLICT", "name taken");

		expect(error).toBeInstanceOf(Error);
		expect(error.code).toBe("CONFLICT");
		expect(error.message).toBe("name taken");
	});
});

describe("NeoErrorCode", () => {
	test("lists the seven codes", () => {
		expect(NeoErrorCode.options).toEqual([
			"UNAUTHENTICATED",
			"FORBIDDEN",
			"NOT_FOUND",
			"CONFLICT",
			"INVALID",
			"UNAVAILABLE",
			"INTERNAL",
		]);
	});
});
