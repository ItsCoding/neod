import { webpLossless } from "./webp-fixture.js";

// Test pictures: just enough structure for `inspectIcon` (it does not decode, and does not check CRCs).

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, "latin1");
	return Buffer.concat([head, data, Buffer.alloc(4)]);
}

export function png(
	width = 32,
	height = 32,
	options: { animated?: boolean; trailing?: Buffer } = {},
): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr.writeUInt8(8, 8);
	ihdr.writeUInt8(6, 9);
	const parts = [SIG, pngChunk("IHDR", ihdr)];
	if (options.animated) parts.push(pngChunk("acTL", Buffer.alloc(8)));
	parts.push(
		pngChunk("IDAT", Buffer.from([1, 2, 3, 4])),
		pngChunk("IEND", Buffer.alloc(0)),
	);
	if (options.trailing) parts.push(options.trailing);
	return Buffer.concat(parts);
}

export function jpeg(width = 32, height = 32): Buffer {
	const sof = Buffer.alloc(2 + 2 + 15);
	sof.writeUInt8(0xff, 0);
	sof.writeUInt8(0xc0, 1);
	sof.writeUInt16BE(17, 2);
	sof.writeUInt8(8, 4);
	sof.writeUInt16BE(height, 5);
	sof.writeUInt16BE(width, 7);
	sof.writeUInt8(3, 9);
	return Buffer.concat([
		Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
		sof,
		Buffer.from([0xff, 0xd9]),
	]);
}

export function gif(width = 16, height = 16, frames = 1): Buffer {
	const head = Buffer.alloc(13);
	head.write("GIF89a", 0, "latin1");
	head.writeUInt16LE(width, 6);
	head.writeUInt16LE(height, 8);
	const frame = Buffer.concat([
		Buffer.from([0x2c, 0, 0, 0, 0, width & 0xff, 0, height & 0xff, 0, 0]),
		Buffer.from([2, 1, 0, 0]),
	]);
	return Buffer.concat([
		head,
		...Array.from({ length: frames }, () => frame),
		Buffer.from([0x3b]),
	]);
}

export function ico(inner: Buffer = png(16, 16)): Buffer {
	const dir = Buffer.alloc(22);
	dir.writeUInt16LE(0, 0);
	dir.writeUInt16LE(1, 2);
	dir.writeUInt16LE(1, 4);
	dir.writeUInt8(16, 6);
	dir.writeUInt8(16, 7);
	dir.writeUInt32LE(inner.length, 14);
	dir.writeUInt32LE(22, 18);
	return Buffer.concat([dir, inner]);
}

export const webp = (width = 32, height = 32): Buffer =>
	webpLossless(width, height);

export const svg = (body = '<circle cx="8" cy="8" r="8"/>'): Buffer =>
	Buffer.from(
		`<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`,
	);

/**
 * The fastest of a few runs, in milliseconds. The timing tests ask "does hostile input take milliseconds or seconds"; the
 * best of three keeps a busy machine (the whole suite runs in parallel) from failing a linear scan.
 */
export function fastestOf(run: () => void, times = 3): number {
	let best = Number.POSITIVE_INFINITY;
	for (let i = 0; i < times; i++) {
		const started = performance.now();
		run();
		best = Math.min(best, performance.now() - started);
	}
	return best;
}
