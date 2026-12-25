// The words of a search for the engines that use SQLite's full text search (FTS5): which of them are left out as too
// common, and BM25 with counts that were added up over several files.
import { wordsOf as everyWordOf } from "./score.mjs";

/** The words of a search as lib/score.mjs cuts them, each once. */
export const wordsOf = (text) => [...new Set(everyWordOf(text))];

const PAST_ASCII = /[\u{80}-\u{10FFFF}]/u;

/**
 * The tokens of a text the way the tokenizer `unicode61 remove_diacritics 2` cuts it: letters and numbers, without
 * diacritics, in lower case. The underscore parts two tokens.
 */
export const tokensOf = (text) =>
	// Most of code and of English is ASCII, which has no diacritics to take off: several times faster.
	PAST_ASCII.test(text)
		? (text
				.normalize("NFD")
				.replace(/\p{M}/gu, "")
				.toLowerCase()
				.match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [])
		: (text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

/**
 * The words that choose the pieces of a search. An OR query ranked by BM25 scores every piece that has any of its words,
 * so one common word makes it score a large part of all pieces, although a piece with only common words hardly ever comes
 * first. A word does not choose when more than `share` of the pieces have it, but always when fewer than `minDocs` do,
 * which cost little; when that leaves none, the rarest does. The other words still count in the order (`queriesOf` in
 * rank.mjs). `dfOf` gives the number of pieces that have a word.
 */
export const withoutCommon = (words, dfOf, total, { share, minDocs }) => {
	const limit = Math.max(minDocs, share * total);
	const present = words
		.map((word) => ({ word, df: dfOf(word) }))
		.filter(({ df }) => df > 0);
	const rare = present.filter(({ df }) => df <= limit);
	if (rare.length) return rare.map(({ word }) => word);
	if (!present.length) return [];
	return [present.reduce((a, b) => (b.df < a.df ? b : a)).word];
};

/** How often the tokens of `phrase` follow each other in `tokens`. */
const occurrences = (tokens, phrase) => {
	let count = 0;
	for (let at = 0; at + phrase.length <= tokens.length; at++)
		if (phrase.every((token, i) => tokens[at + i] === token)) count++;
	return count;
};

const K1 = 1.2;
const B = 0.75;

/**
 * BM25 of one piece (its tokens and their number) for the words of a search, as FTS5 computes it, but with the counts of
 * `stats`: `total` pieces of `averageTokens` tokens, and `df(word)` pieces that have a word.
 */
export const bm25 = (words, tokens, length, { total, averageTokens, df }) => {
	let score = 0;
	const norm = K1 * (1 - B + (B * length) / averageTokens);
	for (const word of words) {
		const phrase = tokensOf(word);
		const found = phrase.length ? occurrences(tokens, phrase) : 0;
		if (!found) continue;
		const has = df(word);
		// FTS5 gives a word of more than half of the pieces this much instead of nothing or less.
		const idf = Math.max(1e-6, Math.log((total - has + 0.5) / (has + 0.5)));
		score += (idf * found * (K1 + 1)) / (found + norm);
	}
	return score;
};
