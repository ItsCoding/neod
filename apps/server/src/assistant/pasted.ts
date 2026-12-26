// What of the owner's message came in by paste or drop. The composer says it; the stored message keeps it beside the
// text; Memory reads such pieces as it reads pasted text of Claude Code, inside `<pasted_content>` marks, so that they are never
// the owner's typed words, and a tool that runs only on a typed name (`asksUnlessTyped`) does not count them either. A message
// without the note (an older one, or a client that does not say) counts as pasted as a whole.

import { randomBytes } from "node:crypto";
import { harmlessMarks } from "@neo/shared";

/** A piece and where it stands in the message's text. */
export interface PastedPiece {
	at: number;
	text: string;
}

/**
 * The marks around one piece, with an id that nobody can know before: only the closing tag of the same id closes it. What
 * stands inside is made harmless first, so that it holds nothing that reads as a mark.
 */
function wrapped(piece: string): string {
	const id = randomBytes(6).toString("hex");
	return `<pasted_content id="${id}">\n${harmlessMarks(piece)}\n</pasted_content id="${id}">`;
}

/**
 * Where the pasted pieces stand in a stored text part, in order; null when that is not known (no note, or one that does not
 * fit the text), and then the whole text counts as pasted.
 */
function pastedRanges(
	part: Record<string, unknown>,
	text: string,
): [number, number][] | null {
	if (!Array.isArray(part.pasted)) return null;
	const ranges: [number, number][] = [];
	for (const piece of part.pasted as Partial<PastedPiece>[]) {
		const { at, text: words } = piece ?? {};
		if (
			typeof at !== "number" ||
			typeof words !== "string" ||
			text.slice(at, at + words.length) !== words
		)
			return null;
		if (words !== "") ranges.push([at, at + words.length]);
	}
	return ranges.sort((a, b) => a[0] - b[0]);
}

/** The text of a stored text part as Memory reads it. */
export function markedText(part: Record<string, unknown>): string {
	const text = String(part.text ?? "");
	const ranges = pastedRanges(part, text);
	if (!ranges) return wrapped(text);
	let out = "";
	let from = 0;
	for (const [start, end] of ranges) {
		if (end <= from) continue;
		const begin = Math.max(start, from);
		out +=
			harmlessMarks(text.slice(from, begin)) + wrapped(text.slice(begin, end));
		from = end;
	}
	return out + harmlessMarks(text.slice(from));
}

/** A character that belongs to a name. */
const NAME_CHAR = /[\p{L}\p{N}_-]/u;

/** Whether what stands at `i`, beside a word, makes the word part of a longer name. A full stop does when a name goes on. */
const joins = (text: string, i: number, step: 1 | -1): boolean => {
	const c = text[i] ?? "";
	return (
		NAME_CHAR.test(c) || (c === "." && NAME_CHAR.test(text[i + step] ?? ""))
	);
};

/**
 * Whether the owner typed `word` into this text part: as a whole word, whatever its case, and no letter of it pasted or
 * dropped in.
 */
export function standsTyped(
	part: Record<string, unknown>,
	word: string,
): boolean {
	const text = String(part.text ?? "");
	const ranges = pastedRanges(part, text);
	if (!ranges || word === "") return false;
	const literal = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	for (const found of text.matchAll(new RegExp(literal, "giu"))) {
		const at = found.index;
		const end = at + found[0].length;
		if (ranges.some(([start, stop]) => start < end && stop > at)) continue;
		if (joins(text, at - 1, -1) || joins(text, end, 1)) continue;
		return true;
	}
	return false;
}
