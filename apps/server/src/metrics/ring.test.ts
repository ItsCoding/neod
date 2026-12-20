import { describe, expect, test } from "vitest";
import { RingBuffer } from "./ring.js";

describe("RingBuffer", () => {
	test("keeps exactly the N newest items, oldest first", () => {
		const ring = new RingBuffer<number>(3);
		for (let value = 1; value <= 10; value++) ring.push(value);
		expect(ring.toArray()).toEqual([8, 9, 10]);
		expect(ring.size).toBe(3);
	});

	test("holds fewer than N items until it is full", () => {
		const ring = new RingBuffer<string>(3);
		ring.push("a");
		ring.push("b");
		expect(ring.toArray()).toEqual(["a", "b"]);
	});

	test("rejects a capacity that is not a positive integer", () => {
		expect(() => new RingBuffer(0)).toThrow(RangeError);
		expect(() => new RingBuffer(1.5)).toThrow(RangeError);
	});
});
