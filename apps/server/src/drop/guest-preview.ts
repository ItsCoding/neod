// What a guest's page may show of a single file before it is downloaded: pictures and videos every browser can draw, told by
// the first bytes and never by the name. Nothing that can hold a script (SVG, HTML, PDF) is among them.

/** So many bytes from the start tell the type. */
export const PREVIEW_HEAD_BYTES = 64;
/** A picture is loaded whole when the page opens; a larger one has the button only. A video loads what is watched. */
export const PREVIEW_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

export interface GuestPreview {
	kind: "image" | "video";
	contentType: string;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
/** The MP4 brands browsers play. HEIC and AVIF pictures and QuickTime files share the format under other brands. */
const MP4 = new Set([
	"isom",
	"iso2",
	"iso4",
	"iso5",
	"iso6",
	"mp41",
	"mp42",
	"avc1",
	"M4V ",
	"dash",
]);

const text = (head: Buffer, from: number, to: number) =>
	head.subarray(from, to).toString("latin1");

export function guestPreview(
	head: Buffer,
	size: number,
): GuestPreview | undefined {
	const image = (contentType: string): GuestPreview | undefined =>
		size <= PREVIEW_IMAGE_MAX_BYTES
			? { kind: "image", contentType }
			: undefined;
	if (head.subarray(0, 8).equals(PNG)) return image("image/png");
	if (head.subarray(0, 3).equals(JPEG)) return image("image/jpeg");
	if (/^GIF8[79]a/.test(text(head, 0, 6))) return image("image/gif");
	if (text(head, 0, 4) === "RIFF" && text(head, 8, 12) === "WEBP")
		return image("image/webp");
	if (text(head, 4, 8) === "ftyp" && MP4.has(text(head, 8, 12)))
		return { kind: "video", contentType: "video/mp4" };
	// Matroska says so in the same way; only WebM is played everywhere
	if (head.subarray(0, 4).equals(EBML) && text(head, 4, 64).includes("webm"))
		return { kind: "video", contentType: "video/webm" };
	return undefined;
}

/**
 * The bytes of the one range a request asks for, both ends included; `undefined` for the whole file (no range, or one that is
 * ignored), `null` when it lies outside the file.
 */
export function rangeWithin(
	range: { start: number; end: number | null } | { last: number } | null,
	size: number,
): { start: number; end: number } | null | undefined {
	if (range === null) return undefined;
	if ("last" in range)
		return range.last === 0 || size === 0
			? null
			: { start: Math.max(0, size - range.last), end: size - 1 };
	if (range.start >= size) return null;
	return {
		start: range.start,
		end: Math.min(range.end ?? size - 1, size - 1),
	};
}
