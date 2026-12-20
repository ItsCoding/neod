import { describe, expect, test } from "vitest";
import { escapeXml } from "./escape.js";

describe("escapeXml", () => {
	test("the five entities", () => {
		expect(escapeXml(`& < > " '`)).toBe("&amp; &lt; &gt; &quot; &apos;");
	});

	test("ordinary text, unicode and whitespace pass through", () => {
		expect(escapeXml("ünï ☃ 😀\n\t x")).toBe("ünï ☃ 😀\n\t x");
		expect(escapeXml("")).toBe("");
	});

	test("an ampersand is escaped once", () => {
		expect(escapeXml("&amp;")).toBe("&amp;amp;");
	});

	test.each([
		"\u0001",
		"a\u0000b",
		"\u0008",
		"\u000B",
		"\u000C",
		"\u001F",
		"￾",
		"￿",
		"\uD800",
		"a\uDC00",
	])("a character that is not valid in XML 1.0 is refused: %j", (text) => {
		expect(() => escapeXml(text)).toThrowError(
			expect.objectContaining({ code: "INVALID" }),
		);
	});
});
