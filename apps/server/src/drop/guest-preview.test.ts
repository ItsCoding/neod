import { describe, expect, test } from "vitest";
import {
	guestPreview,
	PREVIEW_IMAGE_MAX_BYTES,
	rangeWithin,
} from "./guest-preview.js";

const ftyp = (brand: string) =>
	Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`)]);
const typeOf = (head: Buffer, size = 1000) =>
	guestPreview(head, size)?.contentType;

describe("what a guest's page shows", () => {
	test("pictures and videos browsers can draw, by their first bytes", () => {
		expect(
			[
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]),
				Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
				Buffer.from("GIF89a..."),
				Buffer.from("RIFF1234WEBPVP8 "),
				ftyp("isom"),
				ftyp("mp42"),
				Buffer.concat([
					Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
					Buffer.from("webm"),
				]),
			].map((head) => typeOf(head)),
		).toEqual([
			"image/png",
			"image/jpeg",
			"image/gif",
			"image/webp",
			"video/mp4",
			"video/mp4",
			"video/webm",
		]);
	});

	test("nothing that may hold a script, and nothing browsers do not draw", () => {
		for (const head of [
			Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'),
			Buffer.from('<?xml version="1.0"?><svg>'),
			Buffer.from("<!doctype html><script>"),
			Buffer.from("%PDF-1.7"),
			ftyp("heic"),
			ftyp("avif"),
			ftyp("qt  "),
			Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x82, 0x88, 0x6d, 0x61, 0x74]),
			Buffer.from("RIFF1234WAVE"),
			Buffer.from("GIF"),
			Buffer.alloc(0),
		])
			expect(typeOf(head)).toBeUndefined();
	});

	test("a very large picture has the button only; a video of any size is shown", () => {
		const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
		expect(typeOf(jpeg, PREVIEW_IMAGE_MAX_BYTES)).toBe("image/jpeg");
		expect(typeOf(jpeg, PREVIEW_IMAGE_MAX_BYTES + 1)).toBeUndefined();
		expect(typeOf(ftyp("isom"), 5e9)).toBe("video/mp4");
	});
});

describe("one range of a file", () => {
	test("is cut to the file, counts from the end, or lies outside it", () => {
		expect(rangeWithin(null, 10)).toBeUndefined();
		expect(rangeWithin({ start: 0, end: 1 }, 10)).toEqual({ start: 0, end: 1 });
		expect(rangeWithin({ start: 4, end: null }, 10)).toEqual({
			start: 4,
			end: 9,
		});
		expect(rangeWithin({ start: 4, end: 99 }, 10)).toEqual({
			start: 4,
			end: 9,
		});
		expect(rangeWithin({ last: 3 }, 10)).toEqual({ start: 7, end: 9 });
		expect(rangeWithin({ last: 30 }, 10)).toEqual({ start: 0, end: 9 });
		for (const range of [{ start: 10, end: null }, { last: 0 }])
			expect(rangeWithin(range, 10)).toBeNull();
		expect(rangeWithin({ last: 1 }, 0)).toBeNull();
	});
});
