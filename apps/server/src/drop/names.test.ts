import { describe, expect, test } from "vitest";
import { DropError } from "./errors.js";
import { normaliseName, normaliseRelPath, sanitiseName } from "./names.js";

describe("normaliseName", () => {
	test.each([
		["report.pdf"],
		["my file (1).txt"],
		["Überraschung.txt"],
		["日本語のファイル.md"],
		["a.b.c"],
		[".hidden"],
		["emoji 😀.png"],
		["CONSOLE.txt"],
		["comet"],
		["x".repeat(255)],
	])("accepts %s", (name) => {
		expect(normaliseName(name)).toBe(name.normalize("NFC"));
	});

	test.each([
		["empty", ""],
		["a dot", "."],
		["dot dot", ".."],
		["a slash", "a/b"],
		["an absolute path", "/etc/passwd"],
		["a backslash", "a\\b"],
		["a NUL", "a\u0000b"],
		["a newline", "a\nb"],
		["a DEL", "a\u007fb"],
		["a C1 control", "a\u0085b"],
		["a segment over 255 bytes", "x".repeat(256)],
		["a segment over 255 bytes in UTF-8", "é".repeat(128)],
		["a Windows device", "CON"],
		["a Windows device in lower case", "nul"],
		["a device with an extension", "com1.txt"],
		["LPT9", "LPT9"],
		["a trailing dot", "file."],
		["a trailing space", "file "],
		["three dots", "..."],
	])("refuses %s", (_what, name) => {
		expect(() => normaliseName(name)).toThrow(DropError);
		try {
			normaliseName(name);
		} catch (error) {
			expect((error as DropError).reason).toBe("bad-input");
			expect((error as DropError).code).toBe("INVALID");
		}
	});

	test("applies NFC: a decomposed name equals the composed one", () => {
		const decomposed = "ü.txt";
		const composed = "ü.txt";
		expect(normaliseName(decomposed)).toBe(composed);
		expect(normaliseName(decomposed)).toBe(normaliseName(composed));
	});
});

describe("normaliseRelPath", () => {
	test("accepts a nested path and keeps it", () => {
		expect(normaliseRelPath("photos/2026/a b.jpg")).toBe("photos/2026/a b.jpg");
		expect(normaliseRelPath("single.txt")).toBe("single.txt");
	});

	test("applies NFC to every segment", () => {
		expect(normaliseRelPath("ü/ö.txt")).toBe("ü/ö.txt");
	});

	test.each([
		["empty", ""],
		["a leading slash", "/a/b"],
		["a trailing slash", "a/b/"],
		["an empty segment", "a//b"],
		["a dot segment", "a/./b"],
		["a dot dot segment", "a/../b"],
		["a leading dot dot", "../x"],
		["a backslash", "a\\b"],
		["a control character", "a/b\u0001"],
		["a Windows device segment", "a/NUL/b"],
		["a segment ending in a dot", "a/b./c"],
		["a segment ending in a space", "a/b /c"],
		["a long segment", `a/${"x".repeat(256)}`],
	])("refuses %s", (_what, path) => {
		expect(() => normaliseRelPath(path)).toThrow(DropError);
	});

	test("allows 32 segments and refuses 33", () => {
		const ok = Array.from({ length: 32 }, (_, i) => `d${i}`).join("/");
		expect(normaliseRelPath(ok)).toBe(ok);
		expect(() => normaliseRelPath(`${ok}/more`)).toThrow(/too deep/);
	});
});

describe("characters that turn the reading direction", () => {
	const [rlo, rlm] = [0x202e, 0x200f].map((c) => String.fromCodePoint(c));

	test("become a mark that is seen, in a name and in a path", () => {
		expect(normaliseName(`holiday${rlo}gpj.exe`)).toBe("holiday\ufffdgpj.exe");
		expect(sanitiseName(`a${rlm}.txt`)).toBe("a\ufffd.txt");
		expect(normaliseRelPath(`x${rlo}/y${rlm}.txt`)).toBe("x\ufffd/y\ufffd.txt");
	});
});
