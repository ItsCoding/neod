// The "/" menu: in groups, with what can be typed instead.
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { KEYS } from "platejs";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asStored, type Node, p, t } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function open(value: Node[] = [p(t(""))]) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
			value={copy(value) as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	await act(async () => {
		made.tf.select(made.api.end([]) as never);
	});
	const type = async (text: string) => {
		for (const sign of text) await act(async () => made.tf.insertText(sign));
	};
	return {
		editor: made,
		type,
		content: () => asStored(copy(made.children) as Node[]),
		json: () => JSON.stringify(made.children),
	};
}

async function menu() {
	const page = await open();
	await page.type("/");
	const list = await screen.findByRole("listbox");
	const choose = async (name: string) =>
		act(async () => {
			fireEvent.click(
				within(list).getByRole("option", { name: new RegExp(`^${name}`) }),
			);
		});
	return { ...page, list, choose };
}

beforeEach(() => {
	installEditorDom();
	Element.prototype.scrollIntoView = vi.fn();
});

describe("the / menu", () => {
	it("has the groups and entries in order", async () => {
		const { list } = await menu();
		const groups = within(list)
			.getAllByRole("group")
			.map((group) => [
				group.querySelector("[data-slot=group-label]")?.textContent,
				within(group)
					.getAllByRole("option")
					.map((o) => o.querySelector("[data-slot=label]")?.textContent)
					.join(", "),
			]);
		expect(groups).toEqual([
			["Text", "Text, Heading 1, Heading 2, Heading 3, Quote"],
			["Lists", "Bulleted list, Numbered list, Check list, Fold-out"],
			["Boxes", "Note box, Tip box, Warning box, Danger box, Success box"],
			[
				"Layout",
				"Table, 2 columns, 3 columns, Tabs, Divider, Table of contents",
			],
			[
				"Technical",
				"Code block, Diagram, Formula, Formula in the line, Keyboard key",
			],
			["In the line", "Date, Emoji, Web link"],
			["neod", "Mention, Live card"],
			[
				"Style",
				"Text and background colour, Alignment, Superscript, Subscript",
			],
			["Media", "Image, File, Embed"],
			["Database", "Show a database, New database"],
		]);
		expect(document.body.textContent).toContain("Type to filter");
	});

	it.each([
		["Table of contents", '"type":"toc"'],
		["Divider", '"type":"hr"'],
		["Date", '"type":"date"'],
	])("puts in %s", async (name, expected) => {
		const { choose, json } = await menu();
		await choose(name);
		await waitFor(() => expect(json()).toContain(expected));
	});

	it.each(["Mention", "Live card"])("opens the list of %s", async (name) => {
		const { choose, json } = await menu();
		await choose(name);
		await waitFor(() => expect(json()).toContain('"type":"mention_input"'));
	});

	it("opens the emoji list", async () => {
		const { choose } = await menu();
		await choose("Emoji");
		expect(await screen.findByRole("listbox", { name: "Emoji" })).toBeTruthy();
	});

	it.each(["Keyboard key", "Superscript", "Subscript"])(
		"makes the next words %s",
		async (name) => {
			const { choose, type, json } = await menu();
			await choose(name);
			await type("x");
			const mark = {
				"Keyboard key": "kbd",
				Superscript: KEYS.sup,
				Subscript: KEYS.sub,
			}[name];
			expect(json()).toContain(`"${mark}":true`);
		},
	);

	it.each([
		["Text and background colour", "Background green", '"textBg":"green"'],
		["Alignment", "Align centre", '"align":"center"'],
	])("asks for %s", async (name, pick, expected) => {
		const { choose, type, json } = await menu();
		await choose(name);
		const option = await screen.findByRole(
			name === "Alignment" ? "menuitemradio" : "button",
			{ name: pick },
		);
		await act(async () => fireEvent.click(option));
		await type("x");
		expect(json()).toContain(expected);
	});
});

describe("typing instead of the menu", () => {
	it.each([
		["!note ", "note"],
		["!tip ", "tip"],
		["!warn ", "warning"],
		["!danger ", "danger"],
		["!ok ", "success"],
	])("%j makes a box", async (typed, variant) => {
		const page = await open();
		await page.type(typed);
		expect(page.content()[0]).toMatchObject({ type: "callout", variant });
	});

	it("+ and a space makes a fold-out, only at the start of an empty line", async () => {
		const page = await open();
		await page.type("+ ");
		expect(page.content()[0]).toMatchObject({ type: "toggle" });
		const other = await open([p(t("a"))]);
		await other.type(" + ");
		expect(other.content()[0]).toMatchObject({ type: "p" });
	});

	it.each([
		["# ", { type: "h1" }],
		["> ", { type: "blockquote" }],
		["- ", { listStyleType: "disc" }],
		["1. ", { listStyleType: "decimal" }],
		["[] ", { listStyleType: "todo" }],
	])("%j works, as the menu says", async (typed, expected) => {
		const page = await open();
		await page.type(typed);
		expect(page.content()[0]).toMatchObject(expected);
	});
});
