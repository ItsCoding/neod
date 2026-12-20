import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { assertDockerId, assertDockerName, assertImageId } from "./ids.js";

describe("assertDockerId", () => {
	test("accepts 12 to 64 hex digits", () => {
		expect(assertDockerId("abcdef012345")).toBe("abcdef012345");
		expect(assertDockerId("a".repeat(64))).toBe("a".repeat(64));
	});
	test.each([
		"-rf",
		"a b",
		"$(x)",
		"",
		"a\nb",
		"x".repeat(70),
		"abc",
		"--all",
		"../x",
		"A".repeat(12),
	])("refuses %j", (value) => {
		expect(() => assertDockerId(value)).toThrow(NeoError);
	});
});

describe("assertImageId", () => {
	test("accepts a bare or sha256-prefixed id", () => {
		expect(assertImageId("sha256:abcdef012345")).toBe("sha256:abcdef012345");
		expect(assertImageId("abcdef012345")).toBe("abcdef012345");
	});
	test.each(["-f", "busybox", "sha256:", "a b", "$(id)"])(
		"refuses %j",
		(value) => {
			expect(() => assertImageId(value)).toThrow(NeoError);
		},
	);
});

describe("assertDockerName", () => {
	test("accepts compose-made names up to 128 characters", () => {
		expect(assertDockerName("neo-t-x_default")).toBe("neo-t-x_default");
		expect(assertDockerName("a".repeat(128))).toBeDefined();
	});
	test.each(["-x", ".x", "a b", "a/b", "a".repeat(129), "", "a\nb"])(
		"refuses %j",
		(value) => {
			expect(() => assertDockerName(value)).toThrow(NeoError);
		},
	);
});
