import { describe, expect, it } from "vitest";
import { clock } from "./format";

describe("clock", () => {
	const at = new Date(2026, 11, 14, 17, 30).getTime();

	it("is the time within a day", () => {
		expect(clock(at)).toMatch(/5:30|17:30/);
		expect(clock(at)).not.toMatch(/Dec/);
	});

	it("adds the day, not the year, for the axis of a week or a month", () => {
		const text = clock(at, undefined, true);
		expect(text).toMatch(/14/);
		expect(text).toMatch(/5:30|17:30/);
		expect(text).not.toMatch(/2026/);
	});
});
