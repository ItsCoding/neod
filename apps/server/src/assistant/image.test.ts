import { crc32, deflateSync } from "node:zlib";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	crop,
	decodePng,
	downscale,
	encodePng,
	MAX_LONG_EDGE,
	MAX_VISUAL_TOKENS,
	PREFERRED_LONG_EDGE,
	type RawImage,
	scaleFor,
	toSource,
	visualTokens,
} from "./image.js";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, body: Buffer, badCrc = false): Buffer {
	const out = Buffer.alloc(body.length + 12);
	out.writeUInt32BE(body.length, 0);
	out.write(type, 4, "latin1");
	body.copy(out, 8);
	const crc = crc32(out.subarray(4, 8 + body.length));
	out.writeUInt32BE(badCrc ? (crc ^ 1) >>> 0 : crc, 8 + body.length);
	return out;
}

function header(
	width: number,
	height: number,
	depth: number,
	colour: number,
	interlace = 0,
): Buffer {
	const h = Buffer.alloc(13);
	h.writeUInt32BE(width, 0);
	h.writeUInt32BE(height, 4);
	h[8] = depth;
	h[9] = colour;
	h[12] = interlace;
	return h;
}

const paeth = (a: number, b: number, c: number) => {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * An independent encoder for the tests: it applies the forward filter `types[y % types.length]` to each row, so every filter
 * type is exercised by a file the decoder did not write.
 */
function encodeFiltered(image: RawImage, types: number[]): Buffer {
	const { width, height, channels, data } = image;
	const stride = width * channels;
	const rows: Buffer[] = [];
	for (let y = 0; y < height; y++) {
		const type = types[y % types.length] ?? 0;
		const row = Buffer.alloc(stride + 1);
		row[0] = type;
		for (let i = 0; i < stride; i++) {
			const x = data[y * stride + i] as number;
			const a = i >= channels ? (data[y * stride + i - channels] as number) : 0;
			const b = y > 0 ? (data[(y - 1) * stride + i] as number) : 0;
			const c =
				y > 0 && i >= channels
					? (data[(y - 1) * stride + i - channels] as number)
					: 0;
			const predictor =
				type === 0
					? 0
					: type === 1
						? a
						: type === 2
							? b
							: type === 3
								? (a + b) >> 1
								: paeth(a, b, c);
			row[i + 1] = (x - predictor) & 0xff;
		}
		rows.push(row);
	}
	return Buffer.concat([
		SIGNATURE,
		chunk("IHDR", header(width, height, 8, channels === 3 ? 2 : 6)),
		chunk("IDAT", deflateSync(Buffer.concat(rows))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** A picture whose pixels differ from each other (so a wrong filter or a wrong offset shows). */
function gradient(width: number, height: number, channels: 3 | 4): RawImage {
	const data = new Uint8Array(width * height * channels);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++)
			for (let c = 0; c < channels; c++)
				data[(y * width + x) * channels + c] =
					(x * 7 + y * 13 + c * 61 + ((x * y) % 5)) & 0xff;
	return { width, height, channels, data };
}

const refusal = (fn: () => unknown): string => {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(NeoError);
		expect((error as NeoError).code).toBe("INVALID");
		return (error as NeoError).message;
	}
	throw new Error("expected a refusal");
};

describe("decodePng and encodePng", () => {
	test.each([[3 as const], [4 as const]])(
		"a %i-channel picture survives a write and a read",
		(channels) => {
			const image = gradient(37, 23, channels);
			const decoded = decodePng(encodePng(image));
			expect(decoded.width).toBe(37);
			expect(decoded.height).toBe(23);
			expect(decoded.channels).toBe(channels);
			expect(Buffer.from(decoded.data).equals(Buffer.from(image.data))).toBe(
				true,
			);
		},
	);

	test.each([
		[0, "none"],
		[1, "sub"],
		[2, "up"],
		[3, "average"],
		[4, "paeth"],
	])("filter type %i (%s) is undone, for RGB and RGBA", (type) => {
		for (const channels of [3, 4] as const) {
			const image = gradient(19, 11, channels);
			const decoded = decodePng(encodeFiltered(image, [type]));
			expect(Buffer.from(decoded.data).equals(Buffer.from(image.data))).toBe(
				true,
			);
		}
	});

	test("a picture that changes the filter row by row is read right", () => {
		const image = gradient(23, 15, 4);
		const decoded = decodePng(encodeFiltered(image, [0, 1, 2, 3, 4, 4, 3, 1]));
		expect(Buffer.from(decoded.data).equals(Buffer.from(image.data))).toBe(
			true,
		);
	});

	test("a one-pixel picture and a picture one pixel wide are read", () => {
		for (const [w, h] of [
			[1, 1],
			[1, 9],
			[9, 1],
		] as const) {
			const image = gradient(w, h, 3);
			expect(
				Buffer.from(decodePng(encodeFiltered(image, [4, 2])).data).equals(
					Buffer.from(image.data),
				),
			).toBe(true);
		}
	});

	test("what is not an 8-bit, plain RGB or RGBA PNG is refused with a reason", () => {
		const idat = chunk("IDAT", deflateSync(Buffer.alloc(200)));
		const end = chunk("IEND", Buffer.alloc(0));
		const file = (h: Buffer) =>
			Buffer.concat([SIGNATURE, chunk("IHDR", h), idat, end]);
		expect(refusal(() => decodePng(file(header(4, 4, 16, 2))))).toContain(
			"16 bits",
		);
		expect(refusal(() => decodePng(file(header(4, 4, 8, 3))))).toContain(
			"palette",
		);
		expect(refusal(() => decodePng(file(header(4, 4, 8, 0))))).toContain(
			"grey",
		);
		expect(refusal(() => decodePng(file(header(4, 4, 8, 2, 1))))).toContain(
			"interlaced",
		);
		expect(refusal(() => decodePng(Buffer.from("GIF89a....")))).toContain(
			"not a PNG",
		);
	});

	test("a damaged or cut-off file, a wrong checksum and a bomb are refused", () => {
		const good = encodePng(gradient(8, 8, 3));
		expect(
			refusal(() => decodePng(good.subarray(0, good.length - 20))),
		).toMatch(/cut off/);
		const flipped = Buffer.from(good);
		flipped[good.length - 20] = (flipped[good.length - 20] as number) ^ 0xff;
		expect(refusal(() => decodePng(flipped))).toMatch(/damaged|checksum/);
		// A header that promises 8x8 and picture data that is far too long.
		const bomb = Buffer.concat([
			SIGNATURE,
			chunk("IHDR", header(8, 8, 8, 2)),
			chunk("IDAT", deflateSync(Buffer.alloc(5_000_000))),
			chunk("IEND", Buffer.alloc(0)),
		]);
		expect(refusal(() => decodePng(bomb))).toMatch(/damaged|larger/);
		// Too short.
		const short = Buffer.concat([
			SIGNATURE,
			chunk("IHDR", header(8, 8, 8, 2)),
			chunk("IDAT", deflateSync(Buffer.alloc(10))),
			chunk("IEND", Buffer.alloc(0)),
		]);
		expect(refusal(() => decodePng(short))).toContain("shorter");
		// A header that asks for a huge picture is refused before anything is allocated.
		const huge = Buffer.concat([
			SIGNATURE,
			chunk("IHDR", header(60000, 60000, 8, 2)),
			chunk("IEND", Buffer.alloc(0)),
		]);
		expect(refusal(() => decodePng(huge))).toContain("too large");
		const badCrc = Buffer.concat([
			SIGNATURE,
			chunk("IHDR", header(1, 1, 8, 2), true),
		]);
		expect(refusal(() => decodePng(badCrc))).toMatch(/checksum/);
	});
});

describe("scaleFor and toSource", () => {
	test("a small screen is left alone", () => {
		expect(scaleFor(800, 600)).toEqual({ width: 800, height: 600, factor: 1 });
		expect(scaleFor(1280, 800, PREFERRED_LONG_EDGE)).toEqual({
			width: 1280,
			height: 800,
			factor: 1,
		});
	});

	test("the long edge never goes beyond 2,576 and the area never beyond 4,784 visual tokens", () => {
		for (const [w, h] of [
			[2576, 1449],
			[3840, 2160],
			[7680, 4320],
			[2560, 2560],
			[5120, 1440],
			[1440, 5120],
			[2000, 2000],
			[16000, 16000],
			[100, 3000],
		] as const) {
			const scale = scaleFor(w, h);
			expect(Math.max(scale.width, scale.height)).toBeLessThanOrEqual(
				MAX_LONG_EDGE,
			);
			expect(visualTokens(scale.width, scale.height)).toBeLessThanOrEqual(
				MAX_VISUAL_TOKENS,
			);
			expect(scale.factor).toBeLessThanOrEqual(1);
			expect(scale.factor).toBeGreaterThan(0);
			// The aspect ratio is kept to a pixel.
			expect(Math.abs(scale.width / scale.height - w / h)).toBeLessThan(
				Math.max(1 / scale.height, 1 / scale.width) + 0.02,
			);
		}
		// 3840 x 2160 is limited by the long edge: 2576 x 1449 is 92 * 52 = 4784 tokens, which fits.
		expect(scaleFor(3840, 2160)).toMatchObject({ width: 2576, height: 1449 });
		// A square is limited by the tokens, not the edge: 2000 x 2000 would be 72 * 72 = 5184 tokens.
		const square = scaleFor(2000, 2000);
		expect(square.width).toBeLessThan(2000);
		expect(visualTokens(square.width, square.height)).toBeLessThanOrEqual(4784);
		expect(visualTokens(square.width + 28, square.height + 28)).toBeGreaterThan(
			4784,
		);
	});

	test("a preferred long edge cuts a large screen further, never a small one", () => {
		expect(scaleFor(1920, 1080, 1280)).toMatchObject({
			width: 1280,
			height: 720,
		});
		expect(scaleFor(3840, 2160, 1280).factor).toBeCloseTo(1 / 3, 5);
		expect(scaleFor(1024, 768, 1280)).toEqual({
			width: 1024,
			height: 768,
			factor: 1,
		});
		// The preferred edge cannot raise the model's own limit.
		expect(scaleFor(8000, 4000, 9000).width).toBeLessThanOrEqual(2576);
	});

	test("an empty size is refused", () => {
		expect(refusal(() => scaleFor(0, 10))).toContain("no size");
	});

	test("a point maps back to the source with the factor, rounded and kept on the screen", () => {
		expect(toSource({ x: 640, y: 360 }, 1 / 3)).toEqual({ x: 1920, y: 1080 });
		expect(toSource({ x: 0, y: 0 }, 0.5)).toEqual({ x: 0, y: 0 });
		expect(toSource({ x: 10, y: 20 }, 1)).toEqual({ x: 10, y: 20 });
		expect(toSource({ x: 3, y: 3 }, 0.4)).toEqual({ x: 8, y: 8 });
		const source = { width: 1920, height: 1080 };
		expect(toSource({ x: 1280, y: 720 }, 2 / 3, source)).toEqual({
			x: 1919,
			y: 1079,
		});
		// A round trip through the scale loses less than one model pixel's worth of source.
		const scale = scaleFor(1920, 1080, 1280);
		const back = toSource({ x: 500, y: 300 }, scale.factor, source);
		expect(Math.abs(back.x - 750)).toBeLessThanOrEqual(1);
		expect(Math.abs(back.y - 450)).toBeLessThanOrEqual(1);
	});
});

describe("downscale and crop", () => {
	test("the size is the one asked for and a solid colour stays solid", () => {
		const data = new Uint8Array(100 * 60 * 3);
		for (let i = 0; i < data.length; i += 3) {
			data[i] = 200;
			data[i + 1] = 100;
			data[i + 2] = 50;
		}
		const small = downscale(
			{ width: 100, height: 60, channels: 3, data },
			33,
			20,
		);
		expect([small.width, small.height, small.channels]).toEqual([33, 20, 3]);
		for (let i = 0; i < small.data.length; i += 3)
			expect([small.data[i], small.data[i + 1], small.data[i + 2]]).toEqual([
				200, 100, 50,
			]);
	});

	test("each new pixel is the mean of the block it covers (a 2x2 box filter), alpha included", () => {
		const image: RawImage = {
			width: 4,
			height: 2,
			channels: 4,
			// Left block: 0 and 100 in the first channel; right block: 200 and 40.
			data: Uint8Array.from([
				0, 0, 0, 255, 100, 0, 0, 255, 200, 10, 0, 0, 40, 10, 0, 0, 0, 0, 0, 255,
				100, 0, 0, 255, 200, 10, 0, 0, 40, 10, 0, 0,
			]),
		};
		const out = downscale(image, 2, 1);
		expect(Array.from(out.data)).toEqual([50, 0, 0, 255, 120, 10, 0, 0]);
	});

	test("a size that does not divide evenly keeps the mean of the picture (area weights)", () => {
		const image = gradient(10, 7, 3);
		const out = downscale(image, 4, 3);
		const mean = (img: RawImage, c: number) => {
			let sum = 0;
			for (let i = c; i < img.data.length; i += img.channels)
				sum += img.data[i] as number;
			return sum / (img.data.length / img.channels);
		};
		for (let c = 0; c < 3; c++)
			expect(Math.abs(mean(out, c) - mean(image, c))).toBeLessThan(3);
	});

	test("the same size gives the same picture back", () => {
		const image = gradient(5, 5, 3);
		expect(downscale(image, 5, 5)).toBe(image);
	});

	test("crop takes the region at full resolution and refuses one outside the picture", () => {
		const image = gradient(20, 10, 3);
		const part = crop(image, { x: 5, y: 2, width: 4, height: 3 });
		expect([part.width, part.height]).toEqual([4, 3]);
		for (let y = 0; y < 3; y++)
			for (let x = 0; x < 4; x++)
				for (let c = 0; c < 3; c++)
					expect(part.data[(y * 4 + x) * 3 + c]).toBe(
						image.data[((y + 2) * 20 + x + 5) * 3 + c],
					);
		expect(
			refusal(() => crop(image, { x: 18, y: 0, width: 5, height: 5 })),
		).toContain("outside");
		expect(
			refusal(() => crop(image, { x: 0, y: 0, width: 0, height: 5 })),
		).toContain("outside");
		expect(
			refusal(() => crop(image, { x: -1, y: 0, width: 2, height: 2 })),
		).toContain("outside");
	});

	test("a large screen goes through decode, downscale and encode at the model's size", () => {
		const image = gradient(1920, 1080, 3);
		const scale = scaleFor(image.width, image.height, PREFERRED_LONG_EDGE);
		const png = encodePng(downscale(image, scale.width, scale.height));
		const back = decodePng(png);
		expect([back.width, back.height]).toEqual([1280, 720]);
	});
});
