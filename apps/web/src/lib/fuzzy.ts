export type FuzzyMatch = { score: number; idx: number[] };

const BOUNDARY = /[\s\-_/.·:]/;

/** Subsequence match with bonuses for substrings, word starts and consecutive characters (ported from the click dummy). */
export function fuzzy(query: string, text: string): FuzzyMatch | null {
	const q = query.toLowerCase();
	const t = text.toLowerCase();
	if (!q) return { score: 0, idx: [] };
	const at = t.indexOf(q);
	if (at >= 0) {
		const wordStart = at === 0 || BOUNDARY.test(t.charAt(at - 1));
		return {
			score: 100 - at * 2 + (wordStart ? 25 : 0) - t.length * 0.05,
			idx: Array.from({ length: q.length }, (_, i) => at + i),
		};
	}
	let qi = 0;
	let score = 0;
	let last = -2;
	const idx: number[] = [];
	for (let i = 0; i < t.length && qi < q.length; i++) {
		if (t[i] !== q[qi]) continue;
		idx.push(i);
		score +=
			1 +
			(i === 0 || BOUNDARY.test(t.charAt(i - 1)) ? 4 : 0) +
			(last === i - 1 ? 3 : 0);
		last = i;
		qi++;
	}
	return qi === q.length ? { score: score - t.length * 0.02, idx } : null;
}
