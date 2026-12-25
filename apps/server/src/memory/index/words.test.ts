import { describe, expect, it } from "vitest";
import { tokensOf, wordsForSearch, wordsOf } from "./words.js";

describe("wordsOf", () => {
	it("gives runs of letters, marks, numbers and underscores, each once", () => {
		expect(wordsOf("Der Fehler: der Fehler in neo_host-2, Ärger!")).toEqual([
			"Der",
			"Fehler",
			"in",
			"neo_host",
			"2",
			"Ärger",
		]);
		expect(wordsOf("Äh".normalize("NFD"))).toHaveLength(1);
		expect(wordsOf("... !?")).toEqual([]);
	});

	it("gives at most 32", () => {
		const many = Array.from({ length: 50 }, (_, i) => `w${i}`).join(" ");
		expect(wordsOf(many)).toHaveLength(32);
	});

	it("makes plain words of quotes and search operators", () => {
		expect(wordsOf('") OR text:*')).toEqual(["OR", "text"]);
		expect(wordsOf("NEAR(a b) -c *")).toEqual(["NEAR", "a", "b", "c"]);
	});
});

describe("tokensOf", () => {
	it("folds case and diacritics and parts at the underscore", () => {
		expect(tokensOf("Ärger in neo_Host")).toEqual([
			"arger",
			"in",
			"neo",
			"host",
		]);
	});
});

describe("wordsForSearch", () => {
	it("searches all words of a short question", () => {
		expect(wordsForSearch("why is it", true)).toEqual(["why", "is", "it"]);
		expect(wordsForSearch("disk full", true)).toEqual(["disk", "full"]);
	});

	const namesOnly = { namesOnly: true };

	it("searches every word of a long question as it stands", () => {
		expect(wordsForSearch("why does neo.service stop", true)).toEqual([
			"why",
			"does",
			"neo",
			"service",
			"stop",
		]);
	});

	it("searches only the names of a long question, when the rule is on", () => {
		const words = (q: string) => wordsForSearch(q, true, namesOnly);
		expect(words("why do I get ECONNREFUSED after the update")).toEqual([
			"ECONNREFUSED",
		]);
		expect(words("why does neo.service stop at night")).toEqual([
			"neo",
			"service",
		]);
		expect(words("how does the useSearch hook work")).toEqual(["useSearch"]);
		expect(words('where did we see "no space left" last week')).toEqual([
			"no",
			"space",
			"left",
		]);
		expect(words("what did `rsync` print on the box")).toEqual(["rsync"]);
		expect(words("wo steht „kein Platz“ im Protokoll")).toEqual([
			"kein",
			"Platz",
		]);
		expect(words("what was in 'compose' the other day")).toEqual(["compose"]);
		expect(words("who set max_old and port 8080 here")).toEqual([
			"max_old",
			"8080",
		]);
		expect(words("when did we touch src/main and re-read it")).toEqual([
			"src",
			"main",
			"re",
			"read",
		]);
	});

	it("may find no name at all", () => {
		expect(
			wordsForSearch(
				"why does the machine get so slow at night",
				true,
				namesOnly,
			),
		).toEqual([]);
		// a capital at the start, abbreviations and apostrophes name nothing
		expect(
			wordsForSearch(
				"Wann war z.B. das Backup e.g. so langsam",
				true,
				namesOnly,
			),
		).toEqual([]);
		expect(
			wordsForSearch(
				"the users' files and the servers' logs are gone",
				true,
				namesOnly,
			),
		).toEqual([]);
	});

	it("searches all words without meaning", () => {
		expect(wordsForSearch("why does neo.service stop at night", false)).toEqual(
			["why", "does", "neo", "service", "stop", "at", "night"],
		);
	});

	it("finds a name behind the 32nd word", () => {
		const long = `${Array.from({ length: 40 }, (_, i) => `word${"x".repeat(i)}`).join(" ")} ECONNRESET`;
		expect(wordsForSearch(long, true, namesOnly)).toEqual(["ECONNRESET"]);
	});
});
