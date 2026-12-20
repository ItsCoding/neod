import { beforeEach, describe, expect, it } from "vitest";
import { ARM_MS, ArmRegistry } from "./arm.js";

let now: number;
let arms: ArmRegistry;
beforeEach(() => {
	now = 5_000_000;
	arms = new ArmRegistry(() => now);
});

describe("ArmRegistry", () => {
	it("arm runs out after 10 minutes", () => {
		expect(ARM_MS).toBe(600_000);
		expect(arms.arm("login1", "abcdefghij")).toBe(now + 600_000);
		now += 599_999;
		expect(arms.armedUntil("login1", "abcdefghij")).not.toBeNull();
		now += 2;
		expect(arms.armedUntil("login1", "abcdefghij")).toBeNull();
	});

	it("an arm is this sign-in's and this session's only", () => {
		arms.arm("login1", "abcdefghij");
		expect(arms.armedUntil("login2", "abcdefghij")).toBeNull();
		expect(arms.armedUntil("login1", "klmnopqrst")).toBeNull();
	});

	it("arming again extends, disarm ends it at once", () => {
		const first = arms.arm("login1", "abcdefghij");
		now += 300_000;
		const second = arms.arm("login1", "abcdefghij");
		expect(second).toBeGreaterThan(first);
		expect(arms.armedUntil("login1", "abcdefghij")).toBe(second);
		arms.disarm("login1", "abcdefghij");
		expect(arms.armedUntil("login1", "abcdefghij")).toBeNull();
	});
});
