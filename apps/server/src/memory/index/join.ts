import type { Lang } from "./language.js";
import { foldWord } from "./words.js";

// What a search makes of the store's rankings: one ranking of pieces, and for each piece that is shown the passage of its
// text with the found words marked.

export interface Ranked {
	session: string;
	number: number;
	part: number;
	lang: Lang;
	/** Higher is better. */
	score: number;
}

const LANGUAGES = ["de", "en", "code"] as const;

const keyOf = (hit: Ranked) =>
	JSON.stringify([hit.session, hit.number, hit.part]);

/** The first hit of each key, in order. */
function once<H extends Ranked>(hits: H[]): H[] {
	const seen = new Map<string, H>();
	for (const hit of hits) if (!seen.has(keyOf(hit))) seen.set(keyOf(hit), hit);
	return [...seen.values()];
}

/**
 * A ranking balanced by language: the best of German, of English and of code are taken in turns, in each turn the better
 * score first. A piece of unclear language competes in all three. As measured (`takeTurns` in
 * scripts/memory-bench/lib/score.mjs).
 */
function takeTurns<H extends Ranked>(ranked: H[]): H[] {
	const lists = LANGUAGES.map((lang) =>
		ranked.filter((hit) => hit.lang === lang || hit.lang === "unclear"),
	);
	const longest = Math.max(...lists.map((list) => list.length));
	const taken: H[] = [];
	for (let turn = 0; turn < longest; turn++) {
		const round = lists.flatMap((list) => list.slice(turn, turn + 1));
		taken.push(...round.sort((a, b) => b.score - a.score));
	}
	return once(taken);
}

/**
 * Joins the rankings of a search by meaning (one for each language the question was asked in) and the ranking by words:
 * each place adds 1 / (k + place), the first being 1. Gives at most `most` hits, best first, each key once, with that sum
 * as the score.
 */
export function joinHits<H extends Ranked>(
	meaning: H[][],
	words: H[],
	{ balance = false, k = 60, most = 200 } = {},
): H[] {
	const joined = new Map<string, H>();
	const rankings = [
		...meaning.map((list) => (balance ? takeTurns(list) : list)),
		words,
	];
	for (const ranking of rankings)
		for (const [at, hit] of once(ranking).entries()) {
			const key = keyOf(hit);
			const before = joined.get(key);
			const score = (before?.score ?? 0) + 1 / (k + at + 1);
			joined.set(key, { ...(before ?? hit), score });
		}
	return [...joined.values()].sort((a, b) => b.score - a.score).slice(0, most);
}

const WORD = /[\p{L}\p{M}\p{N}_]+/gu;
const MOST_MARKS = 200;
/** How far an end of a passage is moved to fall between two words. */
const SLACK = 40;

/** Where the words stand in the text: whole words, and the parts of a word joined by `_`, as the word search cuts them. */
function marksOf(text: string, words: string[]): [number, number][] {
	const wanted = new Set(words.map(foldWord));
	const marks: [number, number][] = [];
	if (wanted.size === 0) return marks;
	for (const match of text.matchAll(WORD)) {
		const [word] = match;
		if (wanted.has(foldWord(word))) {
			marks.push([match.index, match.index + word.length]);
			continue;
		}
		if (!word.includes("_")) continue;
		for (const part of word.matchAll(/[^_]+/g))
			if (wanted.has(foldWord(part[0]))) {
				const from = match.index + part.index;
				marks.push([from, from + part[0].length]);
			}
	}
	return marks;
}

const splitsPair = (text: string, at: number) =>
	/[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(at - 1, at + 1));

/** At most `max` units of the text around the first marked word (else its beginning), and the marks inside them. */
export function passageOf(
	text: string,
	words: string[],
	max = 300,
): { text: string; marks: [number, number][] } {
	const found = marksOf(text, words);
	const first = found[0];
	let start = 0;
	let end = text.length;
	if (text.length > max) {
		if (first) {
			const [from, to] = first;
			// a quarter of the passage stands before the word, more when the text ends soon after it
			start = Math.max(
				0,
				Math.min(from - Math.floor(max / 4), text.length - max),
			);
			if (to > start + max) start = from;
			if (start > 0) {
				const gap = text.slice(start - 1, Math.min(from, start + SLACK));
				const space = gap.search(/\s/);
				if (space >= 0) start += space;
				else if (splitsPair(text, start)) start += 1;
			}
		}
		end = Math.min(text.length, start + max);
		if (end < text.length) {
			const least = Math.max(first?.[1] ?? 0, end - SLACK);
			const tail = text.slice(least, end);
			const space = Math.max(tail.lastIndexOf(" "), tail.lastIndexOf("\n"));
			if (space >= 0) end = least + space + 1;
			else if (splitsPair(text, end)) end -= 1;
		}
	}
	const marks = found
		// the first mark stays, cut short, when its word is longer than the passage
		.filter(([from, to]) => from >= start && (to <= end || from === first?.[0]))
		.filter(([from]) => from < end)
		.slice(0, MOST_MARKS)
		.map(([from, to]): [number, number] => [
			from - start,
			Math.min(to, end) - start,
		]);
	return { text: text.slice(start, end), marks };
}
