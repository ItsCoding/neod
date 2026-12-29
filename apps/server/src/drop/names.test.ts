import { describe, expect, test, vi } from "vitest";
import { DropError } from "./errors.js";
import {
	freeName,
	normaliseName,
	normaliseRelPath,
	sanitiseName,
	takenNames,
} from "./names.js";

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

describe("freeName", () => {
	test("a name that is taken gets a number before its ending; case and spelling do not make a new name", () => {
		const taken = takenNames();
		expect(
			["a.jpg", "A.JPG", "a.jpg", "notes", "notes", ".env", ".env"].map((n) =>
				freeName(n, taken),
			),
		).toEqual([
			"a.jpg",
			"A (2).JPG",
			"a (3).jpg",
			"notes",
			"notes (2)",
			".env",
			".env (2)",
		]);
		expect(freeName("\u00e9.txt", taken)).toBe("\u00e9.txt");
		expect(freeName("e\u0301.txt", taken)).toBe("e\u0301 (2).txt");
	});

	test("a name that looks numbered already is not given twice", () => {
		const taken = takenNames();
		expect(
			["a (2).jpg", "a.jpg", "a.jpg", "a.jpg", "a (2).jpg"].map((n) =>
				freeName(n, taken),
			),
		).toEqual([
			"a (2).jpg",
			"a.jpg",
			"a (3).jpg",
			"a (4).jpg",
			"a (2) (2).jpg",
		]);
	});

	test("thousands of files of one name are not counted from the start each time", () => {
		const taken = takenNames();
		const looks = vi.spyOn(taken.names, "has");
		for (let i = 0; i < 5000; i++) freeName("image.jpg", taken);
		expect(taken.names.size).toBe(5000);
		expect(looks.mock.calls.length).toBeLessThan(5000 * 3);
	});

	test("the number still fits into 255 bytes", () => {
		const taken = takenNames();
		const long = `${"\u00e9".repeat(125)}.jpg`;
		expect(freeName(long, taken)).toBe(long);
		const second = freeName(long, taken);
		expect(Buffer.byteLength(second)).toBeLessThanOrEqual(255);
		expect(second).toMatch(/ \(2\)\.jpg$/);
	});
});
