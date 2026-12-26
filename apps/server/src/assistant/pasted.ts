// What of the owner's message came in by paste or drop. The composer says it; the stored message keeps it beside the
// text; Memory reads such pieces as it reads pasted text of Claude Code, inside `<pasted_content>` marks, so that they are never
// the owner's typed words. A message without the note (an older one, or a client that does not say) counts as pasted as a
// whole.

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

/** The text of a stored text part as Memory reads it. */
export function markedText(part: Record<string, unknown>): string {
	const text = String(part.text ?? "");
	const whole = wrapped(text);
	if (!Array.isArray(part.pasted)) return whole;
	const ranges: [number, number][] = [];
	for (const piece of part.pasted as Partial<PastedPiece>[]) {
		const { at, text: words } = piece ?? {};
		if (
			typeof at !== "number" ||
			typeof words !== "string" ||
			text.slice(at, at + words.length) !== words
		)
			return whole;
		if (words !== "") ranges.push([at, at + words.length]);
	}
	ranges.sort((a, b) => a[0] - b[0]);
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
