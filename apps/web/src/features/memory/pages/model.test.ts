import { memoryTextHash } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	duplicatesOwned,
	flagsOf,
	historyRows,
	ownedNodes,
	refIds,
	shownParagraphs,
	sourceOrder,
} from "./model";
import { change, pageView, paragraph } from "./test-fixtures";

const ref = (id: string) => ({
	type: "memory_paragraph",
	paragraph: id,
	children: [{ text: "" }],
});

describe("what a page shows", () => {
	test("a paragraph the owner took off is not shown, though the server still holds its row", () => {
		const view = pageView({
			paragraphs: [paragraph({ id: "a" }), paragraph({ id: "b" })],
			removed: ["b"],
		});
		expect([...shownParagraphs(view).keys()]).toEqual(["a"]);
	});

	test("sources are numbered as the page names them, each once", () => {
		const view = pageView({
			paragraphs: [
				paragraph({ id: "a", facts: ["f2", "f1"] }),
				paragraph({ id: "b", facts: ["f1", "f3"] }),
				paragraph({ id: "c", facts: ["f9"] }),
			],
			removed: ["c"],
		});
		expect(sourceOrder(["b", "a", "c", "gone"], shownParagraphs(view))).toEqual(
			["f1", "f3", "f2"],
		);
	});

	test("the references of a document, in its order, however deep", () => {
		expect(
			refIds([
				ref("a"),
				{ type: "column", children: [ref("b"), { text: "x" }] },
				{ type: "p", children: [{ text: "y" }] },
			]),
		).toEqual(["a", "b"]);
	});
});

describe("a reference that leaves its place becomes the owner's text", () => {
	const textOf = (id: string) => (id === "a" ? "neod wrote this." : undefined);

	test("it turns into a paragraph that says what it came from", () => {
		expect(ownedNodes([ref("a")], textOf)).toEqual([
			{ type: "p", from: "a", children: [{ text: "neod wrote this." }] },
		]);
	});

	test("one whose words are not on this page is left out", () => {
		expect(ownedNodes([ref("x"), { text: "kept" }], textOf)).toEqual([
			{ text: "kept" },
		]);
		expect(
			ownedNodes([{ type: "column", children: [ref("x")] }], textOf),
		).toEqual([{ type: "column", children: [{ text: "" }] }]);
	});

	test("only a second reference to a paragraph is turned, a moved one stays", () => {
		const present = new Set(["a"]);
		expect(duplicatesOwned([ref("a")], present, textOf)).toEqual([
			{ type: "p", from: "a", children: [{ text: "neod wrote this." }] },
		]);
		expect(duplicatesOwned([ref("z")], present, textOf)).toEqual([ref("z")]);
	});
});

describe("disagreements", () => {
	test("one stands at the sentence while it still reads so", () => {
		const view = pageView({
			flags: [
				{
					id: "fl",
					page: "pg",
					textHash: memoryTextHash("The job starts at 03:00."),
					fact: "f1",
					foundAt: 1,
				},
			],
		});
		expect(flagsOf(view, "The  job starts at 03:00. ")).toHaveLength(1);
		expect(flagsOf(view, "The job starts at 02:00.")).toHaveLength(0);
	});
});

describe("history", () => {
	test("newest first, with what can be done to each wording", () => {
		const rows = historyRows([
			change({ paragraph: "on", n: 2, at: 50, current: true, before: "old" }),
			change({ paragraph: "on", n: 1, at: 10 }),
			change({
				paragraph: "night",
				n: 1,
				at: 20,
				gone: { by: "neod", how: "removed", at: 60 },
			}),
			change({
				paragraph: "mine",
				n: 1,
				at: 21,
				gone: { by: "you", how: "removed", at: 40 },
			}),
			change({
				paragraph: "taken",
				n: 1,
				at: 22,
				gone: { by: "you", how: "taken", at: 30 },
			}),
		]);
		expect(rows.map((r) => [r.paragraph, r.n, r.action, r.what])).toEqual([
			["night", 1, "back", "neod took this out"],
			["on", 2, "delete", "Changed"],
			["mine", 1, "again", "Removed by you"],
			["taken", 1, null, "You made this paragraph yours"],
			["on", 1, "back", "New paragraph"],
		]);
	});

	test("an older wording of a paragraph that is off the page offers nothing", () => {
		const rows = historyRows([
			change({
				paragraph: "x",
				n: 2,
				at: 20,
				before: "a",
				gone: { by: "you", how: "removed", at: 30 },
			}),
			change({ paragraph: "x", n: 1, at: 10 }),
		]);
		expect(rows.map((r) => r.action)).toEqual(["again", null]);
	});
});
