// The queries of a word search and the join of two rankings, for the engines that have neither of their own.
import { anyOf } from "./score.mjs";

/**
 * The FTS5 queries of a search whose pieces only the `choosing` words pick, while BM25 ranks them with all `words`: the
 * pieces with a choosing word that also have another word, and those that have no other. No piece is in both.
 */
export const queriesOf = (words, choosing) => {
	const others = words.filter((word) => !choosing.includes(word));
	if (!others.length) return [anyOf(choosing)];
	return ["AND", "NOT"].map(
		(join) => `(${anyOf(choosing)}) ${join} (${anyOf(others)})`,
	);
};

/** Joins rankings of ids: each place adds 1 / (k + place), the first place being 1. Best first, as `{ id, score }`. */
export const reciprocalRank = (rankings, k = 60) => {
	const scores = new Map();
	for (const ranking of rankings)
		ranking.forEach((id, at) => {
			scores.set(id, (scores.get(id) ?? 0) + 1 / (k + at + 1));
		});
	return [...scores]
		.map(([id, score]) => ({ id, score }))
		.sort((a, b) => b.score - a.score);
};
