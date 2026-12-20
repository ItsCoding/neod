// Builders for JPEG files in the tests of the wallpaper: the layout a browser's canvas encoder writes (SOI, the JFIF
// stamp, quantisation and Huffman tables, a baseline frame header, one interleaved scan, EOI). The scan data is filler
// (the server does not decode).

export const SOI = Buffer.from([0xff, 0xd8]);
export const EOI = Buffer.from([0xff, 0xd9]);

/** A marker segment: `FF <marker>`, the 2-byte length (which counts itself) and the payload. */
export function segment(marker: number, payload: Buffer): Buffer {
	const head = Buffer.alloc(4);
	head.writeUInt8(0xff, 0);
	head.writeUInt8(marker, 1);
	head.writeUInt16BE(payload.length + 2, 2);
	return Buffer.concat([head, payload]);
}

export const jfif = (): Buffer =>
	segment(
		0xe0,
		Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
	);

/** The colour profile Chrome's canvas encoder writes: `APP2`, `ICC_PROFILE\0`, chunk 1 of 1, a profile with its size and `acsp`. */
export function iccSegment(
	profileLength = 456,
	over: {
		sequence?: number;
		count?: number;
		claimed?: number;
		acsp?: string;
	} = {},
): Buffer {
	const profile = Buffer.alloc(profileLength, 1);
	profile.writeUInt32BE(over.claimed ?? profileLength, 0);
	profile.write(over.acsp ?? "acsp", 36, "latin1");
	return segment(
		0xe2,
		Buffer.concat([
			Buffer.from("ICC_PROFILE\0", "latin1"),
			Buffer.from([over.sequence ?? 1, over.count ?? 1]),
			profile,
		]),
	);
}

export const dqt = (): Buffer =>
	segment(0xdb, Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 8)]));

/** One Huffman table (DC, id 0) with `symbols` codes of length 2. */
export const dht = (symbols = 3): Buffer => {
	const counts = Buffer.alloc(16);
	counts.writeUInt8(symbols, 1);
	return segment(
		0xc4,
		Buffer.concat([Buffer.from([0x00]), counts, Buffer.alloc(symbols, 1)]),
	);
};

export const sof = (width: number, height: number, marker = 0xc0): Buffer => {
	const p = Buffer.alloc(15);
	p.writeUInt8(8, 0);
	p.writeUInt16BE(height, 1);
	p.writeUInt16BE(width, 3);
	p.writeUInt8(3, 5);
	p.set([1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0], 6);
	return segment(marker, p);
};

export const sos = (): Buffer =>
	segment(0xda, Buffer.from([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]));

/** Entropy-coded filler with a stuffed 0xFF and a restart marker inside, as real scan data has. */
export const scanData = (): Buffer =>
	Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]);

/**
 * What Chrome's `canvas.toBlob("image/jpeg", 0.85)` wrote for a 1 x 1 picture (captured by the e2e test of the wallpaper):
 * the JFIF stamp, a 456-byte sRGB profile in an `APP2`, two tables, a baseline frame, the four Huffman tables and one scan.
 */
export const chromeCanvasJpeg = (): Buffer =>
	Buffer.from(
		[
			"/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABh",
			"Y3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
			"AAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAAB",
			"UAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAA",
			"AAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9Y",
			"WVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAM",
			"ZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkM",
			"EQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4e",
			"Hh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/",
			"xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIR",
			"AxEAPwCbwB1ZX//Z",
		].join(""),
		"base64",
	);

/**
 * What WebKit's `canvas.toBlob("image/jpeg", 0.85)` wrote for a 1 x 1 picture (Safari 27.2 engine, the Playwright WebKit
 * build, captured in a real page): Apple ImageIO adds an Exif `APP1` (76 bytes) and a Photoshop `APP13` (56 bytes) after
 * the JFIF stamp (72 dpi), then four Huffman tables, two quantisation tables, a restart interval and one scan. No ICC.
 */
export const webkitCanvasJpeg = (): Buffer =>
	Buffer.from(
		[
			"/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKAC",
			"AAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZ",
			"jwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIB",
			"AwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNE",
			"RUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfI",
			"ycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIB",
			"AgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpD",
			"REVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG",
			"x8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAQEBAQEBAgEBAgMCAgIDBAMDAwMEBgQEBAQEBgcGBgYGBgYH",
			"BwcHBwcHBwgICAgICAkJCQkJCwsLCwsLCwsLC//bAEMBAgICAwMDBQMDBQsIBggLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsL",
			"CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLC//dAAQAAf/aAAwDAQACEQMRAD8A/Oeiiiv6IPwc/9k=",
		].join(""),
		"base64",
	);

/** The marker codes of a JPEG in file order (a scan counts once, its entropy data skipped), for checking what a stored file holds. */
export function markersOf(buf: Buffer): number[] {
	// A real marker: 0xFF and a code that is not a stuffed zero or a restart.
	const realMarker = (i: number): boolean => {
		const code = buf[i + 1];
		return (
			buf[i] === 0xff &&
			code !== undefined &&
			code !== 0 &&
			!(code >= 0xd0 && code <= 0xd7)
		);
	};
	const markers: number[] = [];
	let at = 2;
	while (at + 2 <= buf.length) {
		const marker = buf[at + 1] as number;
		markers.push(marker);
		if (marker === 0xd9) break;
		at += 2 + buf.readUInt16BE(at + 2);
		if (marker === 0xda) while (at + 1 < buf.length && !realMarker(at)) at += 1;
	}
	return markers;
}

/** A canvas-style JPEG; `extra` segments go right after the JFIF stamp, `trailing` after the end marker. */
export function canvasJpeg(
	width = 64,
	height = 48,
	options: { extra?: Buffer[]; trailing?: Buffer; jfif?: boolean } = {},
): Buffer {
	return Buffer.concat([
		SOI,
		...(options.jfif === false ? [] : [jfif()]),
		...(options.extra ?? []),
		dqt(),
		sof(width, height),
		dht(),
		sos(),
		scanData(),
		EOI,
		...(options.trailing ? [options.trailing] : []),
	]);
}
