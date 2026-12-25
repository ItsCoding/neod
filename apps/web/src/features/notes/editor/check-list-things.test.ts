// "Turn into to-do list" with what the text lane puts into a line: the title reads as the line does, and the item gets
// its page with the line as it was.
import { describe, expect, it } from "vitest";
import { collectCheckList, type ListBlock } from "./check-list";

const t = (text: string, more: object = {}): ListBlock => ({ text, ...more });
const inline = (type: string, source: string): ListBlock => ({
	type,
	neoInline: true,
	neoVoid: true,
	children: [t(source)],
});
const item = (more: object, ...children: ListBlock[]): ListBlock => ({
	type: "p",
	indent: 1,
	listStyleType: "todo",
	children,
	...more,
});

const year = new Date().getFullYear();

describe("an item with more than plain text", () => {
	it.each<[string, ListBlock, string]>([
		[
			"a date of this year",
			item({}, t("sow by "), inline("date", `${year}-12-25`), t("")),
			"sow by 25 Dec",
		],
		[
			"a date of another year",
			item({}, inline("date", "2001-02-03")),
			"3 Feb 2001",
		],
		[
			"a formula",
			item({}, t("check "), inline("inline_equation", "a^2"), t("")),
			"check a^2",
		],
		[
			"colours",
			item({}, t("red", { textColor: "red", textBg: "gray" }), t(" beans")),
			"red beans",
		],
		[
			"keys and scripts",
			item({}, t("Ctrl", { kbd: true }), t(" H"), t("2", { subscript: true })),
			"Ctrl H2",
		],
		[
			"a colour and alignment of the whole line",
			item({ textColor: "blue", align: "right" }, t("whole line")),
			"whole line",
		],
	])("with %s is named by its words and keeps the line", (_, line, title) => {
		const made = collectCheckList([line], {
			first: 0,
			last: 0,
			selected: false,
			noteTitle: "Page",
		});
		if (!made || "refused" in made) throw new Error("no list");
		expect(made.items[0]?.title).toBe(title);
		const { indent, listStyleType, ...kept } = line;
		expect(made.items[0]?.content).toEqual([kept]);
	});

	it("names the list by a heading with a date as it reads", () => {
		const made = collectCheckList(
			[
				{ type: "h2", children: [inline("date", "2001-02-03")] },
				item({}, t("x")),
			],
			{ first: 1, last: 1, selected: false, noteTitle: "Page" },
		);
		expect(made && "title" in made && made.title).toBe("3 Feb 2001");
	});
});
