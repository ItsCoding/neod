import { describe, expect, test } from "vitest";
import { shownChange, visibleText } from "./memory-diff.js";

describe("a change as it is shown", () => {
	test("a moved line is removed in one place and added in the other, each under the line above it", () => {
		const was = "Never:\n- push to main\n- force\nAlways:\n- test\n";
		const is = "Never:\n- force\nAlways:\n- push to main\n- test\n";
		expect(shownChange(was, is)).toEqual({
			lines: ["  Never:", "- - push to main", "  Always:", "+ - push to main"],
			added: 1,
			removed: 1,
			end: "same",
		});
	});

	test("a new text is all added lines", () => {
		expect(shownChange("", "one\n\nthree\n").lines).toEqual([
			"+ one",
			"+ ",
			"+ three",
		]);
	});

	test("changes that touch are one block with one line of context", () => {
		expect(shownChange("a\nb\nc\nd\n", "a\nB\nC\nd\n").lines).toEqual([
			"  a",
			"- b",
			"- c",
			"+ B",
			"+ C",
		]);
	});

	test("a long line is broken into pieces, none left out", () => {
		const long = `${"x".repeat(250)}${"y".repeat(100)}`;
		const { lines, added } = shownChange("", long, 100);
		expect(lines.map((l) => l.slice(0, 2))).toEqual([
			"+ ",
			"+\u2026",
			"+\u2026",
			"+\u2026",
		]);
		expect(lines.map((l) => l.slice(2)).join("")).toBe(long);
		expect(added).toBe(1);
	});

	test("the line break at the end is said, not drawn", () => {
		expect(shownChange("a\n", "a")).toMatchObject({
			lines: [],
			added: 0,
			removed: 0,
			end: "break-gone",
		});
		expect(shownChange("a", "a\n").end).toBe("break-added");
		expect(shownChange("a\n", "a\n").end).toBe("same");
	});

	test("Windows line ends on both sides are line ends; a change of them shows", () => {
		expect(shownChange("a\r\nb\r\n", "a\r\nc\r\n").lines).toEqual([
			"  a",
			"- b",
			"+ c",
		]);
		expect(shownChange("a\n", "a\r\n").lines).toEqual([
			"- a",
			"+ a\u27e8U+000D\u27e9",
		]);
	});

	test("two edits far apart in a long file are two edits", () => {
		const was = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
		const is = [...was];
		is[0] = "first";
		is[4999] = "last";
		expect(shownChange(was.join("\n"), is.join("\n")).lines).toEqual([
			"- line 0",
			"+ first",
			"  line 4998",
			"- line 4999",
			"+ last",
		]);
	});

	test("a large change is still the whole change", () => {
		const was = Array.from({ length: 3000 }, (_, i) => `old ${i}`).join("\n");
		const is = Array.from({ length: 3000 }, (_, i) => `new ${i}`).join("\n");
		const { added, removed, lines } = shownChange(was, is);
		expect([added, removed, lines.length]).toEqual([3000, 3000, 6000]);
	});
});

// not "<U+…>", which Claude Code writes itself and escapes in others' text
const mark = (code: string) => `\u27e8U+${code}\u27e9`;

describe("what a line holds is seen", () => {
	test.each([
		["a\u202eb", `a${mark("202E")}b`],
		[
			"a\u200bb\u2066c\u2069",
			`a${mark("200B")}b${mark("2066")}c${mark("2069")}`,
		],
		["soft\u00adhyphen\ufeff", `soft${mark("00AD")}hyphen${mark("FEFF")}`],
		["bell\u0007 and\u001b[31m", `bell${mark("0007")} and${mark("001B")}[31m`],
		["no\u00a0break", `no${mark("00A0")}break`],
		["tag\u{e0041}", `tag${mark("E0041")}`],
		["not \u200d a pair", `not ${mark("200D")} a pair`],
		["hidden\ufe0f", `hidden${mark("FE0F")}`],
		["trailing  ", "trailing\u00b7\u00b7"],
		["tab\there", "tab\there"],
		// letters of any script and emoji stay as they are
		[
			"\u00fcmlaut \u6f22\u5b57 \u{1f469}\u{1f3fd}\u200d\u{1f33e} \u2764\ufe0f",
			"\u00fcmlaut \u6f22\u5b57 \u{1f469}\u{1f3fd}\u200d\u{1f33e} \u2764\ufe0f",
		],
	])("%j", (line, shown) => {
		expect(visibleText(line)).toBe(shown);
	});
});
