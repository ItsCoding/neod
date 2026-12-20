// Builders for WebP files in the tests of the wallpaper. They produce the container and the picture headers the server
// checks; the pixel data is filler (the server does not decode).

export function chunk(id: string, payload: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.write(id, 0, "latin1");
	head.writeUInt32LE(payload.length, 4);
	const pad = payload.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
	return Buffer.concat([head, payload, pad]);
}

export function riff(...chunks: Buffer[]): Buffer {
	const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
	const head = Buffer.alloc(8);
	head.write("RIFF", 0, "latin1");
	head.writeUInt32LE(body.length, 4);
	return Buffer.concat([head, body]);
}

/** A lossless bitstream header for width x height followed by filler. */
export function vp8lPayload(width: number, height: number): Buffer {
	const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
	const head = Buffer.alloc(5);
	head.writeUInt8(0x2f, 0);
	head.writeUInt32LE(bits >>> 0, 1);
	return Buffer.concat([head, Buffer.alloc(11, 7)]);
}

/** A lossy key frame header for width x height followed by filler. */
export function vp8Payload(width: number, height: number): Buffer {
	const head = Buffer.alloc(10);
	head.writeUInt8(0x10, 0); // key frame (bit 0 is 0), version 0, shown
	head.set([0x9d, 0x01, 0x2a], 3);
	head.writeUInt16LE(width & 0x3fff, 6);
	head.writeUInt16LE(height & 0x3fff, 8);
	return Buffer.concat([head, Buffer.alloc(12, 3)]);
}

export function vp8xPayload(width: number, height: number, flags = 0): Buffer {
	const p = Buffer.alloc(10);
	p.writeUInt8(flags, 0);
	p.writeUIntLE(width - 1, 4, 3);
	p.writeUIntLE(height - 1, 7, 3);
	return p;
}

export const webpLossless = (width = 64, height = 48): Buffer =>
	riff(chunk("VP8L", vp8lPayload(width, height)));

export const webpLossy = (width = 64, height = 48): Buffer =>
	riff(chunk("VP8 ", vp8Payload(width, height)));

/** The extended layout a browser's encoder writes for a picture with an alpha plane. */
export const webpWithAlpha = (width = 64, height = 48): Buffer =>
	riff(
		chunk("VP8X", vp8xPayload(width, height, 0x10)),
		chunk("ALPH", Buffer.alloc(9, 1)),
		chunk("VP8 ", vp8Payload(width, height)),
	);
