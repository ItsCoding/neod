import { describe, expect, test } from "vitest";
import { ResourceName } from "./ids.js";

describe("ResourceName", () => {
	test.each(["../x", "a b", "x".repeat(64), "Ä", "", "a..b"])(
		"rejects %j",
		(value) => {
			expect(ResourceName.safeParse(value).success).toBe(false);
		},
	);

	test("accepts a valid name", () => {
		expect(ResourceName.safeParse("dev-debian-01").success).toBe(true);
	});

	test("accepts 63 characters", () => {
		expect(ResourceName.safeParse("x".repeat(63)).success).toBe(true);
	});
});
