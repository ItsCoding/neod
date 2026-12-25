// How a search is judged: hits count per path, not per piece, and a question is answered when one of its expected paths is
// among the first 10. Also the words-only search of the baseline and the join of two rankings.
import { createHash } from "node:crypto";

export const wordsOf = (text) => text.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];

/** A query for the word search (SQLite FTS5) for any of the words, each quoted. Empty without words. */
export const anyOf = (words) => words.map((word) => `"${word}"`).join(" OR ");

/** A query for any word of the text. */
export const ftsQuery = (text) => anyOf(wordsOf(text));

/**
 * The words that can name something: in at least one of the `pieces` pieces and in at most 0.1 % of them. `countOf` says
 * in how many a word is.
 */
export const rareWords = (words, countOf, pieces) => {
	const most = Math.max(1, Math.floor(pieces / 1000));
	return words.filter((word) => {
		const count = countOf(word);
		return count >= 1 && count <= most;
	});
};

/**
 * The paths of a ranking of pieces (`{ path, score, lang }`, best first) balanced by language: the best of German, of
 * English and of code are taken in turns, in each turn the better score first. A piece of unclear language competes in all
 * three.
 */
export const takeTurns = (ranked, most = 100) => {
	const lists = ["de", "en", "code"].map((language) => {
		const seen = new Set();
		const list = [];
		for (const hit of ranked) {
			if (hit.lang !== language && hit.lang !== "unclear") continue;
			if (seen.has(hit.path)) continue;
			seen.add(hit.path);
			list.push(hit);
			if (list.length === most) break;
		}
		return list;
	});
	const paths = new Set();
	for (let turn = 0; turn < most; turn++) {
		const round = lists.flatMap((list) => (list[turn] ? [list[turn]] : []));
		for (const hit of round.sort((a, b) => b.score - a.score))
			paths.add(hit.path);
		if (paths.size >= most) break;
	}
	return [...paths].slice(0, most);
};

/** The paths in the order of their first piece. */
export const rankedPaths = (paths) => [...new Set(paths)];

/** Joins rankings of ids: each place adds weight / (k + place), the first place being 1. */
export const reciprocalRank = (rankings, k = 60, weights = []) => {
	const scores = new Map();
	rankings.forEach((ranking, list) => {
		ranking.forEach((id, at) => {
			const share = (weights[list] ?? 1) / (k + at + 1);
			scores.set(id, (scores.get(id) ?? 0) + share);
		});
	});
	return [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
};

/** Per group (`<language of the question>-<kind of the target>`) and for all: found in the first 10, mean reciprocal rank. */
export const measureGroups = (queries, rankings) => {
	const groups = {};
	queries.forEach((query, i) => {
		const at = rankings[i]
			.slice(0, 10)
			.findIndex((path) => query.expect.includes(path));
		for (const name of [`${query.lang}-${query.target}`, "all"]) {
			groups[name] ??= { queries: 0, found10: 0, mrr10: 0 };
			const group = groups[name];
			group.queries++;
			if (at >= 0) {
				group.found10++;
				group.mrr10 += 1 / (at + 1);
			}
		}
	});
	for (const group of Object.values(groups))
		group.mrr10 = Math.round((group.mrr10 / group.queries) * 1000) / 1000;
	return groups;
};

/** The expected paths that are not in `paths`, in the order of the queries. */
export const missingPaths = (queries, paths) =>
	queries.flatMap((query) => query.expect.filter((path) => !paths.has(path)));

/**
 * The ids in the order of a hash of their number: the first part of it is spread over the whole corpus, so that each project
 * and each kind has its share in it.
 */
export const hashOrder = (ids) =>
	ids
		.map((id) => ({
			id,
			key: createHash("sha256").update(`${id}`).digest("hex"),
		}))
		.sort((a, b) => (a.key < b.key ? -1 : 1))
		.map(({ id }) => id);

/**
 * Which pieces quality is measured on: every piece of an expected path, and as many others as `size` leaves room for, the
 * first ones in `hashOrder`. `paths[id]` is the path of piece `id`; the result is in the order of the ids.
 */
export const selectEval = (paths, expected, size) => {
	const chosen = [];
	const others = [];
	paths.forEach((path, id) => {
		(expected.has(path) ? chosen : others).push(id);
	});
	if (chosen.length > size)
		throw new Error(
			`${chosen.length} expected pieces do not fit into ${size} pieces`,
		);
	for (const id of hashOrder(others).slice(0, size - chosen.length))
		chosen.push(id);
	return chosen.sort((a, b) => a - b);
};
