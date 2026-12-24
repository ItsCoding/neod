// What of a message a person typed, and whether a fact's quote stands in it. Pure and without imports: this file is copied
// as it is into the Claude Code plugin.
//
// Whether a message is a person's at all is decided by how it arrived (its kind, its lane, the session), never here. Here
// only what they evidently did not type is taken out of such a message. It errs towards less: a fact whose quote is not
// found stays a guess.

const PARAGRAPH_MAX = 1500;
const QUOTE_MIN = 12;
const QUOTE_MAX = 200;

/** A paragraph break: nothing can be quoted across what was taken out. */
const GONE = "\n\n";

/** Removes every block of one tag name. */
function withoutTag(text: string, name: string): string {
	const opening = new RegExp(`<${name}(?=[\\s>/])[^<>]*(?<!/)>`, "i");
	const closing = new RegExp(`</${name}(?=[\\s>])[^<>]*>`, "gi");
	const closes = () => [...text.matchAll(closing)];
	let ends = closes();
	// a closing tag before any opening one: a cut took the start
	const first = opening.exec(text)?.index ?? text.length;
	const stray = ends.filter((end) => end.index < first).at(-1);
	if (stray) {
		text = GONE + text.slice(stray.index + stray[0].length);
		ends = closes();
	}
	const start = opening.exec(text);
	if (!start) return text;
	// to the last closing tag: what a pasted text says about where it ends counts for nothing
	const end = ends.at(-1);
	if (end)
		return (
			text.slice(0, start.index) + GONE + text.slice(end.index + end[0].length)
		);
	// a lone `<word>` may be typed, a lone wrapper is one a program wrote
	return /[-_]/.test(name) ? text.slice(0, start.index) : text;
}

function withoutTags(text: string): string {
	const names = new Set(
		[...text.matchAll(/<\/?([A-Za-z][A-Za-z0-9_-]*)(?=[\s>/])/g)].map((m) =>
			(m[1] as string).toLowerCase(),
		),
	);
	// wrappers first: what they hold does not decide what else goes
	const ordered = [...names].sort(
		(a, b) => Number(/[-_]/.test(b)) - Number(/[-_]/.test(a)),
	);
	return ordered.reduce(withoutTag, text);
}

/** Removes fenced code; a fence that is never closed takes the rest. */
function withoutFences(text: string): string {
	const marks = /`{3,}|~{3,}/g;
	let out = "";
	let from = 0;
	for (let open = marks.exec(text); open; open = marks.exec(text)) {
		out += text.slice(from, open.index) + GONE;
		let close = marks.exec(text);
		while (
			close &&
			(close[0][0] !== open[0][0] || close[0].length < open[0].length)
		)
			close = marks.exec(text);
		if (!close) return out;
		from = close.index + close[0].length;
	}
	return out + text.slice(from);
}

/** The paragraphs of a message that a person typed, as far as that can be told. */
export function typedPart(text: string): string {
	return withoutFences(withoutTags(text.replace(/\r\n?/g, "\n")))
		.replace(/^[ \t]*>.*$/gm, "")
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter((p) => p !== "" && p.length <= PARAGRAPH_MAX)
		.join("\n\n");
}

/** One line, without invisible characters, in small letters. */
const plain = (text: string): string =>
	text
		.replace(/[\p{Cf}\p{Variation_Selector}]/gu, "")
		.replace(/[\s\p{Cc}]+/gu, " ")
		.replaceAll("’", "'")
		.trim()
		.toLowerCase();

const PART_OF_WORD = /[\p{L}\p{N}_]/u;

/** Where `quote` stands in `text` as whole words; both `plain`. */
function placesOf(quote: string, text: string): number[] {
	const found: number[] = [];
	for (
		let at = text.indexOf(quote);
		at >= 0;
		at = text.indexOf(quote, at + 1)
	) {
		const before = text[at - 1] ?? "";
		const after = text[at + quote.length] ?? "";
		if (PART_OF_WORD.test(before) && PART_OF_WORD.test(quote[0] as string))
			continue;
		if (
			PART_OF_WORD.test(after) &&
			PART_OF_WORD.test(quote[quote.length - 1] as string)
		)
			continue;
		found.push(at);
	}
	return found;
}

/** Whether `quote` stands in `text` as it is, spacing and capitals aside. */
export function standsIn(quote: string, text: string): boolean {
	const wanted = plain(quote);
	return wanted !== "" && placesOf(wanted, plain(text)).length > 0;
}

const NO =
	/(?<![\p{L}\p{N}])(?:not|no|never|none|nobody|nothing|without|cannot|(?:do|does|did|is|are|was|were|wo|ca|should|must|would|could|have|has)n'?t|nicht|nie|niemals|nirgends|keine?[mnrs]?|ohne|nein)(?![\p{L}\p{N}])/u;

/**
 * Whether the sentence around a quote says no where the quote does not: in the sentence before it, or in the rest of its
 * clause. Such a quote may say the opposite of what was typed.
 */
function negatedOutside(text: string, at: number, length: number): boolean {
	const before = text
		.slice(0, at)
		.split(/[.!?;:] /)
		.at(-1) as string;
	const after = text.slice(at + length).split(/[.!?;:](?: |$)|,| [—–-] |\(/)[0];
	return NO.test(before) || NO.test(after as string);
}

/** The words of a text; `telling` ones have 4 characters or more, or hold a digit, `.`, `_` or `-`. */
const words = (text: string): string[] =>
	(plain(text).match(/[\p{L}\p{N}._-]+/gu) ?? [])
		.map((word) => word.replace(/^[._-]+|[._-]+$/g, ""))
		.filter(Boolean);
const telling = (word: string) =>
	[...word].length >= 4 || /[\p{N}._-]/u.test(word);

/**
 * `said`: a person wrote the message (`byOwner`), the quote (12 to 200 characters) stands in what they typed of it, and at
 * least half of the fact's telling words are in the quote. Anything else is a guess. This shows that the words were typed,
 * not that the fact reads them right.
 */
export function levelFromQuote(c: {
	fact: string;
	quote: string | null;
	source: string;
	byOwner: boolean;
}): "said" | "guess" {
	if (!c.byOwner || c.quote === null) return "guess";
	const quote = plain(c.quote);
	const length = [...quote].length;
	if (length < QUOTE_MIN || length > QUOTE_MAX) return "guess";
	const wanted = words(c.fact).filter(telling);
	const have = new Set(words(quote));
	const shared = wanted.filter((word) => have.has(word)).length;
	if (wanted.length === 0 || shared * 2 < wanted.length) return "guess";
	const factSaysNo = NO.test(plain(c.fact));
	const typed = typedPart(c.source)
		.split("\n\n")
		.map(plain)
		.some((paragraph) =>
			placesOf(quote, paragraph).some(
				(at) => factSaysNo || !negatedOutside(paragraph, at, quote.length),
			),
		);
	return typed ? "said" : "guess";
}
