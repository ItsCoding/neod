import { describe, expect, it } from "vitest";
import { autoName, nameError } from "./names";

describe("nameError", () => {
	it("accepts a name of 1 to 60 characters", () => {
		expect(nameError("htop")).toBeUndefined();
		expect(nameError("x".repeat(60))).toBeUndefined();
	});

	it("says why a name is refused", () => {
		expect(nameError("")).toBe("Give the session a name.");
		expect(nameError("x".repeat(61))).toBe("Use at most 60 characters.");
		expect(nameError("a\tb")).toBe(
			"Names cannot contain control characters, such as tabs or line breaks.",
		);
	});
});

describe("autoName", () => {
	it("is the target's label, then counts up to the first free name", () => {
		expect(autoName("Host shell", [])).toBe("Host shell");
		expect(autoName("Host shell", ["Host shell"])).toBe("Host shell 2");
		expect(autoName("web-02", ["web-02", "web-02 3"])).toBe("web-02 2");
		expect(autoName("web-02", ["web-02", "web-02 2"])).toBe("web-02 3");
	});

	it("never exceeds 60 characters", () => {
		const long = "a".repeat(80);
		const first = autoName(long, []);
		expect(first).toBe("a".repeat(60));
		const second = autoName(long, [first]);
		expect(second).toBe(`${"a".repeat(58)} 2`);
		expect(nameError(second)).toBeUndefined();
	});

	it("has a name for a target without a label", () => {
		expect(autoName("  ", [])).toBe("Session");
	});
});
