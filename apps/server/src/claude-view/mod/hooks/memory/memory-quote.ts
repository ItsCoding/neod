// What of a message a person typed, and whether a fact's quote stands in it. Pure and without imports: this file is copied
// as it is into the Claude Code plugin.
//
// Whether a message is a person's at all is decided by how it arrived (its kind, its lane, the session), never here. Here
// only what they evidently did not type is taken out of such a message. It errs towards less: a fact whose quote is not
// found stays a guess.

const PARAGRAPH_MAX = 1500;
const QUOTE_MIN = 12;
const QUOTE_MAX = 200;
/** A sentence with its surroundings. */
const TOLD_MAX = 400;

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

// ------------------------------------------------------------------------------------------------ the marks around a paste

/** A mark around what was pasted, as Claude Code and neod write it. */
const PASTE_MARK = /<(\/?)pasted_content((?:\s[^<>]*)?)>/g;

/** What a reader might take for one, however it is spelled: case, blanks, invisible and full-width characters aside. */
const skeleton = (text: string): string =>
	text
		.normalize("NFKC")
		.replace(
			/[\s_\-\p{Cf}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}]/gu,
			"",
		)
		.toLowerCase();
const LOOKS_LIKE_MARK = /<\/?pastedcontent/;
const BEGINS_LIKE_MARK = /^<\/?pastedcontent/;

/** `text` with no mark in it and nothing that looks like one: what is wrapped as pasted cannot open or close anything. */
export const harmlessMarks = (text: string): string =>
	text.replace(/[<＜﹤]/g, (open, at: number) =>
		BEGINS_LIKE_MARK.test(skeleton(text.slice(at, at + 200))) ? "‹" : open,
	);

// Where a paste stands within a sentence, the pieces left of that sentence are not what was said.
const ENDED = /(?:^|\n|[.!?…:]["'»“”)\]]*)[ \t]*$/;
const STARTS = /^[ \t]*(?:$|\n|["'«„“([]*\p{Lu})/u;
const BOUNDARY = /[.!?…:]["'»“”)\]]*\s+|\n/g;

/** The end of a sentence that a paste broke off is dropped. */
function wholeAtEnd(part: string): string {
	if (ENDED.test(part)) return part;
	const last = [...part.matchAll(BOUNDARY)].at(-1);
	return last ? part.slice(0, last.index + last[0].length) : "";
}

/** And so is the rest of one that goes on behind a paste. */
function wholeAtStart(part: string): string {
	if (STARTS.test(part)) return part;
	const end = /[.!?…]["'»“”)\]]*(?=\s|$)|\n/.exec(part);
	return end ? part.slice(end.index + end[0].length) : "";
}

/**
 * The message without what was pasted; null where the marks do not add up, then nothing of it counts as typed. A mark is
 * closed only by one with the same id, and each is there once: what stands between cannot close it.
 */
function withoutPastes(text: string): string | null {
	const marks = [...text.matchAll(PASTE_MARK)];
	if (new Set(marks.map((mark) => mark[0])).size !== marks.length) return null;
	const kept: string[] = [];
	let from = 0;
	for (let i = 0; i < marks.length; ) {
		const open = marks[i] as RegExpExecArray;
		const end = open[1]
			? -1
			: marks.findIndex((m, k) => k > i && m[1] && m[2] === open[2]);
		const close = marks[end];
		if (!close) return null;
		kept.push(text.slice(from, open.index));
		from = close.index + close[0].length;
		i = end + 1;
	}
	kept.push(text.slice(from));
	if (kept.some((part) => LOOKS_LIKE_MARK.test(skeleton(part)))) return null;
	return kept
		.map((part, i) => {
			const started = i > 0 ? wholeAtStart(part) : part;
			return i < kept.length - 1 ? wholeAtEnd(started) : started;
		})
		.join(GONE);
}

/** The paragraphs of a message that a person typed, as far as that can be told. */
export function typedPart(text: string): string {
	const typed = withoutPastes(text.replace(/\r\n?/g, "\n"));
	if (typed === null) return "";
	return withoutFences(withoutTags(typed))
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

// ------------------------------------------------------------------------------------------------- the sentence and around it

/** Questions that start like one, with or without their mark. */
const ASKS = new RegExp(
	`^(?:(?:and|so|but|also|ok|okay|hey|und|aber|dann)[ ,]+)*(?:${[
		"(?:do|does|did) (?:i|we|you|he|she|it|they|there)",
		"(?:can|could|would|will|should|shall|may|might|is|are|was|were|am|have|has|had) (?:i|we|you|he|she|it|they|there|the|this|that)",
		"(?:is|are)",
		"(?:why|how|what|when|where|which|who) (?:do|does|did|can|could|would|will|should|shall|is|are|was|were|am|have|has|about|if)",
		"(?:i wonder|i'm wondering|tell me (?:whether|if)|let me know (?:whether|if)|any reason|is there (?:a |any )?reason|stimmt (?:es|das))",
		"(?:soll|sollen|sollten|sollte|kann|kannst|können|könnte|könntest|darf|dürfen|muss|müssen|ist|sind|hast|habt|haben|hat|gibt|machen|willst|wollen) (?:ich|wir|du|ihr|sie|er|es|man)",
		"(?:warum|wieso|weshalb|wie|was|wann|wo|welche[rsmn]?|wer) (?:ist|sind|soll|sollen|kann|können|geht|hat|haben|war|waren|wird|werden|\\p{L}+ (?:ich|wir|du|man))",
	].join("|")})(?!\\p{L})`,
	"u",
);
/** A German question starts with its verb: "löschen wir …". */
const ASKS_VERB_FIRST =
	/^(?:(?:und|aber|also|ok|okay|hey)[ ,]+)*\p{L}+en (?:wir|sie)(?!\p{L})/u;
const asks = (line: string): boolean =>
	ASKS.test(line) ||
	ASKS_VERB_FIRST.test(line) ||
	/\?(?=$|[\s"'»“”)\]])/u.test(line);

/** A dot behind these ends no sentence. */
const SHORT_FORM =
	/(?<!\p{L})(?:\p{L}|e\.g|i\.e|z\.b|u\.a|d\.h|bzw|ca|vs|ggf|etc|usw|no|nr|inkl|max|min|approx)\.$/iu;

/**
 * The sentences of one paragraph; a line of a list, and what follows a line that ends in a colon, stand on their own. In
 * doubt two stay together.
 */
function sentencesOf(paragraph: string): string[] {
	const out: string[] = [];
	let from = 0;
	const ends =
		/[.!?…]+["'»“”)\]]*\s+(?=["'«„“([*-]*\s*[\p{Lu}\p{N}])|:[ \t]*\n\s*|\n(?=\s*(?:[-*•]|\d{1,2}[.)])\s)/gu;
	for (const end of paragraph.matchAll(ends)) {
		if (SHORT_FORM.test(paragraph.slice(from, end.index + 1))) continue;
		const to = end.index + end[0].length;
		out.push(paragraph.slice(from, to));
		from = to;
	}
	out.push(paragraph.slice(from));
	return out;
}

interface Sentence {
	/** One line, without invisible characters. */
	text: string;
	/** Paragraphs that a colon joins count as one. */
	paragraph: number;
	item: boolean;
}

const MARKER = /^(?:[-*•]|\d{1,2}[.)]) /;

function sentencesIn(typed: string): Sentence[] {
	const out: Sentence[] = [];
	let paragraph = 0;
	for (const block of typed.split("\n\n")) {
		if (!out.at(-1)?.text.endsWith(":")) paragraph += 1;
		for (const raw of sentencesOf(block)) {
			const text = raw
				.replace(/[\p{Cf}\p{Variation_Selector}]/gu, "")
				.replace(/[\s\p{Cc}]+/gu, " ")
				.trim();
			if (text !== "") out.push({ text, paragraph, item: MARKER.test(text) });
		}
	}
	return out;
}

/** Words by which a sentence that says no points at what comes after it. */
const AHEAD =
	/(?<!\p{L})(?:following|these|this|below|next|as follows|folgend\p{L}*|dies\p{L}*|nächst\p{L}*)(?!\p{L})/u;
const forbidsAhead = (line: string) => NO.test(line) && AHEAD.test(line);
const marks = (line: string) => line.match(/["“”„«»]/g)?.length ?? 0;

/** Whether the sentence means something else than it says alone: introduced, forbidden or quoted by what stands before. */
function turnedAround(all: Sentence[], at: number): boolean {
	const own = all[at] as Sentence;
	const before = all.slice(0, at);
	if (before.at(-1)?.text.endsWith(":")) return true;
	if (
		before.some(
			(s, i) =>
				(i === at - 1 || s.paragraph === own.paragraph) &&
				forbidsAhead(plain(s.text)),
		)
	)
		return true;
	if (own.item) {
		const lead = before.findLast((s) => !s.item);
		if (lead && (lead.text.endsWith(":") || NO.test(plain(lead.text))))
			return true;
	}
	const quoted = before
		.filter((s) => s.paragraph === own.paragraph)
		.reduce((n, s) => n + marks(s.text), 0);
	return quoted % 2 === 1 || marks(own.text) % 2 === 1;
}

/** The paragraph of the sentence, as far as it fits, whole sentences, the ones before it first. */
function around(all: Sentence[], at: number): string {
	const own = all[at] as Sentence;
	const paragraph = all.filter((s) => s.paragraph === own.paragraph);
	let from = paragraph.indexOf(own);
	let to = from + 1;
	const text = (a: number, b: number) =>
		paragraph
			.slice(a, b)
			.map((s) => s.text)
			.join(" ")
			.replace(MARKER, "");
	while (from > 0 && [...text(from - 1, to)].length <= TOLD_MAX) from -= 1;
	while (to < paragraph.length && [...text(from, to + 1)].length <= TOLD_MAX)
		to += 1;
	return text(from, to);
}

/** A whole sentence somebody typed that may be kept as their own words. */
const SENTENCE_MAX = 300;
/** A sentence that takes back the one before it. A "no" counts only where it stands for itself. */
const TAKEN_BACK =
	/^[^\p{L}]*(?:(?:oh|ah|wait|actually|eh|ach|äh|hm+)[,.!]? )*(?:(?:no|nope|nein|not)(?= ?(?:[,.!;—–-]|$))|scratch (?:that|this)|forget (?:that|this|it|about it)|never ?mind|disregard (?:that|this)|ignore (?:that|this)|strike (?:that|this)|i take (?:that|it|this) back|(?:just )?kidding|on second thoughts?|(?:lieber )?doch nicht|vergiss (?:das|es)|streich das|(?:das )?war (?:nur )?(?:ein )?(?:scherz|spaß|witz)|kommando zurück)(?![\p{L}])/iu;

/**
 * The sentence of what a person typed of `source` in which `quote` stands, as typed, or null: then nothing is kept as
 * theirs. The quote has 12 to 300 characters; its sentence has at most 300, asks nothing and means what it says where it
 * stands. Whether `source` is a person's message at all is the caller's to know.
 */
export function typedSentence(quote: string, source: string): string | null {
	const wanted = plain(quote);
	const length = [...wanted].length;
	if (length < QUOTE_MIN || length > SENTENCE_MAX) return null;
	const all = sentencesIn(typedPart(source));
	for (const [at, { text }] of all.entries()) {
		const sentence = text.replace(MARKER, "");
		const line = plain(sentence);
		if (placesOf(wanted, line).length === 0) continue;
		if ([...sentence].length > SENTENCE_MAX || asks(line)) continue;
		if (turnedAround(all, at)) continue;
		if (TAKEN_BACK.test(plain(all[at + 1]?.text.replace(MARKER, "") ?? "")))
			continue;
		return sentence;
	}
	return null;
}

export interface Said {
	/** The sentence the fact rests on, as typed. */
	sentence: string;
	/** What is kept and told: the sentence with its surroundings, as typed. */
	told: string;
}

/**
 * Where a fact that a model wrote counts as said by the owner, or null: then it does not. What is told is what they typed,
 * never the model's wording. So a person wrote the message (`byOwner`), the quote (12 to 200 characters) stands in one
 * sentence of what they typed of it, that sentence has at most 200 characters, asks nothing and means what it says where it
 * stands, every telling word of the fact is in it, and both say no or neither does.
 */
export function saidSentence(c: {
	fact: string;
	quote: string | null;
	source: string;
	byOwner: boolean;
}): Said | null {
	if (!c.byOwner || c.quote === null) return null;
	const quote = plain(c.quote);
	const length = [...quote].length;
	if (length < QUOTE_MIN || length > QUOTE_MAX) return null;
	const wanted = words(c.fact).filter(telling).map(stem);
	if (wanted.length === 0) return null;
	const factSaysNo = NO.test(plain(c.fact));
	const all = sentencesIn(typedPart(c.source));
	for (const [at, { text }] of all.entries()) {
		const sentence = text.replace(MARKER, "");
		const line = plain(sentence);
		if (placesOf(quote, line).length === 0) continue;
		if ([...sentence].length > QUOTE_MAX || asks(line)) continue;
		if (NO.test(line) !== factSaysNo || turnedAround(all, at)) continue;
		const have = new Set(words(sentence).map(stem));
		if (wanted.every((word) => have.has(word)))
			return { sentence, told: around(all, at) };
	}
	return null;
}
