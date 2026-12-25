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
	/(?<![\p{L}\p{N}])(?:not|no|never|none|nobody|nothing|neither|nor|without|cannot|(?:do|does|did|is|are|was|were|wo|ca|should|must|would|could|have|has|had)n'?t|nicht|nie|niemals|nirgends|weder|keine?[mnrs]?|ohne|nein)(?![\p{L}\p{N}])/u;

/** Words that carry no name, number or claim of their own, English and German. Every other word of a fact is `telling`. */
const FILLER = new Set(
	`a an the and or of to in on at by for with from into onto as is are was were be been being am it its this that these those
	there here then than so we i you he she they them their our my your his her me us one do does did can could will would
	should must may might shall have has had let s t ca wo
	der die das den dem des ein eine einen einem einer eines und oder aber wir ich du er sie es ihr uns unser mein dein sein zu
	im an am auf von vom mit für bei beim zur zum über unter ist sind war waren wird werden wurde dass damit dann da auch so als
	wie man hat haben soll sollen muss müssen kann können darf dürfen`.split(
		/\s+/,
	),
);

/** The words of a text, with `n't` written out. */
const words = (text: string): string[] =>
	(
		plain(text)
			.replace(/n't(?!\p{L})/gu, " not")
			.match(/[\p{L}\p{N}._-]+/gu) ?? []
	)
		.map((word) => word.replace(/^[._-]+|[._-]+$/g, ""))
		.filter(Boolean);
/** A no is compared on its own, so it is not among the words. */
const telling = (word: string) => !FILLER.has(word) && !NO.test(word);

const ENDINGS = "ungen ings ing ung ed es en er em st e s n t".split(/ /);

/** A word without the endings of its forms, roughly, for English and German. A name with a digit or a dot stays. */
function stem(word: string): string {
	if (/[\p{N}._-]/u.test(word)) return word;
	let out = word
		.replaceAll("ä", "a")
		.replaceAll("ö", "o")
		.replaceAll("ü", "u")
		.replaceAll("ß", "ss");
	for (;;) {
		const end = ENDINGS.find(
			(e) => out.length - e.length >= 3 && out.endsWith(e),
		);
		if (!end) return out;
		out = out.slice(0, -end.length).replace(/([^aeiou])\1$/, "$1");
	}
}

/** Questions that start like one, with or without their mark. */
const ASKS = new RegExp(
	`^(?:(?:and|so|but|also|ok|okay|hey|und|aber|dann)[ ,]+)*(?:${[
		"(?:do|does|did) (?:i|we|you|he|she|it|they|there)",
		"(?:can|could|would|will|should|shall|may|might|is|are|was|were|am|have|has|had) (?:i|we|you|he|she|it|they|there|the|this|that)",
		"(?:why|how|what|when|where|which|who) (?:do|does|did|can|could|would|will|should|shall|is|are|was|were|am|have|has|about)",
		"(?:soll|sollen|sollten|sollte|kann|kannst|können|könnte|könntest|darf|dürfen|muss|müssen|ist|sind|hast|habt|haben|hat|gibt|machen|willst|wollen) (?:ich|wir|du|ihr|sie|er|es|man)",
		"(?:warum|wieso|weshalb|wie|was|wann|wo|welche[rsmn]?|wer) (?:ist|sind|soll|sollen|kann|können|geht|hat|haben|war|waren|wird|werden|\\p{L}+ (?:ich|wir|du|man))",
	].join("|")})(?!\\p{L})`,
	"u",
);
const asks = (line: string): boolean =>
	ASKS.test(line) || /\?(?=$|[\s"'»“”)\]])/u.test(line);

/** A dot behind these ends no sentence. */
const SHORT_FORM =
	/(?<!\p{L})(?:\p{L}|e\.g|i\.e|z\.b|u\.a|d\.h|bzw|ca|vs|ggf|etc|usw|no|nr|inkl|max|min|approx)\.$/iu;

/** The sentences of one paragraph. In doubt two stay together: a longer sentence keeps more of what was meant. */
function sentencesOf(paragraph: string): string[] {
	const out: string[] = [];
	let from = 0;
	const ends = /[.!?…]+["'»“”)\]]*\s+(?=["'«„“([*-]*\s*[\p{Lu}\p{N}])/gu;
	for (const end of paragraph.matchAll(ends)) {
		if (SHORT_FORM.test(paragraph.slice(from, end.index + 1))) continue;
		const to = end.index + end[0].length;
		out.push(paragraph.slice(from, to));
		from = to;
	}
	out.push(paragraph.slice(from));
	return out;
}

/** The paragraphs of a typed text; one that ends in a colon belongs to the one after it. */
function paragraphsOf(typed: string): string[] {
	const out: string[] = [];
	for (const paragraph of typed.split("\n\n")) {
		const last = out.at(-1);
		if (last?.endsWith(":")) out[out.length - 1] = `${last}\n${paragraph}`;
		else out.push(paragraph);
	}
	return out;
}

/**
 * The sentence in which a fact that a model wrote counts as the owner's word, or null: then it does not. What is told as
 * the owner's is this sentence, as typed, never the model's wording. So a person wrote the message (`byOwner`), the quote
 * (12 to 200 characters) stands in one sentence of what they typed of it, that sentence has at most 200 characters and asks
 * nothing, every telling word of the fact is in it, and both say no or neither does.
 */
export function saidSentence(c: {
	fact: string;
	quote: string | null;
	source: string;
	byOwner: boolean;
}): string | null {
	if (!c.byOwner || c.quote === null) return null;
	const quote = plain(c.quote);
	const length = [...quote].length;
	if (length < QUOTE_MIN || length > QUOTE_MAX) return null;
	const wanted = words(c.fact).filter(telling).map(stem);
	if (wanted.length === 0) return null;
	const factSaysNo = NO.test(plain(c.fact));
	for (const paragraph of paragraphsOf(typedPart(c.source)))
		for (const sentence of sentencesOf(paragraph)) {
			const told = sentence
				.replace(/[\p{Cf}\p{Variation_Selector}]/gu, "")
				.replace(/[\s\p{Cc}]+/gu, " ")
				.trim()
				.replace(/^(?:[-*•]|\d{1,2}[.)]) /, "");
			const line = plain(told);
			if (placesOf(quote, line).length === 0) continue;
			if ([...told].length > QUOTE_MAX || asks(line)) continue;
			if (NO.test(line) !== factSaysNo) continue;
			const have = new Set(words(told).map(stem));
			if (wanted.every((word) => have.has(word))) return told;
		}
	return null;
}
