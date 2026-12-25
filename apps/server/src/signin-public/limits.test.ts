import { afterEach, expect, test, vi } from "vitest";
import { Counter } from "./limits.js";

afterEach(() => {
	vi.useRealTimers();
});

test("a window begun while the clock was ahead is over once the clock is right", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const right = Date.now();
	const tries = new Counter(1, 60_000);
	vi.setSystemTime(right + 86_400_000);
	tries.count("203.0.113.7");
	expect(tries.spent("203.0.113.7")).toBe(true);
	vi.setSystemTime(right);
	expect(tries.spent("203.0.113.7")).toBe(false);
});
