import { describe, expect, test } from "vitest";
import { RateLimiter } from "./ratelimit.js";

describe("RateLimiter", () => {
	test("blocks after max failures inside the window and not after it", () => {
		const limiter = new RateLimiter(2, 1000);
		limiter.fail("a", 0);
		expect(limiter.blocked("a", 1)).toBe(false);
		limiter.fail("a", 1);
		expect(limiter.blocked("a", 2)).toBe(true);
		expect(limiter.blocked("a", 1000)).toBe(false);
	});

	test("take counts an attempt before it is checked, and says which one it is; a full key counts nothing", () => {
		const limiter = new RateLimiter(3, 1000);
		expect([1, 2, 3].map(() => limiter.take("a", 0))).toEqual([1, 2, 3]);
		expect(limiter.take("a", 1)).toBe(0);
		expect(limiter.take("b", 1)).toBe(1);
		// the window passes
		expect(limiter.take("a", 1000)).toBe(1);
	});

	test("refund takes back one counted attempt and touches no other key", () => {
		const limiter = new RateLimiter(2, 1000);
		limiter.take("a", 0);
		limiter.take("a", 0);
		limiter.take("b", 0);
		limiter.refund("a");
		expect(limiter.take("a", 1)).toBe(2);
		expect(limiter.take("b", 1)).toBe(2);
		limiter.refund("nobody");
		limiter.refund("b");
		limiter.refund("b");
		expect(limiter.size).toBe(1);
	});

	test("keys that expired are pruned even if never checked again", () => {
		const limiter = new RateLimiter(5, 1000);
		for (let i = 0; i < 100; i++) limiter.fail(`ip-${i}`, 0);
		expect(limiter.size).toBe(100);
		limiter.fail("fresh", 5000);
		expect(limiter.size).toBe(1);
	});
});
