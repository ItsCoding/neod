import { describe, expect, test } from "vitest";
import { type Draft, EMPTY_DRAFT, piecesOf, track } from "./pasted";

// What of a draft came in by paste or drop. Made-up text only.

/** One change after the other: `[text, typed]`. */
const drafted = (...changes: [string, boolean][]): Draft =>
	changes.reduce(
		(draft, [value, typed]) => track(draft, value, typed),
		EMPTY_DRAFT,
	);
const pasted = (draft: Draft, sent = draft.value) =>
	piecesOf(draft, sent).map((piece) => piece.text);

describe("the pieces of a draft", () => {
	test("typed words are no piece", () => {
		const draft = drafted(["s", true], ["so", true], ["so be it", true]);
		expect(pasted(draft)).toEqual([]);
	});

	test("a paste is one, and typing around it does not join it", () => {
		const draft = drafted(
			["see: ", true],
			["see: a log line", false],
			["see: a log line!", true],
			["Please see: a log line!", true],
		);
		expect(piecesOf(draft, draft.value)).toEqual([
			{ at: 12, text: "a log line" },
		]);
	});

	test("an edit inside a paste stays part of it", () => {
		const draft = drafted(["a log line", false], ["a long log line", true]);
		expect(pasted(draft)).toEqual(["a long log line"]);
	});

	test("what is taken out again is gone from it", () => {
		const draft = drafted(
			["keep ", true],
			["keep this", false],
			["keep ", true],
		);
		expect(pasted(draft)).toEqual([]);
	});

	test("a change nobody typed, such as a suggestion, is a piece", () => {
		expect(pasted(EMPTY_DRAFT, "What is using my disk?")).toEqual([
			"What is using my disk?",
		]);
		const draft = drafted(["so: ", true]);
		expect(pasted(draft, "so: from elsewhere")).toEqual(["from elsewhere"]);
	});

	test("trimming for the send moves a piece with the text", () => {
		const draft = drafted(["  ", true], ["  a log  ", false]);
		expect(piecesOf(draft, "a log")).toEqual([{ at: 0, text: "a log" }]);
	});

	test("a very long typed insertion is no typing", () => {
		const long = "word ".repeat(30);
		expect(pasted(drafted([long, true]))).toEqual([long]);
	});
});
