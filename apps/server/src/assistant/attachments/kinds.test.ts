import { describe, expect, test } from "vitest";
import { testPng } from "../../../../../tests/support/png.js";
import {
	ATTACH,
	isPicture,
	kindOfMedia,
	MEDIA,
	safeName,
	sniff,
} from "./kinds.js";
import { tagFor } from "./model.js";

describe("sniff", () => {
	test("what a file is comes from its bytes", () => {
		expect(sniff(testPng(2, 2))).toBe("png");
		expect(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe("jpeg");
		expect(sniff(Buffer.from("GIF89a....."))).toBe("gif");
		expect(sniff(Buffer.from("GIF87a....."))).toBe("gif");
		expect(
			sniff(
				Buffer.concat([
					Buffer.from("RIFF"),
					Buffer.alloc(4),
					Buffer.from("WEBPVP8 "),
				]),
			),
		).toBe("webp");
		expect(sniff(Buffer.from("RIFF\0\0\0\0WAVEfmt "))).toBeUndefined();
		expect(sniff(Buffer.from("%PDF-1.7\n"))).toBe("pdf");
		expect(sniff(Buffer.from("héllo\twörld\r\nline\n"))).toBe("text");
	});

	test("binary data, NUL bytes, invalid UTF-8, mostly control characters and nothing are not text", () => {
		expect(sniff(Buffer.alloc(0))).toBeUndefined();
		expect(sniff(Buffer.from([0x68, 0x00, 0x69]))).toBeUndefined();
		expect(sniff(Buffer.from([0xc3, 0x28]))).toBeUndefined();
		expect(sniff(Buffer.from("\u0001\u0002\u0003\u0004abc"))).toBeUndefined();
	});

	test("a script is text, and a picture stays a picture whatever its name", () => {
		expect(sniff(Buffer.from("<script>alert(1)</script>"))).toBe("text");
		expect(sniff(testPng(1, 1))).toBe("png");
	});
});

describe("kinds", () => {
	test("pictures are the four image kinds; the stored type maps back", () => {
		for (const kind of ["png", "jpeg", "gif", "webp"] as const)
			expect(isPicture(kind)).toBe(true);
		expect(isPicture("pdf")).toBe(false);
		expect(isPicture("text")).toBe(false);
		expect(kindOfMedia(MEDIA.text)).toBe("text");
		expect(kindOfMedia("image/png")).toBe("png");
		expect(kindOfMedia("application/x-msdownload")).toBeUndefined();
	});

	test("the limits are the original ones, except the picture count, which is kept at the request bound", () => {
		expect(ATTACH).toMatchObject({
			perMessage: 5,
			imageBytes: 2 * 1024 * 1024,
			fileBytes: 10 * 1024 * 1024,
			chatImageBytes: 16 * 1024 * 1024,
			chatPictures: 80,
			textChars: 100_000,
		});
	});
});

describe("safeName", () => {
	test("the last path part, without invisible or direction marks, at most 120 characters", () => {
		expect(safeName("../../etc/passwd")).toBe("passwd");
		expect(safeName("folder\\sub\\a.txt")).toBe("a.txt");
		expect(safeName("a‮g\u0000p.txt")).toBe("agp.txt");
		expect(safeName("..")).toBe("file");
		expect(safeName("   ")).toBe("file");
		expect(safeName("x".repeat(300))).toHaveLength(120);
		expect(safeName("dir/")).toBe("file");
	});
});

describe("tagFor", () => {
	test("the tag is the same for a file every time and never occurs in its text", () => {
		const first = tagFor("id-1", "plain");
		expect(tagFor("id-1", "plain")).toBe(first);
		expect(first).toMatch(/^[0-9a-f]{8}$/);
		const text = `has ${first} in it`;
		const other = tagFor("id-1", text);
		expect(other).not.toBe(first);
		expect(text.includes(other)).toBe(false);
	});
});
