/**
 * Whether the first bytes of a file are one of the image formats a paste can bring: PNG, JPEG, GIF, WebP or HEIC/HEIF/AVIF.
 * The client's word is not enough (a paste says `image/png` for anything), so an "image" upload that fails this check is
 * stored as a plain file.
 */
export function looksLikeImage(head: Buffer): boolean {
	if (head.length >= 8 && head.subarray(0, 8).equals(PNG)) return true;
	if (
		head.length >= 3 &&
		head[0] === 0xff &&
		head[1] === 0xd8 &&
		head[2] === 0xff
	)
		return true;
	if (head.length >= 6) {
		const sig = head.subarray(0, 6).toString("latin1");
		if (sig === "GIF87a" || sig === "GIF89a") return true;
	}
	if (
		head.length >= 12 &&
		head.subarray(0, 4).toString("latin1") === "RIFF" &&
		head.subarray(8, 12).toString("latin1") === "WEBP"
	) {
		return true;
	}
	// ISO base media: a `ftyp` box with an image brand (HEIC, HEIF and AVIF share it).
	if (head.length >= 12 && head.subarray(4, 8).toString("latin1") === "ftyp") {
		const brand = head.subarray(8, 12).toString("latin1");
		return IMAGE_BRANDS.has(brand);
	}
	return false;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_BRANDS = new Set([
	"heic",
	"heix",
	"hevc",
	"hevx",
	"heim",
	"heis",
	"mif1",
	"msf1",
	"avif",
	"avis",
]);
