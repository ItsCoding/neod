import { expect, test } from "vitest";
import { stillRuns } from "./time-limit.js";

test("a limit runs for its span and no longer, also when the clock was ahead when it was set", () => {
	expect(stillRuns(1000, 0, 1000)).toBe(true);
	expect(stillRuns(1000, 999, 1000)).toBe(true);
	expect(stillRuns(1000, 1000, 1000)).toBe(false);
	expect(stillRuns(1000, -1, 1000)).toBe(false);
});
