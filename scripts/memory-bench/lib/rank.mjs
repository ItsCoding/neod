// The words of a search and the join of two rankings, for the engines that have neither of their own.

/**
 * A query for the word search of SQLite (FTS5): the words of the text, each quoted and named once, any of them. A quoted
 * word is never read as syntax. Empty when the text has no word.
 */
export const ftsQuery = (text) =>
	[...new Set(text.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [])]
		.map((word) => `"${word}"`)
		.join(" OR ");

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
