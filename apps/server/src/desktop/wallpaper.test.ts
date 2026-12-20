import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WALLPAPER } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	canvasJpeg,
	chromeCanvasJpeg,
	dht,
	dqt,
	EOI,
	iccSegment,
	jfif,
	markersOf,
	SOI,
	scanData,
	segment,
	sof,
	sos,
	webkitCanvasJpeg,
} from "./jpeg-fixture.js";
import {
	cleanWallpaperJpeg,
	inspectWallpaper,
	inspectWallpaperJpeg,
	inspectWebp,
	WallpaperError,
	WallpaperStore,
} from "./wallpaper.js";
import {
	chunk,
	riff,
	vp8lPayload,
	vp8Payload,
	vp8xPayload,
	webpLossless,
	webpLossy,
	webpWithAlpha,
} from "./webp-fixture.js";

const refused = (buf: Buffer, status = 400) => {
	try {
		inspectWebp(buf);
	} catch (error) {
		expect(error).toBeInstanceOf(WallpaperError);
		expect((error as WallpaperError).status).toBe(status);
		return;
	}
	throw new Error("the picture was accepted");
};

describe("inspectWebp", () => {
	test("accepts a lossless, a lossy and an extended picture and reports the size", () => {
		expect(inspectWebp(webpLossless(64, 48))).toEqual({
			width: 64,
			height: 48,
		});
		expect(inspectWebp(webpLossy(1920, 1080))).toEqual({
			width: 1920,
			height: 1080,
		});
		expect(inspectWebp(webpWithAlpha(100, 50))).toEqual({
			width: 100,
			height: 50,
		});
		expect(inspectWebp(webpLossless(3840, 3840))).toEqual({
			width: 3840,
			height: 3840,
		});
	});

	test("an ICC profile chunk after the VP8X header is allowed", () => {
		inspectWebp(
			riff(
				chunk("VP8X", vp8xPayload(8, 8, 0x20)),
				chunk("ICCP", Buffer.alloc(30, 1)),
				chunk("VP8L", vp8lPayload(8, 8)),
			),
		);
	});

	test("an ICC profile is one small chunk, before the picture, announced by the header flag (R3 m2)", () => {
		const head = (flags: number) => chunk("VP8X", vp8xPayload(8, 8, flags));
		const picture = chunk("VP8L", vp8lPayload(8, 8));
		const icc = (bytes: number) => chunk("ICCP", Buffer.alloc(bytes, 1));
		// the largest profile that is accepted
		inspectWebp(riff(head(0x20), icc(16 * 1024), picture));
		// after the picture, several, over the cap, or without / against the flag
		refused(riff(head(0x20), picture, icc(30)));
		refused(riff(head(0x20), icc(30), icc(30), picture));
		refused(riff(head(0x20), icc(16 * 1024 + 2), picture));
		refused(riff(head(0), icc(30), picture));
		refused(riff(head(0x20), picture));
		// after the alpha plane
		refused(
			riff(
				head(0x30),
				chunk("ALPH", Buffer.alloc(9, 1)),
				icc(30),
				chunk("VP8 ", vp8Payload(8, 8)),
			),
		);
		// a profile and an alpha plane together, in the order of the specification, are fine
		inspectWebp(
			riff(
				head(0x30),
				icc(30),
				chunk("ALPH", Buffer.alloc(9, 1)),
				chunk("VP8 ", vp8Payload(8, 8)),
			),
		);
	});

	test("an alpha plane belongs to a lossy picture and to a header that announces it (R3 m2)", () => {
		const head = (flags: number) => chunk("VP8X", vp8xPayload(8, 8, flags));
		// ALPH with a lossless picture
		refused(
			riff(
				head(0x10),
				chunk("ALPH", Buffer.alloc(9, 1)),
				chunk("VP8L", vp8lPayload(8, 8)),
			),
		);
		// ALPH although the header says there is no alpha
		refused(
			riff(
				head(0),
				chunk("ALPH", Buffer.alloc(9, 1)),
				chunk("VP8 ", vp8Payload(8, 8)),
			),
		);
		// two alpha planes, or one after the picture
		refused(
			riff(
				head(0x10),
				chunk("ALPH", Buffer.alloc(9, 1)),
				chunk("ALPH", Buffer.alloc(9, 1)),
				chunk("VP8 ", vp8Payload(8, 8)),
			),
		);
		refused(
			riff(
				head(0x10),
				chunk("VP8 ", vp8Payload(8, 8)),
				chunk("ALPH", Buffer.alloc(9, 1)),
			),
		);
		// a lossless picture with the alpha flag alone is how encoders write transparency
		inspectWebp(riff(head(0x10), chunk("VP8L", vp8lPayload(8, 8))));
	});

	test("refuses things that are not a WebP file, whatever they are called", () => {
		refused(Buffer.alloc(0));
		refused(Buffer.from("hello"));
		// a PNG, a JPEG, a GIF, a PDF
		refused(
			Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				Buffer.alloc(40),
			]),
		);
		refused(
			Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]),
		);
		refused(Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;"));
		refused(Buffer.from("%PDF-1.7\n".padEnd(64, " ")));
		// a RIFF that is a WAVE
		const wave = webpLossless();
		wave.write("WAVE", 8, "latin1");
		refused(wave);
	});

	test("refuses SVG and HTML, also with a WebP-looking head", () => {
		refused(
			Buffer.from(
				'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
			),
		);
		refused(Buffer.from("<!doctype html><script>alert(1)</script>"));
		refused(Buffer.from("RIFF<svg onload=alert(1)>WEBP"));
	});

	test("refuses bytes appended after the RIFF (a polyglot), and a RIFF length that lies", () => {
		const good = webpLossless();
		refused(Buffer.concat([good, Buffer.from("<script>alert(1)</script>")]));
		refused(Buffer.concat([good, Buffer.from([0, 0])]));
		const short = Buffer.from(good);
		short.writeUInt32LE(good.length - 8 - 2, 4);
		refused(short);
		const long = Buffer.from(good);
		long.writeUInt32LE(good.length, 4);
		refused(long);
		// truncated
		refused(good.subarray(0, good.length - 4));
		refused(good.subarray(0, 14));
	});

	test("refuses EXIF and XMP chunks and the flags that announce them", () => {
		const withExif = riff(
			chunk("VP8X", vp8xPayload(8, 8, 0x08)),
			chunk("VP8L", vp8lPayload(8, 8)),
			chunk("EXIF", Buffer.from("Exif\0\0GPS 52.5N 13.4E")),
		);
		refused(withExif);
		const withXmp = riff(
			chunk("VP8X", vp8xPayload(8, 8, 0x04)),
			chunk("VP8L", vp8lPayload(8, 8)),
			chunk("XMP ", Buffer.from("<x:xmpmeta/>")),
		);
		refused(withXmp);
		// the chunk without the flag is refused too: the allow-list decides, not the flags
		refused(
			riff(
				chunk("VP8X", vp8xPayload(8, 8, 0)),
				chunk("VP8L", vp8lPayload(8, 8)),
				chunk("EXIF", Buffer.from("x")),
			),
		);
		// the flag without a chunk
		refused(
			riff(
				chunk("VP8X", vp8xPayload(8, 8, 0x08)),
				chunk("VP8L", vp8lPayload(8, 8)),
			),
		);
	});

	test("refuses animation and unknown chunks", () => {
		refused(
			riff(
				chunk("VP8X", vp8xPayload(8, 8, 0x02)),
				chunk("ANIM", Buffer.alloc(6)),
				chunk("ANMF", Buffer.alloc(30)),
			),
		);
		refused(
			riff(chunk("VP8L", vp8lPayload(8, 8)), chunk("JUNK", Buffer.alloc(4))),
		);
		refused(
			riff(chunk("JUNK", Buffer.alloc(4)), chunk("VP8L", vp8lPayload(8, 8))),
		);
	});

	test("refuses a missing, a doubled or a misplaced picture chunk", () => {
		refused(riff());
		refused(riff(chunk("VP8X", vp8xPayload(8, 8))));
		refused(
			riff(chunk("VP8L", vp8lPayload(8, 8)), chunk("VP8L", vp8lPayload(8, 8))),
		);
		refused(
			riff(chunk("VP8L", vp8lPayload(8, 8)), chunk("VP8X", vp8xPayload(8, 8))),
		);
		// alpha or colour profile without the extended header
		refused(
			riff(chunk("ALPH", Buffer.alloc(4)), chunk("VP8 ", vp8Payload(8, 8))),
		);
		refused(
			riff(chunk("ICCP", Buffer.alloc(4)), chunk("VP8L", vp8lPayload(8, 8))),
		);
		// a chunk that claims more bytes than the file has
		const lie = riff(chunk("VP8L", vp8lPayload(8, 8)));
		lie.writeUInt32LE(0x7fffff00, 16);
		refused(lie);
	});

	test("refuses pictures whose headers are broken", () => {
		// lossy without the start code, or not a key frame
		const noStart = vp8Payload(8, 8);
		noStart.writeUInt8(0, 3);
		refused(riff(chunk("VP8 ", noStart)));
		const interFrame = vp8Payload(8, 8);
		interFrame.writeUInt8(0x11, 0);
		refused(riff(chunk("VP8 ", interFrame)));
		// lossless without its signature, with a version other than 0, too short
		const noSig = vp8lPayload(8, 8);
		noSig.writeUInt8(0x2e, 0);
		refused(riff(chunk("VP8L", noSig)));
		const version = vp8lPayload(8, 8);
		version.writeUInt32LE((version.readUInt32LE(1) | (1 << 29)) >>> 0, 1);
		refused(riff(chunk("VP8L", version)));
		refused(riff(chunk("VP8L", Buffer.from([0x2f, 0, 0]))));
		refused(riff(chunk("VP8 ", Buffer.alloc(4))));
		// a VP8X canvas that disagrees with the picture
		refused(
			riff(chunk("VP8X", vp8xPayload(9, 8)), chunk("VP8L", vp8lPayload(8, 8))),
		);
		// a VP8X header of the wrong size
		refused(
			riff(chunk("VP8X", Buffer.alloc(12)), chunk("VP8L", vp8lPayload(8, 8))),
		);
		// zero size lossy picture
		refused(riff(chunk("VP8 ", vp8Payload(0, 8))));
	});

	test("refuses a picture over 3840 pixels on either side", () => {
		refused(webpLossless(3841, 100));
		refused(webpLossless(100, 3841));
		refused(webpLossy(3841, 3841));
		refused(
			riff(
				chunk("VP8X", vp8xPayload(16000, 16000)),
				chunk("VP8L", vp8lPayload(16000, 16000)),
			),
		);
	});

	test("refuses a file over the byte cap with 413, before it looks inside", () => {
		refused(Buffer.alloc(WALLPAPER.MAX_BYTES + 1), 413);
	});
});

const refusedJpeg = (buf: Buffer, status = 400) => {
	try {
		inspectWallpaperJpeg(buf);
	} catch (error) {
		expect(error).toBeInstanceOf(WallpaperError);
		expect((error as WallpaperError).status).toBe(status);
		return;
	}
	throw new Error("the picture was accepted");
};

/** The segments of a stored picture: the one JFIF stamp (ours), tables, frame, Huffman tables, scan, end. */
const CLEAN = [0xe0, 0xdb, 0xc0, 0xc4, 0xda, 0xd9];

describe("inspectWallpaperJpeg", () => {
	test("accepts a canvas-style JPEG, with or without the JFIF stamp, and reports the size", () => {
		expect(inspectWallpaperJpeg(canvasJpeg(64, 48))).toEqual({
			width: 64,
			height: 48,
		});
		expect(inspectWallpaperJpeg(canvasJpeg(3840, 2160))).toEqual({
			width: 3840,
			height: 2160,
		});
		expect(inspectWallpaperJpeg(canvasJpeg(8, 8, { jfif: false }))).toEqual({
			width: 8,
			height: 8,
		});
	});

	test("accepts progressive frames with several scans, a restart interval and a second table set", () => {
		const progressive = Buffer.concat([
			SOI,
			jfif(),
			dqt(),
			sof(100, 50, 0xc2),
			dht(),
			sos(),
			scanData(),
			dht(5),
			segment(0xdd, Buffer.from([0, 4])),
			sos(),
			scanData(),
			EOI,
		]);
		expect(inspectWallpaperJpeg(progressive)).toEqual({
			width: 100,
			height: 50,
		});
	});

	test("inspectWallpaper tells the format from the first bytes", () => {
		expect(inspectWallpaper(canvasJpeg(5, 6))).toEqual({
			kind: "jpeg",
			bytes: canvasJpeg(5, 6),
			width: 5,
			height: 6,
		});
		// a WebP is stored exactly as it came
		expect(inspectWallpaper(webpLossless(5, 6))).toEqual({
			kind: "webp",
			bytes: webpLossless(5, 6),
			width: 5,
			height: 6,
		});
	});

	test("refuses bytes appended after the end marker (a polyglot), also a single one", () => {
		refusedJpeg(canvasJpeg(64, 48, { trailing: Buffer.from("<script>") }));
		refusedJpeg(canvasJpeg(64, 48, { trailing: Buffer.from([0]) }));
		refusedJpeg(canvasJpeg(64, 48, { trailing: EOI }));
		refusedJpeg(canvasJpeg(64, 48, { trailing: canvasJpeg(8, 8) }));
	});

	test("drops Exif (with GPS), XMP, MPF, Adobe, comments and every other APPn instead of refusing the file", () => {
		const exif = segment(
			0xe1,
			Buffer.concat([
				Buffer.from("Exif\0\0", "latin1"),
				Buffer.from("GPSLatitude 52.5200"),
			]),
		);
		const xmp = segment(
			0xe1,
			Buffer.from("http://ns.adobe.com/xap/1.0/\0<x/>", "latin1"),
		);
		const mpf = segment(0xe2, Buffer.from("MPF\0 index", "latin1"));
		const adobe = segment(0xee, Buffer.from("Adobe\0\0\0\0\0\0\0", "latin1"));
		const comment = segment(0xfe, Buffer.from("secret comment"));
		for (const extra of [exif, xmp, mpf, adobe, comment]) {
			const { bytes, width, height } = cleanWallpaperJpeg(
				canvasJpeg(64, 48, { extra: [extra] }),
			);
			expect({ width, height }).toEqual({ width: 64, height: 48 });
			expect(markersOf(bytes)).toEqual(CLEAN);
		}
		for (let marker = 0xe0; marker <= 0xef; marker++) {
			const { bytes } = cleanWallpaperJpeg(
				canvasJpeg(64, 48, { extra: [segment(marker, Buffer.from("x"))] }),
			);
			expect(markersOf(bytes)).toEqual(CLEAN);
		}
		// nothing of the dropped segments is left, anywhere in the stored bytes
		const everything = cleanWallpaperJpeg(
			canvasJpeg(64, 48, {
				extra: [exif, xmp, mpf, adobe, comment, iccSegment()],
			}),
		).bytes;
		for (const needle of [
			"Exif",
			"GPS",
			"xap",
			"MPF",
			"Adobe",
			"secret",
			"ICC_",
		])
			expect(everything.includes(needle), needle).toBe(false);
		// a comment or an application segment between the scans or between the last scan and the end goes too
		const late = cleanWallpaperJpeg(
			Buffer.concat([
				SOI,
				dqt(),
				sof(8, 8),
				dht(),
				sos(),
				scanData(),
				segment(0xfe, Buffer.from("x")),
				segment(0xe1, exif.subarray(4)),
				EOI,
			]),
		).bytes;
		expect(markersOf(late)).toEqual(CLEAN);
	});

	test("the stored file is SOI, one canonical JFIF stamp, the kept segments in order, EOI; the picture data is byte for byte the upload's", () => {
		const upload = canvasJpeg(64, 48, {
			extra: [segment(0xe1, Buffer.from("Exif\0\0x")), iccSegment()],
		});
		const { bytes } = cleanWallpaperJpeg(upload);
		expect(markersOf(bytes)).toEqual([0xe0, 0xdb, 0xc0, 0xc4, 0xda, 0xd9]);
		expect(bytes.subarray(0, 20).toString("hex")).toBe(
			"ffd8ffe000104a46494600010100000100010000",
		);
		// the tables, frame and scan are copied untouched
		const plain = canvasJpeg(64, 48);
		expect(
			bytes.subarray(2 + 18).equals(plain.subarray(2 + jfif().length)),
		).toBe(true);
		// a file that is already clean comes out as it went in
		expect(cleanWallpaperJpeg(plain).bytes.equals(plain)).toBe(true);
		// stored bytes inspect clean again, and cleaning is stable
		expect(cleanWallpaperJpeg(bytes).bytes.equals(bytes)).toBe(true);
		// a source without a JFIF stamp, or with a different one (a thumbnail, other density), gets the same stamp
		for (const plainJpeg of [
			canvasJpeg(64, 48, { jfif: false }),
			canvasJpeg(64, 48, {
				jfif: false,
				extra: [
					segment(
						0xe0,
						Buffer.from([
							0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 1, 0, 72, 0, 72, 1, 1, 1, 2, 3,
							4,
						]),
					),
				],
			}),
		])
			expect(cleanWallpaperJpeg(plainJpeg).bytes.equals(plain)).toBe(true);
	});

	test("accepts what Chrome's canvas really wrote (it carried an ICC profile), stores it without, and refuses it with a byte appended", () => {
		const real = chromeCanvasJpeg();
		expect(real.length).toBe(762);
		expect(real.includes("ICC_PROFILE")).toBe(true);
		const { bytes, width, height } = cleanWallpaperJpeg(real);
		expect({ width, height }).toEqual({ width: 1, height: 1 });
		expect(markersOf(real)).toContain(0xe2);
		expect(markersOf(bytes)).toEqual([
			0xe0, 0xdb, 0xdb, 0xc0, 0xc4, 0xc4, 0xc4, 0xc4, 0xda, 0xd9,
		]);
		expect(bytes.includes("ICC_PROFILE")).toBe(false);
		expect(bytes.length).toBeLessThan(real.length - 400);
		refusedJpeg(Buffer.concat([real, Buffer.from([0])]));
		refusedJpeg(real.subarray(0, real.length - 1));
	});

	test("accepts what WebKit's canvas really wrote (Apple ImageIO: Exif APP1, Photoshop APP13, a restart interval) and stores it clean", () => {
		const real = webkitCanvasJpeg();
		expect(real.length).toBe(776);
		expect(markersOf(real)).toEqual([
			0xe0, 0xe1, 0xed, 0xc0, 0xc4, 0xc4, 0xc4, 0xc4, 0xdb, 0xdb, 0xdd, 0xda,
			0xd9,
		]);
		expect(real.includes("Exif")).toBe(true);
		const { bytes, width, height } = cleanWallpaperJpeg(real);
		expect({ width, height }).toEqual({ width: 1, height: 1 });
		// no APP1, no APP13, no comment; the JFIF stamp is ours; the restart interval and tables stay
		expect(markersOf(bytes)).toEqual([
			0xe0, 0xc0, 0xc4, 0xc4, 0xc4, 0xc4, 0xdb, 0xdb, 0xdd, 0xda, 0xd9,
		]);
		for (const needle of ["Exif", "Photoshop", "8BIM", "MM\0*"])
			expect(bytes.includes(needle), needle).toBe(false);
		// two marker bytes and the 76 and 56 bytes the segments count
		expect(bytes.length).toBe(real.length - (2 + 76) - (2 + 56));
		expect(bytes.subarray(0, 20).toString("hex")).toBe(
			"ffd8ffe000104a46494600010100000100010000",
		);
		refusedJpeg(Buffer.concat([real, Buffer.from([0])]));
		refusedJpeg(real.subarray(0, real.length - 1));
	});

	test("the JFIF stamp is never trusted: a JFXX extension or a thumbnail is dropped like any other APP0", () => {
		const jfxx = segment(0xe0, Buffer.from("JFXX\0\x10\x01\x02\x03", "latin1"));
		const thumb = segment(
			0xe0,
			Buffer.from([
				0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 1, 2, 3, 4,
			]),
		);
		for (const extra of [jfxx, thumb, jfif()]) {
			const { bytes } = cleanWallpaperJpeg(
				canvasJpeg(64, 48, { extra: [extra] }),
			);
			expect(markersOf(bytes)).toEqual(CLEAN);
			expect(bytes.includes("JFXX")).toBe(false);
			expect(bytes.subarray(0, 20).toString("hex")).toBe(
				"ffd8ffe000104a46494600010100000100010000",
			);
		}
	});

	test("an application segment after the frame is dropped too, but its length must still be right", () => {
		const whole = Buffer.concat([
			SOI,
			dqt(),
			sof(8, 8),
			jfif(),
			iccSegment(),
			dht(),
			sos(),
			scanData(),
			EOI,
		]);
		expect(markersOf(cleanWallpaperJpeg(whole).bytes)).toEqual(CLEAN);
		// an APP1 that claims more bytes than the file has
		const lying = segment(0xe1, Buffer.from("Exif"));
		lying.writeUInt16BE(500, 2);
		refusedJpeg(canvasJpeg(8, 8, { extra: [lying] }));
		// an APP1 shorter than its own length field
		const tiny = Buffer.from([0xff, 0xe1, 0x00, 0x01]);
		refusedJpeg(canvasJpeg(8, 8, { extra: [tiny] }));
		// an APP1 whose length runs to exactly one byte past the file
		const cut = canvasJpeg(8, 8, { jfif: false });
		refusedJpeg(
			Buffer.concat([
				SOI,
				Buffer.from([0xff, 0xe1]),
				// the length field counts itself and what follows it: the rest of `cut` after its SOI, plus the 2 bytes of the field, plus 1
				Buffer.from([(cut.length + 1) >> 8, (cut.length + 1) & 0xff]),
				cut.subarray(2),
			]),
		);
	});

	test("refuses truncated files, wherever they are cut", () => {
		const whole = canvasJpeg(64, 48);
		for (let length = 0; length < whole.length; length++)
			refusedJpeg(whole.subarray(0, length));
	});

	test("refuses a missing frame, a missing scan, an empty scan and a scan that ends without a marker", () => {
		refusedJpeg(Buffer.concat([SOI, jfif(), dqt(), EOI]));
		refusedJpeg(Buffer.concat([SOI, jfif(), dqt(), sof(8, 8), dht(), EOI]));
		refusedJpeg(Buffer.concat([SOI, dqt(), sos(), scanData(), EOI]));
		refusedJpeg(Buffer.concat([SOI, dqt(), sof(8, 8), dht(), sos(), EOI]));
		refusedJpeg(
			Buffer.concat([SOI, dqt(), sof(8, 8), dht(), sos(), scanData()]),
		);
	});

	test("refuses a file that does not start with the start marker or has junk between segments", () => {
		refusedJpeg(Buffer.concat([Buffer.from([0]), canvasJpeg()]));
		refusedJpeg(Buffer.from("<svg/>"));
		refusedJpeg(
			Buffer.concat([SOI, Buffer.from([0x00]), dqt(), sof(8, 8), sos(), EOI]),
		);
		// fill bytes between segments
		refusedJpeg(
			Buffer.concat([
				SOI,
				Buffer.from([0xff]),
				dqt(),
				sof(8, 8),
				dht(),
				sos(),
				scanData(),
				EOI,
			]),
		);
		// a second start marker, a restart marker or a reserved code in the header
		for (const code of [
			0xd8, 0xd0, 0x01, 0x02, 0xdc, 0xcc, 0xc8, 0xc3, 0xc9, 0xdf,
		])
			refusedJpeg(
				canvasJpeg(8, 8, { extra: [segment(code, Buffer.from([1, 2]))] }),
			);
	});

	test("refuses frames that are not still Huffman pictures of one or three components with 8-bit samples", () => {
		const bad = (p: (b: Buffer) => void, marker = 0xc0) => {
			const frame = sof(8, 8, marker);
			p(frame);
			return Buffer.concat([SOI, dqt(), frame, dht(), sos(), scanData(), EOI]);
		};
		refusedJpeg(bad((b) => b.writeUInt8(12, 4))); // precision
		refusedJpeg(bad((b) => b.writeUInt8(4, 9))); // components that the header does not hold
		refusedJpeg(bad((b) => b.writeUInt16BE(0, 5))); // height 0 would come from a DNL segment
		refusedJpeg(bad((b) => b.writeUInt16BE(0, 7))); // width 0
		refusedJpeg(bad(() => {}, 0xc3)); // lossless
		refusedJpeg(bad(() => {}, 0xc9)); // arithmetic
		// two frames
		refusedJpeg(
			Buffer.concat([
				SOI,
				dqt(),
				sof(8, 8),
				sof(8, 8),
				dht(),
				sos(),
				scanData(),
				EOI,
			]),
		);
		// a frame after a scan
		refusedJpeg(
			Buffer.concat([
				SOI,
				dqt(),
				sof(8, 8),
				dht(),
				sos(),
				scanData(),
				sof(8, 8),
				sos(),
				scanData(),
				EOI,
			]),
		);
	});

	test("refuses tables and scan headers whose lengths do not add up (no room to carry a payload)", () => {
		const bigDqt = segment(
			0xdb,
			Buffer.concat([Buffer.from([0]), Buffer.alloc(200, 1)]),
		);
		const shortDht = segment(
			0xc4,
			Buffer.concat([Buffer.from([0]), Buffer.alloc(16), Buffer.from("extra")]),
		);
		const badSos = segment(
			0xda,
			Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0, 7]),
		);
		const sosWithMore = segment(0xda, Buffer.from([9, 1, 0, 0, 63, 0]));
		const dri = segment(0xdd, Buffer.from([0, 4, 0, 0]));
		for (const [name, body] of [
			[
				"DQT too long",
				Buffer.concat([SOI, bigDqt, sof(8, 8), dht(), sos(), scanData(), EOI]),
			],
			[
				"DHT with extra bytes",
				Buffer.concat([
					SOI,
					dqt(),
					sof(8, 8),
					shortDht,
					sos(),
					scanData(),
					EOI,
				]),
			],
			[
				"SOS with extra bytes",
				Buffer.concat([SOI, dqt(), sof(8, 8), dht(), badSos, scanData(), EOI]),
			],
			[
				"SOS with too many parts",
				Buffer.concat([
					SOI,
					dqt(),
					sof(8, 8),
					dht(),
					sosWithMore,
					scanData(),
					EOI,
				]),
			],
			[
				"DRI too long",
				Buffer.concat([
					SOI,
					dri,
					dqt(),
					sof(8, 8),
					dht(),
					sos(),
					scanData(),
					EOI,
				]),
			],
		] as const) {
			try {
				inspectWallpaperJpeg(body);
			} catch {
				continue;
			}
			throw new Error(`${name} was accepted`);
		}
	});

	test("refuses a scan with a fill byte pair or a lone marker byte at its end", () => {
		const frame = [SOI, dqt(), sof(8, 8), dht(), sos()];
		refusedJpeg(
			Buffer.concat([...frame, Buffer.from([1, 0xff, 0xff, 2]), EOI]),
		);
		refusedJpeg(Buffer.concat([...frame, Buffer.from([1, 2, 0xff])]));
	});

	test("refuses too large dimensions with 400 and a file over the byte cap with 413", () => {
		refusedJpeg(canvasJpeg(WALLPAPER.MAX_SIDE + 1, 10));
		refusedJpeg(canvasJpeg(10, WALLPAPER.MAX_SIDE + 1));
		refusedJpeg(canvasJpeg(65535, 65535));
		refusedJpeg(
			Buffer.concat([canvasJpeg(), Buffer.alloc(WALLPAPER.MAX_BYTES)]),
			413,
		);
	});

	test("a scan of thousands of stuffed bytes is walked in one pass", () => {
		const data = Buffer.alloc(200_000);
		for (let i = 0; i < data.length; i += 2) data.writeUInt16BE(0xff00, i);
		const body = Buffer.concat([
			SOI,
			dqt(),
			sof(8, 8),
			dht(),
			sos(),
			data,
			EOI,
		]);
		expect(inspectWallpaperJpeg(body)).toEqual({ width: 8, height: 8 });
	});
});

describe("WallpaperStore", () => {
	let root: string;
	let dir: string;
	let store: WallpaperStore;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "neo-wallpaper-"));
		dir = join(root, "desktop", "wallpaper");
		store = new WallpaperStore(dir);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	test("stores the file under the hash of its content, in a private folder", () => {
		const hash = store.save(webpLossless());
		expect(hash).toMatch(/^[a-f0-9]{64}$/);
		expect(readdirSync(dir)).toEqual([`${hash}.webp`]);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, `${hash}.webp`)).mode & 0o777).toBe(0o600);
		expect(store.has(hash)).toBe(true);
	});

	test("the same picture is the same file, another picture another file", () => {
		const a = store.save(webpLossless(10, 10));
		expect(store.save(webpLossless(10, 10))).toBe(a);
		expect(store.save(webpLossless(11, 10))).not.toBe(a);
		expect(readdirSync(dir)).toHaveLength(2);
	});

	test("a refused picture leaves nothing behind", () => {
		expect(() => store.save(Buffer.from("<svg/>"))).toThrow(WallpaperError);
		expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
	});

	test("no input becomes a path: names that are not 64 hex digits find nothing", () => {
		store.save(webpLossless());
		writeFileSync(join(root, "secret.webp"), "x");
		for (const name of [
			"../../secret",
			"..%2F..%2Fsecret",
			"../secret.webp",
			"/etc/passwd",
			"A".repeat(64),
			"a".repeat(63),
			"",
			`${"a".repeat(64)}/..`,
		]) {
			expect(store.has(name), name).toBe(false);
			expect(store.open(name), name).toBeNull();
		}
	});

	test("prune keeps the listed pictures and deletes the rest, also leftovers", () => {
		const a = store.save(webpLossless(10, 10));
		const b = store.save(webpLossless(11, 10));
		const c = store.save(webpLossless(12, 10));
		writeFileSync(join(dir, ".tmp-deadbeef"), "partial");
		writeFileSync(join(dir, "notes.txt"), "stranger");
		store.prune([b]);
		expect(store.has(a)).toBe(false);
		expect(store.has(b)).toBe(true);
		expect(store.has(c)).toBe(false);
		expect(readdirSync(dir)).toEqual([`${b}.webp`]);
		store.prune([]);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("remove deletes exactly one picture and ignores anything that is not a hash", () => {
		const a = store.save(webpLossless(10, 10));
		const b = store.save(webpLossless(11, 10));
		writeFileSync(join(root, "secret.webp"), "x");
		store.remove("../secret");
		store.remove("");
		store.remove("a".repeat(64));
		expect(store.has(a) && store.has(b)).toBe(true);
		expect(existsSync(join(root, "secret.webp"))).toBe(true);
		store.remove(a);
		expect(store.has(a)).toBe(false);
		expect(store.has(b)).toBe(true);
	});

	test("a JPEG is stored as <hash>.jpg, found by its hash and opened with its type", async () => {
		const jpg = canvasJpeg(64, 48);
		const hash = store.save(jpg);
		expect(readdirSync(dir)).toEqual([`${hash}.jpg`]);
		expect(statSync(join(dir, `${hash}.jpg`)).mode & 0o777).toBe(0o600);
		expect(store.has(hash)).toBe(true);
		const read = async (opened: ReturnType<WallpaperStore["open"]>) => {
			const chunks: Buffer[] = [];
			for await (const part of opened?.stream ?? [])
				chunks.push(part as Buffer);
			return Buffer.concat(chunks);
		};
		const opened = store.open(hash);
		expect(opened?.mime).toBe("image/jpeg");
		expect((await read(opened)).equals(jpg)).toBe(true);
		const webp = store.save(webpLossless(10, 10));
		const second = store.open(webp);
		expect(second?.mime).toBe("image/webp");
		expect((await read(second)).equals(webpLossless(10, 10))).toBe(true);
	});

	test("a refused JPEG leaves nothing behind", () => {
		expect(() =>
			store.save(canvasJpeg(64, 48, { trailing: Buffer.from("x") })),
		).toThrow(WallpaperError);
		expect(() => store.save(canvasJpeg(64, 48).subarray(0, 100))).toThrow(
			WallpaperError,
		);
		expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
	});

	test("a JPEG with metadata is stored without it, under the hash of the stored bytes", async () => {
		const exif = segment(0xe1, Buffer.from("Exif\0\0GPS home"));
		const hash = store.save(
			canvasJpeg(64, 48, { extra: [exif, segment(0xfe, Buffer.from("hi"))] }),
		);
		// the name is that of the clean file: the same picture without metadata is the same file
		expect(hash).toBe(store.save(canvasJpeg(64, 48)));
		expect(readdirSync(dir)).toEqual([`${hash}.jpg`]);
		const stored = readFileSync(join(dir, `${hash}.jpg`));
		expect(stored.equals(canvasJpeg(64, 48))).toBe(true);
		expect(createHash("sha256").update(stored).digest("hex")).toBe(hash);
		expect(stored.includes("GPS")).toBe(false);
		// what a Safari canvas wrote
		const safari = store.save(webkitCanvasJpeg());
		const safariStored = readFileSync(join(dir, `${safari}.jpg`));
		expect(markersOf(safariStored)).not.toContain(0xe1);
		expect(markersOf(safariStored)).not.toContain(0xed);
		expect(createHash("sha256").update(safariStored).digest("hex")).toBe(
			safari,
		);
	});

	test("prune, remove and has work for both extensions: one file survives a WebP to JPEG switch", () => {
		const webp = store.save(webpLossless(10, 10));
		const jpg = store.save(canvasJpeg(10, 10));
		expect(readdirSync(dir).sort()).toEqual(
			[`${webp}.webp`, `${jpg}.jpg`].sort(),
		);
		store.prune([jpg]);
		expect(readdirSync(dir)).toEqual([`${jpg}.jpg`]);
		expect(store.has(webp)).toBe(false);
		const again = store.save(webpLossless(10, 10));
		store.remove(jpg);
		expect(readdirSync(dir)).toEqual([`${again}.webp`]);
		store.prune([]);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a stray .jpg that is not named by a hash is not served and is pruned", () => {
		store.save(webpLossless());
		writeFileSync(join(dir, "notes.jpg"), "x");
		writeFileSync(join(dir, `${"a".repeat(64)}.jpeg`), "x");
		expect(store.has("notes")).toBe(false);
		store.prune([]);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("prune on a folder that does not exist is a no-op", () => {
		expect(() => store.prune([])).not.toThrow();
	});
});
