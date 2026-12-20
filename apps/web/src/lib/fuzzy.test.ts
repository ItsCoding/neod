import { describe, expect, it } from "vitest";
import { fuzzy } from "@/lib/fuzzy";

describe("fuzzy", () => {
	it("returns the matched indexes of a substring", () => {
		expect(fuzzy("chi", "Machines")?.idx).toEqual([2, 3, 4]);
	});

	it("matches a subsequence and rejects text missing a letter", () => {
		expect(fuzzy("mcn", "Machines")?.idx).toEqual([0, 2, 5]);
		expect(fuzzy("xyz", "Machines")).toBeNull();
	});

	it("ranks a prefix above a later substring", () => {
		const prefix = fuzzy("ter", "Terminal")?.score ?? 0;
		const inner = fuzzy("ter", "Host terminal")?.score ?? 0;
		expect(prefix).toBeGreaterThan(inner);
	});
});
