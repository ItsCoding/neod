import { mentionElement, NoteTitle } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { collectCheckList, type ListBlock } from "./check-list";

const p = (text: string, more: Partial<ListBlock> = {}): ListBlock => ({
	type: "p",
	children: [{ text }],
	...more,
});
const todo = (text: string, more: Partial<ListBlock> = {}) =>
	p(text, { listStyleType: "todo", indent: 1, checked: false, ...more });
const sub = (text: string, more: Partial<ListBlock> = {}) =>
	p(text, { listStyleType: "disc", indent: 2, ...more });
const head = (text: string) => ({ type: "h2", children: [{ text }] });

const collect = (blocks: ListBlock[], first: number, last = first) =>
	collectCheckList(blocks, {
		first,
		last,
		selected: last !== first,
		noteTitle: "Garden",
	});

const list = (blocks: ListBlock[], first: number, last = first) => {
	const found = collect(blocks, first, last);
	if (!found || "refused" in found) throw new Error(JSON.stringify(found));
	return found;
};

describe("the check list around the cursor", () => {
	const blocks = [
		head("Before the frost"),
		p("Some words"),
		todo("Lift the dahlias", { checked: true }),
		todo("Wrap the fig"),
		todo("Empty the water butt"),
		p("After"),
	];

	it("is the whole list, named after the heading above it", () => {
		for (const at of [2, 3, 4])
			expect(list(blocks, at)).toMatchObject({
				from: 2,
				to: 5,
				title: "Before the frost",
				items: [
					{ title: "Lift the dahlias", done: true },
					{ title: "Wrap the fig", done: false },
					{ title: "Empty the water butt", done: false },
				],
			});
		expect(list(blocks, 3).items.every((i) => !i.content)).toBe(true);
	});

	it("is named after the note when no heading is above it", () => {
		expect(list([todo("one")], 0).title).toBe("Garden");
		expect(
			collectCheckList([todo("one")], {
				first: 0,
				last: 0,
				selected: false,
				noteTitle: "",
			}),
		).toMatchObject({ title: "To-do list" });
	});

	it("is nothing outside a check list", () => {
		expect(collect(blocks, 0)).toBeNull();
		expect(collect(blocks, 5)).toBeNull();
		expect(
			collect([p("x", { listStyleType: "disc", indent: 1 })], 0),
		).toBeNull();
	});

	it("is only the selected items when more than one line is selected", () => {
		expect(list(blocks, 3, 4)).toMatchObject({ from: 3, to: 5 });
		// a selection that reaches past the list takes what of the list is in it
		expect(list(blocks, 4, 5)).toMatchObject({ from: 4, to: 5 });
		expect(list(blocks, 0, 2)).toMatchObject({ from: 2, to: 3 });
	});

	it("says to take one list at a time", () => {
		const two = [todo("a"), p("between"), todo("b")];
		expect(collect(two, 0, 2)).toEqual({
			refused: expect.stringMatching(/one list/i),
		});
	});
});

describe("items that hold more than a title", () => {
	const link = {
		type: "a",
		url: "https://example.com",
		children: [{ text: "the office" }],
	};

	it("get a page with their whole content", () => {
		const found = list(
			[
				todo("Call ", { id: "a", children: [{ text: "Call " }, link] }),
				todo("", { children: [{ text: "Bold", bold: true }] }),
				todo("Parent", { id: "p" }),
				sub("point", { id: "s" }),
				todo("nested", { indent: 2, checked: true }),
				sub("deeper", { indent: 3 }),
				todo("x".repeat(201)),
				todo("two\nlines"),
				todo("plain", { checked: true }),
			],
			0,
		);
		expect(found.items.map((i) => [i.title, !!i.content])).toEqual([
			["Call the office", true],
			["Bold", true],
			["Parent", true],
			["x".repeat(200), true],
			["two lines", true],
			["plain", false],
		]);
		// the item's own line first, no longer a list item; the lines under it moved out by the item's depth
		expect(found.items[2]?.content).toEqual([
			{ type: "p", id: "p", children: [{ text: "Parent" }] },
			sub("point", { id: "s", indent: 1 }),
			todo("nested", { indent: 1, checked: true }),
			sub("deeper", { indent: 2 }),
		]);
		expect(found.items[0]?.content).toEqual([
			{ type: "p", id: "a", children: [{ text: "Call " }, link] },
		]);
	});

	it("takes the whole item when a line under it is selected", () => {
		const blocks = [todo("one"), todo("two"), sub("point"), todo("three")];
		expect(list(blocks, 2, 3)).toMatchObject({ from: 1, to: 4 });
		expect(list(blocks, 2).items).toHaveLength(3);
	});

	it("takes a picture under an item along", () => {
		const img = {
			type: "img",
			indent: 2,
			url: "/api/notes/files/aaaaaaaaaaaa",
			children: [{ text: "" }],
		};
		const found = list([todo("one"), img, todo("two")], 0);
		expect(found.items[0]?.content).toHaveLength(2);
		expect(found.items).toHaveLength(2);
	});

	it("leaves out empty lines, and calls a picture without words Untitled", () => {
		const found = list(
			[todo("one"), todo("  "), todo(""), sub("only a point")],
			0,
		);
		expect(found.items.map((i) => i.title)).toEqual(["one", "Untitled"]);
		expect(found.to).toBe(4);
	});

	it("keeps a title whole characters", () => {
		const found = list([todo(`${"x".repeat(199)}😀`)], 0);
		expect(found.items[0]?.title).toBe("x".repeat(199));
	});
});

describe("what cannot be turned", () => {
	it("an empty list", () => {
		expect(collect([todo(""), todo(" ")], 0)).toEqual({
			refused: expect.stringMatching(/nothing in this list/i),
		});
	});

	it("more than 1,000 items", () => {
		const many = Array.from({ length: 1001 }, (_, i) => todo(`${i}`));
		expect(collect(many, 0)).toEqual({
			refused: expect.stringMatching(/1,000/),
		});
		expect(list(many.slice(1), 0).items).toHaveLength(1000);
		expect(list(many, 3, 900).items).toHaveLength(898);
	});

	it.each(["table", "column_group"])("a list in a %s", (type) => {
		const box = { type, children: [{ type: "td", children: [todo("in")] }] };
		expect(collect([box as never], 0)).toEqual({
			refused: expect.stringMatching(/table or in columns/i),
		});
		expect(
			collect([{ type, children: [{ type: "td", children: [p("x")] }] }], 0),
		).toBeNull();
	});
});

it("keeps a list under another list where it was", () => {
	const blocks = [
		p("outer", { listStyleType: "disc", indent: 1 }),
		todo("one", { indent: 2 }),
		todo("two", { indent: 2 }),
		p("outer again", { listStyleType: "disc", indent: 1 }),
	];
	expect(list(blocks, 1)).toMatchObject({ from: 1, to: 3, indent: 1 });
	expect(list([todo("top")], 0).indent).toBe(0);
});

describe("characters nobody sees", () => {
	// a joined emoji, a soft hyphen, a Persian joiner, direction marks
	const odd = [
		"Ask \u{1F468}\u200D\u{1F469}\u200D\u{1F467} round",
		"Dahl\u00ADias",
		"\u0645\u06CC\u200C\u0634\u0648\u062F",
		"\u200Fright to left\u200E",
		"\u0007bell",
		"\u200B",
	];

	it("are left out of the title, and the line keeps them in a page of its own", () => {
		const found = list(
			odd.map((text) => todo(text)),
			0,
		);
		expect(found.items.map((i) => i.title)).toEqual([
			"Ask \u{1F468}\u{1F469}\u{1F467} round",
			"Dahlias",
			"\u0645\u06CC\u0634\u0648\u062F",
			"right to left",
			"bell",
			"Untitled",
		]);
		for (const [i, item] of found.items.entries()) {
			expect(NoteTitle.safeParse(item.title).success).toBe(true);
			expect(item.content).toMatchObject([{ children: [{ text: odd[i] }] }]);
		}
	});

	it("are left out of the name of the list too", () => {
		expect(list([head("Be\u00ADfore"), todo("one")], 1).title).toBe("Before");
		expect(list([head("\u200B"), todo("one")], 1).title).toBe("To-do list");
	});
});

it("names an entry after a mention and keeps the line with it on the entry's page", () => {
	const mention = mentionElement("machine", "m-1", "build-vm");
	const line = p("", {
		listStyleType: "todo",
		indent: 1,
		checked: false,
		children: [{ text: "update " }, mention, { text: "" }],
	});
	const found = collectCheckList([line], {
		first: 0,
		last: 0,
		selected: false,
		noteTitle: "Page",
	});
	expect(found).toMatchObject({
		items: [
			{
				title: "update build-vm",
				content: [{ type: "p", children: line.children }],
			},
		],
	});
});
