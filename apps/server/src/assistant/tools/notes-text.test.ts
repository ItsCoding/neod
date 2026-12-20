import { describe, expect, test } from "vitest";
import { slateBlocksOf, textOfSlate } from "./notes-text.js";

const types = (text: string) =>
	slateBlocksOf(text).map((b) => [
		b.type,
		(b.children as { text: string }[])[0]?.text,
	]);

describe("slateBlocksOf", () => {
	test("headings, paragraphs, quotes and rules; blank lines are dropped", () => {
		expect(types("# Title\n\nSome text\n\n> quoted\n---\n###### deep")).toEqual(
			[
				["h1", "Title"],
				["p", "Some text"],
				["blockquote", "quoted"],
				["hr", ""],
				["h6", "deep"],
			],
		);
	});

	test("bullets, numbers and tasks carry their list style and indent", () => {
		const blocks = slateBlocksOf(
			"- one\n  - nested\n1. first\n- [ ] todo\n- [x] done",
		);
		expect(blocks.map((b) => [b.listStyleType, b.indent, b.checked])).toEqual([
			["disc", 1, undefined],
			["disc", 2, undefined],
			["decimal", 1, undefined],
			["todo", 1, false],
			["todo", 1, true],
		]);
	});

	test("seven hashes are not a heading, and text is never read as markup other than the listed forms", () => {
		expect(types("####### x\n<b>bold</b>\n*not a list*")).toEqual([
			["p", "####### x"],
			["p", "<b>bold</b>"],
			["p", "*not a list*"],
		]);
	});

	test("empty or blank text gives no blocks; CRLF is one break", () => {
		expect(slateBlocksOf("")).toEqual([]);
		expect(slateBlocksOf("  \n\n ")).toEqual([]);
		expect(types("a\r\nb\rc")).toEqual([
			["p", "a"],
			["p", "b"],
			["p", "c"],
		]);
	});

	test("the nesting of a list is bounded", () => {
		const deep = `${" ".repeat(60)}- x`;
		expect(slateBlocksOf(deep)[0]?.indent).toBe(6);
	});
});

describe("textOfSlate", () => {
	test("what slateBlocksOf writes reads back as the same Markdown", () => {
		const source =
			"# Plan\nA line\n- one\n  - nested\n- [ ] todo\n- [x] done\n> quote\n---";
		expect(textOfSlate(slateBlocksOf(source), 10_000).text).toBe(
			"# Plan\nA line\n- one\n  - nested\n- [ ] todo\n- [x] done\n> quote\n---",
		);
	});

	test("tables, code, links, files and unknown blocks still read", () => {
		const nodes = [
			{
				type: "table",
				children: [
					{
						type: "tr",
						children: [
							{ type: "td", children: [{ text: "a" }] },
							{ type: "td", children: [{ text: "b" }] },
						],
					},
				],
			},
			{
				type: "code_block",
				children: [{ type: "code_line", children: [{ text: "x = 1" }] }],
			},
			{
				type: "p",
				children: [
					{ text: "see " },
					{ type: "a", url: "https://x.test", children: [{ text: "link" }] },
					{ text: "" },
				],
			},
			{ type: "file", name: "plan.pdf", children: [{ text: "" }] },
			{
				type: "toggle",
				children: [{ type: "p", children: [{ text: "inner" }] }],
			},
		];
		expect(textOfSlate(nodes, 10_000).text).toBe(
			"a | b\n```\nx = 1\n```\nsee link\n[file: plan.pdf]\ninner",
		);
	});

	test("is cut at the limit and says so; odd input gives an empty text", () => {
		const nodes = slateBlocksOf("x".repeat(50));
		expect(textOfSlate(nodes, 10)).toEqual({ text: "x".repeat(10), cut: true });
		expect(textOfSlate(null, 10)).toEqual({ text: "", cut: false });
		expect(textOfSlate([null, 3, "x", { children: 5 }], 10).text).toBe("");
	});

	test("a cyclic or very deep document stops", () => {
		let node: Record<string, unknown> = { text: "end" };
		for (let i = 0; i < 100; i += 1) node = { type: "div", children: [node] };
		expect(() => textOfSlate([node], 100)).not.toThrow();
	});
});
