import { describe, expect, test } from "vitest";
import { normaliseName, sanitiseName } from "./names.js";

describe("sanitiseName", () => {
	test.each([
		["IMG_1234.HEIC", "IMG_1234.HEIC"],
		["a/b/c.txt", "c.txt"],
		["C:\\Users\\me\\doc.pdf", "doc.pdf"],
		["../../etc/passwd", "passwd"],
		["", "file"],
		["..", "file"],
		["trailing dots...", "trailing dots"],
		["CON", "_CON"],
		["nul.txt", "_nul.txt"],
		["tab\tand\u0000nul", "tabandnul"],
		["u\u0308.txt", "\u00fc.txt"],
	])("%j becomes %j", (raw, expected) => {
		expect(sanitiseName(raw)).toBe(expected);
		expect(normaliseName(sanitiseName(raw))).toBe(expected);
	});

	test("cuts a long name at 255 bytes without splitting a character, and the result is accepted", () => {
		const long = `${"é".repeat(200)}.txt`;
		const out = sanitiseName(long);
		expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(255);
		expect(normaliseName(out)).toBe(out);
		expect(out).not.toContain("\ufffd");
	});

	test("never throws, whatever it is given", () => {
		for (const raw of [
			"\\",
			"/",
			" ",
			"\n",
			"\u202e",
			"a".repeat(10_000),
			"\ud800",
		]) {
			expect(() => normaliseName(sanitiseName(raw))).not.toThrow();
		}
	});
});
