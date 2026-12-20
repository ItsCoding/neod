import { describe, expect, it } from "vitest";
import { compareVersions, newerThanTested } from "./versions.js";

describe("versions", () => {
	it("compares dotted versions numerically", () => {
		expect(compareVersions("2.1.350", "2.1.349")).toBe(1);
		expect(compareVersions("2.1.9", "2.1.10")).toBe(-1);
		expect(compareVersions("2.1", "2.1.0")).toBe(0);
		expect(compareVersions("2.x.1", "2.0.1")).toBe(0);
	});

	it("is newer than tested only above 2.1.353", () => {
		expect(newerThanTested("2.1.353")).toBe(false);
		expect(newerThanTested("2.1.349")).toBe(false);
		expect(newerThanTested("2.1.348")).toBe(false);
		expect(newerThanTested("1.0.98")).toBe(false);
		expect(newerThanTested("2.1.354")).toBe(true);
		expect(newerThanTested("2.2.0")).toBe(true);
		expect(newerThanTested(undefined)).toBe(false);
		expect(newerThanTested("weird")).toBe(false);
		expect(newerThanTested("3.0.0-beta")).toBe(false);
	});
});
