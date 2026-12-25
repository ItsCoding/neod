import { describe, expect, test } from "vitest";
import { queriesOf } from "../../scripts/memory-bench/lib/rank.mjs";
import {
	bm25,
	tokensOf,
	withoutCommon,
	wordsOf,
} from "../../scripts/memory-bench/lib/words.mjs";

describe("words of a search", () => {
	test("are those of the full text query, each once", () => {
		expect(wordsOf('say "no" - say C++ ERR_X:42')).toEqual([
			"say",
			"no",
			"C",
			"ERR_X",
			"42",
		]);
	});
	test("are cut the same way when the text is plain ASCII", () => {
		expect(tokensOf("Got ERR_X:42, C++ (v2)")).toEqual([
			"got",
			"err",
			"x",
			"42",
			"c",
			"v2",
		]);
	});
	test("are cut into the tokens of unicode61 with diacritics removed", () => {
		expect(tokensOf("Über die Straße: ERR_X:42, C++")).toEqual([
			"uber",
			"die",
			"straße",
			"err",
			"x",
			"42",
			"c",
		]);
	});
});

describe("leaving out very common words", () => {
	const counts = new Map([
		["the", 900],
		["is", 800],
		["socket", 40],
		["quokka", 0],
		["buffer", 200],
	]);
	const dfOf = (word: string) => counts.get(word) ?? 0;
	const keep = (words: string[], share = 0.1, minDocs = 0) =>
		withoutCommon(words, dfOf, 1000, { share, minDocs });

	test("leaves out what more than the share of the pieces holds", () => {
		expect(keep(["the", "socket", "is", "buffer"], 0.25)).toEqual([
			"socket",
			"buffer",
		]);
	});
	test("leaves out a word no piece holds", () => {
		expect(keep(["quokka", "socket"])).toEqual(["socket"]);
	});
	test("keeps the rarest word when all are common", () => {
		expect(keep(["the", "is"])).toEqual(["is"]);
		expect(keep(["quokka", "the"])).toEqual(["the"]);
	});
	test("leaves nothing only when no piece holds any word", () => {
		expect(keep(["quokka"])).toEqual([]);
		expect(keep([])).toEqual([]);
	});
	test("never leaves out a word of fewer pieces than the floor", () => {
		expect(keep(["the", "socket", "buffer"], 0.01, 850)).toEqual([
			"socket",
			"buffer",
		]);
	});
});

describe("BM25 with the counts of all pieces", () => {
	const stats = {
		total: 1000,
		averageTokens: 4,
		df: (word: string) => (word === "rare" ? 2 : 400),
	};
	const score = (words: string[], text: string) => {
		const tokens = tokensOf(text);
		return bm25(words, tokens, tokens.length, stats);
	};

	test("is the formula FTS5 uses, with k1 1.2 and b 0.75", () => {
		const idf = Math.log((1000 - 2 + 0.5) / 2.5);
		const tf = 2;
		const length = 1 - 0.75 + 0.75 * (4 / 4);
		expect(score(["rare"], "rare and rare too")).toBeCloseTo(
			(idf * tf * 2.2) / (tf + 1.2 * length) /* 4 tokens */,
			10,
		);
	});
	test("counts a word of several tokens only where they follow each other", () => {
		expect(score(["ERR_X"], "x then err")).toBe(0);
		expect(score(["ERR_X"], "got err x here")).toBeGreaterThan(0);
	});
	test("counts a rarer word for more", () => {
		expect(score(["rare"], "rare common")).toBeGreaterThan(
			score(["common"], "rare common"),
		);
	});
	test("gives a word in more than half of the pieces next to nothing", () => {
		const common = { ...stats, df: () => 900 };
		expect(bm25(["a"], ["a"], 1, common)).toBeLessThan(1e-5);
	});
});

describe("the queries of a search in which some words only rank", () => {
	test("is one OR query when every word chooses", () => {
		expect(queriesOf(["a", "b"], ["a", "b"])).toEqual(['"a" OR "b"']);
	});
	test("asks for the chosen pieces with and without the other words", () => {
		expect(queriesOf(["the", "socket", "is"], ["socket"])).toEqual([
			'("socket") AND ("the" OR "is")',
			'("socket") NOT ("the" OR "is")',
		]);
	});
});
