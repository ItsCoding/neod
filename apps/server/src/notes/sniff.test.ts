import { describe, expect, test } from "vitest";
import {
	cleanFileName,
	decodeNameHeader,
	downloadName,
	isUnsafeChar,
	SNIFF_BYTES,
	sniffFile,
} from "./sniff.js";

const bytes = (...b: number[]) => Buffer.from(b);
const pad = (head: Buffer, n = 32) =>
	Buffer.concat([head, Buffer.alloc(Math.max(0, n - head.length), 1)]);

describe("sniffFile", () => {
	test.each([
		[
			"png",
			pad(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
			"image/png",
			"png",
		],
		["jpeg", pad(bytes(0xff, 0xd8, 0xff, 0xe0)), "image/jpeg", "jpg"],
		["gif89", pad(Buffer.from("GIF89a")), "image/gif", "gif"],
		["gif87", pad(Buffer.from("GIF87a")), "image/gif", "gif"],
		[
			"webp",
			Buffer.concat([
				Buffer.from("RIFF"),
				bytes(1, 2, 3, 4),
				Buffer.from("WEBPVP8 "),
			]),
			"image/webp",
			"webp",
		],
		[
			"ico",
			Buffer.concat([bytes(0, 0, 1, 0, 1, 0), Buffer.alloc(40, 1)]),
			"image/x-icon",
			"ico",
		],
	])("%s is an inline image", (_name, head, mime, ext) => {
		expect(sniffFile(head, false)).toMatchObject({ mime, ext, inline: true });
	});

	test.each([
		["pdf", pad(Buffer.from("%PDF-1.7\n")), "application/pdf", "pdf"],
		[
			"mp4",
			Buffer.concat([
				bytes(0, 0, 0, 0x18),
				Buffer.from("ftypisom"),
				Buffer.alloc(16),
			]),
			"video/mp4",
			"mp4",
		],
		["webm", pad(bytes(0x1a, 0x45, 0xdf, 0xa3)), "video/webm", "webm"],
		["zip", pad(bytes(0x50, 0x4b, 0x03, 0x04)), "application/zip", "zip"],
	])("%s is accepted but never inline", (_name, head, mime, ext) => {
		expect(sniffFile(head, false)).toMatchObject({ mime, ext, inline: false });
	});

	test("plain text, with and without a BOM and with multi-byte characters", () => {
		expect(sniffFile(Buffer.from("hello\nworld\t€"), false)).toMatchObject({
			mime: "text/plain",
			ext: "txt",
			inline: false,
		});
		expect(sniffFile(Buffer.from("\ufeffhello"), false)?.mime).toBe(
			"text/plain",
		);
	});

	test("a multi-byte character cut by the end of the sample is fine when the sample is truncated", () => {
		const euro = Buffer.from("€");
		const cut = Buffer.concat([Buffer.from("abc"), euro.subarray(0, 2)]);
		expect(sniffFile(cut, true)?.mime).toBe("text/plain");
		expect(sniffFile(cut, false)).toBeNull();
	});

	test("SVG and HTML are accepted as downloads, stored with a harmless extension", () => {
		const svg = sniffFile(
			Buffer.from(
				'<?xml version="1.0"?>\n<!-- x -->\n<svg xmlns="http://www.w3.org/2000/svg"/>',
			),
			false,
		);
		expect(svg).toMatchObject({
			mime: "image/svg+xml",
			ext: "svg",
			storedExt: "txt",
			inline: false,
		});
		const html = sniffFile(
			Buffer.from("  <!DOCTYPE html><html><script>alert(1)</script>"),
			false,
		);
		expect(html).toMatchObject({
			mime: "text/html",
			ext: "html",
			storedExt: "txt",
			inline: false,
		});
		expect(
			sniffFile(Buffer.from("see <script>x</script> here"), false)?.mime,
		).toBe("text/html");
	});

	test.each([
		["empty", Buffer.alloc(0)],
		["an ELF binary", pad(bytes(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0))],
		["a Windows executable", pad(Buffer.from("MZ\x90\x00\x03\x00"))],
		["a shell script with a NUL", Buffer.from("#!/bin/sh\0\0rm")],
		["random binary", pad(bytes(0xde, 0xad, 0xbe, 0xef, 0x00))],
		["control characters", Buffer.from("abc\x07\x1bdef")],
		["a PNG signature cut short", bytes(0x89, 0x50, 0x4e, 0x47)],
		[
			"an ICO header without images",
			Buffer.concat([bytes(0, 0, 1, 0, 0, 0), Buffer.alloc(30, 1)]),
		],
		["ftyp too early", Buffer.concat([bytes(0, 0), Buffer.from("ftypisom")])],
		["an empty zip", pad(bytes(0x50, 0x4b, 0x05, 0x06))],
		["invalid UTF-8", Buffer.from([0xc3, 0x28, 0x61, 0x62])],
	])("refuses %s", (_name, head) => {
		expect(sniffFile(head, false)).toBeNull();
	});

	test("the sample size is what the upload buffers", () => {
		expect(SNIFF_BYTES).toBe(8192);
	});
});

describe("cleanFileName", () => {
	test.each([
		["photo.png", "photo.png"],
		["../../etc/passwd", "passwd"],
		["..\\..\\evil.exe", "evil.exe"],
		["C:\\Users\\a\\b.txt", "b.txt"],
		["a\u202Egnp.exe", "agnp.exe"],
		["a\u2066b\u2069.txt", "ab.txt"],
		["evil.png\u0000.exe", "evil.png.exe"],
		["a\nb\rc.txt", "abc.txt"],
		["a\tb.txt", "a b.txt"],
		["zero\u200bwidth\ufeff.txt", "zerowidth.txt"],
		[".hidden", "hidden"],
		["...", "file"],
		["", "file"],
		["  .  ", "file"],
		['a:b*c?d"e<f>g|h.txt', "a_b_c_d_e_f_g_h.txt"],
		["e\u0301.txt", "\u00e9.txt"],
		["CON.txt", "_CON.txt"],
		["trailing dot.", "trailing dot"],
		["  spaced   out  .txt", "spaced out .txt"],
	])("cleans %j to %j", (input, expected) => {
		expect(cleanFileName(input)).toBe(expected);
	});

	test("a long name is cut and keeps its extension", () => {
		const cleaned = cleanFileName(`${"x".repeat(300)}.png`);
		expect([...cleaned].length).toBeLessThanOrEqual(120);
		expect(cleaned.endsWith(".png")).toBe(true);
	});

	test("a long name with a very long extension is still cut", () => {
		expect(
			[...cleanFileName(`a.${"y".repeat(300)}`)].length,
		).toBeLessThanOrEqual(120);
	});

	test("the result never holds a separator, control or bidi character", () => {
		const hostile =
			"a/b\\c\u0000\u0007\u202a\u202e\u2028\u2029\u061c\u200e\u200f.txt";
		const cleaned = cleanFileName(hostile);
		expect(cleaned).toBe("c.txt");
		expect([...cleaned].some((c) => isUnsafeChar(c.codePointAt(0) ?? 0))).toBe(
			false,
		);
	});
});

describe("decodeNameHeader", () => {
	test("decodes a percent-encoded name and survives a broken one", () => {
		expect(decodeNameHeader("caf%C3%A9.png")).toBe("café.png");
		expect(decodeNameHeader("100%.png")).toBe("100%.png");
		expect(decodeNameHeader(undefined)).toBe("");
		expect(decodeNameHeader(["a", "b"])).toBe("");
	});
});

describe("downloadName", () => {
	test("keeps a matching extension and fixes a lying one", () => {
		expect(downloadName("report.pdf", "pdf")).toBe("report.pdf");
		expect(downloadName("Report.PDF", "pdf")).toBe("Report.PDF");
		expect(downloadName("photo.jpeg", "jpg")).toBe("photo.jpeg");
		expect(downloadName("setup.exe", "zip")).toBe("setup.exe.zip");
		expect(downloadName("noext", "zip")).toBe("noext.zip");
		expect(downloadName("evil.html", "txt")).toBe("evil.html.txt");
		expect(downloadName("notes.md", "txt")).toBe("notes.md");
		expect(downloadName("x.svg", "svg")).toBe("x.svg");
	});
});
