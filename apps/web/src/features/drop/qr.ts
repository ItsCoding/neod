import { encode } from "uqr";

/** A QR code as what an SVG needs: the number of modules on a side and one path that fills every dark module. */
export interface QrModel {
	size: number;
	path: string;
}

/**
 * The QR code of a text (a room's address), drawn locally from the encoder's module matrix: nothing is sent anywhere, and nothing
 * is built as HTML. Error correction M, which holds a link of this length with room to spare.
 */
export function qrModel(text: string): QrModel {
	const { size, data } = encode(text, { ecc: "M", border: 0 });
	const path = data
		.flatMap((row, y) =>
			row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : [])),
		)
		.join("");
	return { size, path };
}
