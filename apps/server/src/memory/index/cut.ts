import type { MemoryRow } from "@neo/shared";
import { detectLanguage, type Lang } from "./language.js";

// Cuts stored rows into the pieces the search index holds. The cutter is the measured one
// (scripts/memory-bench/lib/chunk.mjs): a piece is a part of the input, at most `max` UTF-16 units long; together the pieces
// hold every character of the input. The cut is made at the best place in the second half of a piece: before a heading,
// after a blank line, after a line, after a space. Two pieces overlap, except where the cut is at a heading.

const PIECE_MAX = 1200;
const OVERLAP = 150;
/** Of a command's output, this many pieces at its beginning and at its end are searched by meaning too. */
const OUTPUT_MEANING = 2;

const HEADING = /#{1,6} /y;

const isHeading = (text: string, at: number) => {
	HEADING.lastIndex = at;
	return HEADING.test(text);
};

/** True when a cut at `at` would split a surrogate pair. */
const splitsPair = (text: string, at: number) => {
	const low = text.charCodeAt(at);
	const high = text.charCodeAt(at - 1);
	return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
};

/** The place in (low, high] where the next piece should begin. */
function findCut(text: string, low: number, high: number) {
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
}

/** Where the piece after `cut` begins: up to `overlap` earlier, at the start of a line or of a word when there is one. */
function overlapStart(text: string, cut: number, overlap: number) {
	if (overlap === 0) return cut;
	const from = cut - overlap;
	for (const separator of ["\n", " "]) {
		const at = text.indexOf(separator, from - 1);
		if (at >= 0 && at + 1 < cut) return at + 1;
	}
	return splitsPair(text, from) ? from + 1 : from;
}

export function chunkText(
	text: string,
	{ max = PIECE_MAX, overlap = OVERLAP } = {},
): string[] {
	if (max < 2) throw new Error("max must be at least 2");
	const half = Math.floor(max / 2);
	// Less than half a piece, so that every piece begins after the one before it.
	const shared = Math.max(0, Math.min(overlap, half - 1));
	const pieces: string[] = [];
	let start = 0;
	while (text.length - start > max) {
		const { cut, heading } = findCut(text, start + half, start + max);
		pieces.push(text.slice(start, cut));
		start = heading ? cut : overlapStart(text, cut, shared);
	}
	if (start < text.length) pieces.push(text.slice(start));
	return pieces;
}

export interface CutPiece {
	/** Counts from 0 within the row. */
	part: number;
	text: string;
	lang: Lang;
	/** Also searched by meaning, not only by words. */
	meaning: boolean;
}

/** Without the pieces that hold nothing but space. */
const pieces = (text: string) =>
	chunkText(text).filter((piece) => piece.trim() !== "");

/** The last `max` units: of a path, the end says the most. */
function end(text: string, max: number) {
	const from = Math.max(0, text.length - max);
	return text.slice(splitsPair(text, from) ? from + 1 : from);
}

export function cutRow(row: MemoryRow): CutPiece[] {
	const cut: { text: string; meaning: boolean }[] = [];
	const add = (texts: string[], meaning: (at: number) => boolean) => {
		for (const [at, text] of texts.entries())
			cut.push({ text, meaning: meaning(at) });
	};
	const all = () => true;

	if (row.kind === "read") {
		// Only the name of a file that was read is kept.
		const path = end(row.file ?? row.text, PIECE_MAX);
		if (path.trim() !== "") add([path], () => false);
	} else if (row.kind === "change" && row.file !== undefined) {
		add(pieces(`${row.file}\n${row.text}`), all);
	} else {
		add(pieces(row.text), all);
		if (row.kind === "command" && row.output !== undefined) {
			const output = pieces(row.output);
			add(
				output,
				(at) => at < OUTPUT_MEANING || at >= output.length - OUTPUT_MEANING,
			);
		}
	}
	return cut.map(({ text, meaning }, part) => ({
		part,
		text,
		lang: detectLanguage(text),
		meaning,
	}));
}
