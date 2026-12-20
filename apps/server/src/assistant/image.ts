import { crc32, deflateSync, inflateSync } from "node:zlib";
import { NeoError } from "@neo/shared";

// The picture pipeline of the VM tools (spec 6): a screenshot of the guest is decoded, cut to the size the model can read, and
// written again as a PNG. Pure TypeScript on node:zlib: no native addon and no dependency. Only the PNGs a guest screen makes
// are read (8-bit, not interlaced, RGB or RGBA); anything else is refused with a sentence the owner can read.

/** The model's limit on the long edge of a picture, in pixels (Claude 5.5). */
export const MAX_LONG_EDGE = 2576;
/** The model's limit on a picture's size in visual tokens: `ceil(width / 28) * ceil(height / 28)`. */
export const MAX_VISUAL_TOKENS = 4784;
/**
 * The long edge a screenshot is cut down to before it goes to the model, when the screen is larger: spec 6 starts at
 * 1280x720-class sizes for click accuracy, and `zoom` shows a part of the screen at full resolution. One constant.
 */
export const PREFERRED_LONG_EDGE = 1280;
/** What is read at all: a source picture beyond this is refused before anything is allocated for it. */
const MAX_SOURCE_EDGE = 16384;
const MAX_SOURCE_PIXELS = 50_000_000;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const invalid = (message: string) => new NeoError("INVALID", message);

/** A decoded picture: rows of pixels, no filter bytes. `channels` is 3 (RGB) or 4 (RGBA). */
export interface RawImage {
	width: number;
	height: number;
	channels: 3 | 4;
	data: Uint8Array;
}

/** What a picture is cut to: its size and the share of the source it keeps in each direction (model pixels per source pixel). */
export interface Scale {
	width: number;
	height: number;
	factor: number;
}

export const visualTokens = (width: number, height: number): number =>
	Math.ceil(width / 28) * Math.ceil(height / 28);

const fits = (width: number, height: number): boolean =>
	Math.max(width, height) <= MAX_LONG_EDGE &&
	visualTokens(width, height) <= MAX_VISUAL_TOKENS;

/**
 * The size a picture of `width` x `height` is shown to the model at: never larger than the source, at most `preferredLongEdge`
 * on the long edge (default: the model's own limit), and always inside both model limits. `factor` is model pixels per source
 * pixel (1 when nothing is cut), kept per machine so a coordinate the model gives can be mapped back with `toSource`.
 */
export function scaleFor(
	width: number,
	height: number,
	preferredLongEdge: number = MAX_LONG_EDGE,
): Scale {
	if (
		!Number.isInteger(width) ||
		!Number.isInteger(height) ||
		width < 1 ||
		height < 1
	)
		throw invalid("The picture has no size");
	const cap = Math.min(MAX_LONG_EDGE, preferredLongEdge);
	let factor = Math.min(1, cap / Math.max(width, height));
	// The token limit is on area: start near the answer, then step down until the rounded size really fits.
	factor = Math.min(
		factor,
		Math.sqrt((MAX_VISUAL_TOKENS * 784) / (width * height)),
	);
	for (;;) {
		const w = factor >= 1 ? width : Math.max(1, Math.round(width * factor));
		const h = factor >= 1 ? height : Math.max(1, Math.round(height * factor));
		if (fits(w, h)) return { width: w, height: h, factor };
		factor *= 0.995;
	}
}

/**
 * A point of the picture the model saw, in pixels of the source: divided by `factor`, rounded, and put inside the source when
 * its size is given (a click at the very edge must not land one pixel off the screen).
 */
export function toSource(
	point: { x: number; y: number },
	factor: number,
	source?: { width: number; height: number },
): { x: number; y: number } {
	const clamp = (value: number, size: number | undefined) => {
		const v = Math.max(0, Math.round(value / factor));
		return size === undefined ? v : Math.min(v, size - 1);
	};
	return {
		x: clamp(point.x, source?.width),
		y: clamp(point.y, source?.height),
	};
}

// ---- Reading a PNG ----

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	return pb <= pc ? b : c;
}

/** Undoes the PNG row filters (none, sub, up, average, Paeth) of `raw`, which holds a filter byte before each row. */
function unfilter(
	raw: Uint8Array,
	width: number,
	height: number,
	bpp: number,
): Uint8Array {
	const stride = width * bpp;
	const out = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++) {
		const type = raw[y * (stride + 1)] ?? 0;
		const src = y * (stride + 1) + 1;
		const row = y * stride;
		const prev = row - stride;
		for (let i = 0; i < stride; i++) {
			const x = raw[src + i] ?? 0;
			const a = i >= bpp ? (out[row + i - bpp] ?? 0) : 0;
			const b = y > 0 ? (out[prev + i] ?? 0) : 0;
			const c = y > 0 && i >= bpp ? (out[prev + i - bpp] ?? 0) : 0;
			let value: number;
			switch (type) {
				case 0:
					value = x;
					break;
				case 1:
					value = x + a;
					break;
				case 2:
					value = x + b;
					break;
				case 3:
					value = x + ((a + b) >> 1);
					break;
				case 4:
					value = x + paeth(a, b, c);
					break;
				default:
					throw invalid(
						"The picture uses a PNG row filter that does not exist",
					);
			}
			out[row + i] = value & 0xff;
		}
	}
	return out;
}

/**
 * Reads a PNG: 8 bits per channel, truecolour (RGB) or truecolour with alpha (RGBA), not interlaced, all five row filters.
 * Anything else (16-bit, palette, grey, interlaced, a damaged file, a picture of absurd size) is refused with `INVALID` and a
 * message that says what is wrong.
 */
export function decodePng(png: Buffer): RawImage {
	if (png.length < 8 || !png.subarray(0, 8).equals(SIGNATURE))
		throw invalid("The picture is not a PNG");
	let offset = 8;
	let header: Buffer | undefined;
	const data: Buffer[] = [];
	let ended = false;
	while (offset + 12 <= png.length) {
		const length = png.readUInt32BE(offset);
		const type = png.subarray(offset + 4, offset + 8).toString("latin1");
		const end = offset + 8 + length;
		if (end + 4 > png.length) throw invalid("The PNG is cut off");
		const body = png.subarray(offset + 8, end);
		if (png.readUInt32BE(end) !== crc32(png.subarray(offset + 4, end)))
			throw invalid("The PNG is damaged (a chunk does not match its checksum)");
		if (type === "IHDR") {
			if (header) throw invalid("The PNG has two headers");
			header = body;
		} else if (!header) {
			throw invalid("The PNG does not start with its header");
		} else if (type === "IDAT") {
			data.push(body);
		} else if (type === "IEND") {
			ended = true;
			break;
		}
		offset = end + 4;
	}
	if (!header) throw invalid("The PNG has no header");
	if (header.length !== 13) throw invalid("The PNG header is damaged");
	const width = header.readUInt32BE(0);
	const height = header.readUInt32BE(4);
	const depth = header[8];
	const colour = header[9];
	if (width < 1 || height < 1) throw invalid("The PNG has no size");
	if (
		width > MAX_SOURCE_EDGE ||
		height > MAX_SOURCE_EDGE ||
		width * height > MAX_SOURCE_PIXELS
	)
		throw invalid(`The PNG is too large (${width} x ${height} pixels)`);
	if (depth !== 8)
		throw invalid(
			`The PNG has ${depth} bits per channel; only 8 bits are supported`,
		);
	if (colour !== 2 && colour !== 6)
		throw invalid(
			`The PNG uses colour type ${colour} (${colour === 3 ? "palette" : "grey"}); only RGB and RGBA are supported`,
		);
	if (header[10] !== 0 || header[11] !== 0)
		throw invalid("The PNG uses an unknown compression or filter method");
	if (header[12] !== 0)
		throw invalid("The PNG is interlaced; only plain PNGs are supported");
	if (!ended || data.length === 0) throw invalid("The PNG is cut off");
	const channels = colour === 2 ? 3 : 4;
	const expected = (width * channels + 1) * height;
	let raw: Buffer;
	try {
		raw = inflateSync(Buffer.concat(data), { maxOutputLength: expected });
	} catch {
		throw invalid(
			"The PNG's picture data is damaged or larger than its header says",
		);
	}
	if (raw.length !== expected)
		throw invalid("The PNG's picture data is shorter than its header says");
	return {
		width,
		height,
		channels,
		data: unfilter(raw, width, height, channels),
	};
}

// ---- Writing a PNG ----

function chunk(type: string, body: Buffer): Buffer {
	const out = Buffer.alloc(body.length + 12);
	out.writeUInt32BE(body.length, 0);
	out.write(type, 4, "latin1");
	body.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
	return out;
}

/** Writes a picture as a PNG: filter 0 on every row and one deflated IDAT chunk. */
export function encodePng(image: RawImage): Buffer {
	const { width, height, channels, data } = image;
	if (data.length !== width * height * channels)
		throw invalid("The picture data does not match its size");
	const stride = width * channels;
	const raw = Buffer.alloc((stride + 1) * height);
	for (let y = 0; y < height; y++) {
		// Byte 0 of each row is the filter type (0, none); the buffer starts zeroed.
		raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = channels === 3 ? 2 : 6;
	return Buffer.concat([
		SIGNATURE,
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

// ---- Cutting a picture down ----

/** For each destination index, the first source index and the weight of each source pixel it covers (a box filter). */
function boxWeights(
	source: number,
	target: number,
): { first: Int32Array; weights: Float64Array[] } {
	const step = source / target;
	const first = new Int32Array(target);
	const weights: Float64Array[] = [];
	for (let i = 0; i < target; i++) {
		const lo = i * step;
		const hi = Math.min(source, (i + 1) * step);
		const from = Math.floor(lo);
		const to = Math.min(source, Math.ceil(hi));
		const w = new Float64Array(Math.max(1, to - from));
		let sum = 0;
		for (let j = from; j < to; j++) {
			const part = Math.min(hi, j + 1) - Math.max(lo, j);
			w[j - from] = part;
			sum += part;
		}
		if (sum <= 0) w[0] = 1;
		else for (let k = 0; k < w.length; k++) w[k] = (w[k] ?? 0) / sum;
		first[i] = from;
		weights.push(w);
	}
	return { first, weights };
}

/** Scales a picture to `width` x `height` with a box filter: each new pixel is the area-weighted mean of the pixels it covers. */
export function downscale(
	image: RawImage,
	width: number,
	height: number,
): RawImage {
	if (width < 1 || height < 1) throw invalid("The target size is empty");
	if (width === image.width && height === image.height) return image;
	const { channels } = image;
	const horizontal = boxWeights(image.width, width);
	const vertical = boxWeights(image.height, height);
	// First pass: across, into floats (a row of the source becomes a row of `width` pixels).
	const middle = new Float32Array(width * image.height * channels);
	for (let y = 0; y < image.height; y++) {
		const src = y * image.width * channels;
		const dst = y * width * channels;
		for (let x = 0; x < width; x++) {
			const w = horizontal.weights[x] as Float64Array;
			const from = horizontal.first[x] as number;
			for (let c = 0; c < channels; c++) {
				let sum = 0;
				for (let k = 0; k < w.length; k++)
					sum +=
						(w[k] as number) *
						(image.data[src + (from + k) * channels + c] as number);
				middle[dst + x * channels + c] = sum;
			}
		}
	}
	// Second pass: down.
	const out = new Uint8Array(width * height * channels);
	const rowLength = width * channels;
	for (let y = 0; y < height; y++) {
		const w = vertical.weights[y] as Float64Array;
		const from = vertical.first[y] as number;
		for (let i = 0; i < rowLength; i++) {
			let sum = 0;
			for (let k = 0; k < w.length; k++)
				sum +=
					(w[k] as number) * (middle[(from + k) * rowLength + i] as number);
			out[y * rowLength + i] = Math.round(sum);
		}
	}
	return { width, height, channels, data: out };
}

/** The part of a picture inside `region` (source pixels). A region outside the picture or without area is refused. */
export function crop(
	image: RawImage,
	region: { x: number; y: number; width: number; height: number },
): RawImage {
	const { x, y, width, height } = region;
	if (
		![x, y, width, height].every(Number.isInteger) ||
		x < 0 ||
		y < 0 ||
		width < 1 ||
		height < 1 ||
		x + width > image.width ||
		y + height > image.height
	)
		throw invalid(
			`The region is outside the picture (${image.width} x ${image.height} pixels)`,
		);
	const { channels } = image;
	const out = new Uint8Array(width * height * channels);
	for (let row = 0; row < height; row++) {
		const from = ((y + row) * image.width + x) * channels;
		out.set(
			image.data.subarray(from, from + width * channels),
			row * width * channels,
		);
	}
	return { width, height, channels, data: out };
}
