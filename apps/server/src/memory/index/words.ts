// The words of a search. Only plain words ever reach a store: nothing of a question is taken as search syntax.

const WORD = /[\p{L}\p{M}\p{N}_]+/gu;
/** A search looks for at most this many words. */
const MOST_WORDS = 32;

/** Every word of the text, each once (whatever its case), in the order of the text. */
function everyWord(text: string): string[] {
	const words = new Map<string, string>();
	for (const [word] of text.matchAll(WORD)) {
		const lower = word.toLowerCase();
		if (!words.has(lower)) words.set(lower, word);
	}
	return [...words.values()];
}

export const wordsOf = (text: string): string[] =>
	everyWord(text).slice(0, MOST_WORDS);

/** A word as it is compared: in lower case and without diacritics. */
export const foldWord = (word: string): string =>
	word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The text as the word index cuts it: folded runs of letters and numbers, without `_`. */
export const tokensOf = (text: string): string[] =>
	foldWord(text).match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [];

// ---------------------------------------------------------------------------------------------------- which words choose
//
// A rule that stands on its own here and is switched off: in a longer question, asked by meaning too, only the words
// that name something are searched for as words, and meaning finds what the others ask about. Measured with
// scripts/memory-bench/neod-search.mjs (40 questions, 50,000 pieces) it found 29 of them in the first 10 against 27 with
// every word for a question in one language, and 30 against 31 asked in both: not enough of a difference to keep it.

const NAMES_ONLY = false;
/** A question of so many words or fewer is searched with all of them. */
const SHORT_QUESTION = 3;

/** A digit, an underscore, or a capital that is not the first letter. */
const NAME_SIGN = /[\p{N}_]|.\p{Lu}/u;
const QUOTED =
	/"([^"\n]*)"|`([^`\n]*)`|„([^“”"\n]*)[“”"]|“([^”\n]*)”|«([^»\n]*)»|(?<![\p{L}\p{N}])'([^'\n]+)'(?![\p{L}\p{N}])/gu;
const JOINED = /[\p{L}\p{M}\p{N}_]+(?:[./-][\p{L}\p{M}\p{N}_]+)+/gu;

/** The words of a question that name something, in lower case. */
function namesIn(q: string): Set<string> {
	const names = new Set<string>();
	const add = (text: string) => {
		for (const [word] of text.matchAll(WORD)) names.add(word.toLowerCase());
	};
	for (const [word] of q.matchAll(WORD)) if (NAME_SIGN.test(word)) add(word);
	for (const [, ...quoted] of q.matchAll(QUOTED)) add(quoted.join(" "));
	// `neo.service`, `src/main`, `re-read`; but not an abbreviation of single letters such as `e.g.`
	for (const [joined] of q.matchAll(JOINED))
		if (joined.split(/[./-]/).some((part) => part.length > 1)) add(joined);
	return names;
}

/**
 * The words to search for. `meaning`: the question is searched by meaning as well. A longer question may then name nothing,
 * which gives no word.
 */
export function wordsForSearch(
	q: string,
	meaning: boolean,
	{ namesOnly = NAMES_ONLY }: { namesOnly?: boolean } = {},
): string[] {
	const words = everyWord(q);
	if (!meaning || !namesOnly || words.length <= SHORT_QUESTION)
		return words.slice(0, MOST_WORDS);
	const names = namesIn(q);
	return words
		.filter((word) => names.has(word.toLowerCase()))
		.slice(0, MOST_WORDS);
}
