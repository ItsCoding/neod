// How many pieces have a word, asked from the vocabulary of an FTS5 table named `words`.
import { tokensOf } from "./words.mjs";

/**
 * `df(word)` is the number of rows that have the word; for a word of several tokens, that of its rarest one, which is the
 * most that can have all of them one after the other. Counting reads the whole list of a token, so it is kept: until
 * `clear()`, or until `changed` has seen 1 % of the rows.
 */
export const wordCounts = (db) => {
	// A table of this connection only: nothing is written.
	db.exec(
		"create virtual table temp.vocabulary using fts5vocab('main', 'words', 'row')",
	);
	const lookup = db
		.prepare("select doc from temp.vocabulary where term = ?")
		.pluck();
	const kept = new Map();
	let written = 0;
	const clear = () => {
		kept.clear();
		written = 0;
	};
	const ofToken = (token) => {
		let count = kept.get(token);
		if (count === undefined) {
			count = lookup.get(token) ?? 0;
			if (kept.size >= 100_000) kept.clear();
			kept.set(token, count);
		}
		return count;
	};
	return {
		df(word) {
			const tokens = tokensOf(word);
			return tokens.length ? Math.min(...tokens.map(ofToken)) : 0;
		},
		changed(rows, total) {
			written += rows;
			if (written > total / 100) clear();
		},
		clear,
	};
};
