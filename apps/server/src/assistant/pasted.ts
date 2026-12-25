// What of the owner's message came in by paste or drop. The composer says it; the stored message keeps it beside the
// text; Memory reads such pieces as it reads pasted text of Claude Code, inside `<pasted_content>`, so that they are never
// the owner's typed words. A message without the note (an older one, or a client that does not say) counts as pasted as a
// whole.

/** A piece and where it stands in the message's text. */
export interface PastedPiece {
	at: number;
	text: string;
}

/** One name per piece: a wrapper ends at the last closing tag of its name, and typed words lie between two pieces. */
const wrapped = (text: string, n: number) =>
	`<pasted_content_${n}>\n${text}\n</pasted_content_${n}>`;

/** The text of a stored text part as Memory reads it. */
export function markedText(part: { text?: unknown; pasted?: unknown }): string {
	const text = String(part.text ?? "");
	const whole = wrapped(text, 1);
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
	let n = 0;
	for (const [start, end] of ranges) {
		if (end <= from) continue;
		const begin = Math.max(start, from);
		out += `${text.slice(from, begin)}\n\n${wrapped(text.slice(begin, end), ++n)}\n\n`;
		from = end;
	}
	return out + text.slice(from);
}
