// Cuts a text into pieces for search. A piece is a part of the input, at most `max` UTF-16 units long; together the pieces
// hold every character of the input. The cut is made at the best place in the second half of a piece: before a heading,
// after a blank line, after a line, after a space. Two pieces overlap, except where the cut is at a heading.

const HEADING = /#{1,6} /y;

const isHeading = (text, at) => {
	HEADING.lastIndex = at;
	return HEADING.test(text);
};

/** True when a cut at `at` would split a surrogate pair. */
const splitsPair = (text, at) => {
	const low = text.charCodeAt(at);
	const high = text.charCodeAt(at - 1);
	return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
};

/** The place in (low, high] where the next piece should begin. */
const findCut = (text, low, high) => {
	let blank = 0;
	let line = 0;
	for (
		let at = text.lastIndexOf("\n", high - 1);
		at >= low;
		at = text.lastIndexOf("\n", at - 1)
	) {
		const cut = at + 1;
		if (isHeading(text, cut)) return { cut, heading: true };
		line ||= cut;
		const before = text[at - 1] === "\r" ? at - 2 : at - 1;
		if (!blank && text[before] === "\n") blank = cut;
	}
	if (blank || line) return { cut: blank || line, heading: false };
	const space = text.lastIndexOf(" ", high - 1);
	if (space >= low) return { cut: space + 1, heading: false };
	return { cut: splitsPair(text, high) ? high - 1 : high, heading: false };
};

/** Where the piece after `cut` begins: up to `overlap` earlier, at the start of a line or of a word when there is one. */
const overlapStart = (text, cut, overlap) => {
	if (overlap === 0) return cut;
	const from = cut - overlap;
	for (const separator of ["\n", " "]) {
		const at = text.indexOf(separator, from - 1);
		if (at >= 0 && at + 1 < cut) return at + 1;
	}
	return splitsPair(text, from) ? from + 1 : from;
};

export function chunkText(text, { max = 1200, overlap = 150 } = {}) {
	if (max < 2) throw new Error("max must be at least 2");
	const half = Math.floor(max / 2);
	// Less than half a piece, so that every piece begins after the one before it.
	const shared = Math.max(0, Math.min(overlap, half - 1));
	const pieces = [];
	let start = 0;
	while (text.length - start > max) {
		const { cut, heading } = findCut(text, start + half, start + max);
		pieces.push(text.slice(start, cut));
		start = heading ? cut : overlapStart(text, cut, shared);
	}
	if (start < text.length) pieces.push(text.slice(start));
	return pieces;
}
