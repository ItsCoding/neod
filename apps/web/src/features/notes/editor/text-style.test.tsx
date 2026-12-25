// Colours of text and background from a fixed set, alignment, and the marks that stand beside them.
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it } from "vitest";
import { asStored, el, type Node, p, t } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";
import { COLOURS, setAlign, setBlockColour, setColour } from "./text-style";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function open(value: Node[], options: { readOnly?: boolean } = {}) {
	let editor: PlateEditor | undefined;
	let changes = 0;
	const { container } = render(
		<LocalNoteEditor
			onChange={() => {
				if (editor?.operations.some((o) => o.type !== "set_selection"))
					changes++;
			}}
			onReady={(made) => {
				editor = made;
			}}
			readOnly={options.readOnly}
			value={copy(value) as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	return {
		editor: made,
		container,
		changes: () => changes,
		content: () => asStored(copy(made.children) as Node[]),
	};
}

const word = (from: number, to: number) => ({
	anchor: { path: [0, 0], offset: from },
	focus: { path: [0, 0], offset: to },
});

beforeEach(() => installEditorDom());

const COLOURED = [
	p(
		t("a "),
		{ text: "red", textColor: "red" },
		{ text: " and marked", textBg: "yellow" },
	),
	el("p", [t("middle")], {
		align: "center",
		textColor: "blue",
		textBg: "gray",
	}),
	el("h2", [t("right")], { align: "right" }),
];

describe("colours and alignment", () => {
	it("has the eight drawn colours", () => {
		expect([...COLOURS]).toEqual([
			"gray",
			"brown",
			"orange",
			"yellow",
			"green",
			"blue",
			"purple",
			"red",
		]);
	});

	it("shows them without a change to the page", async () => {
		const { container, changes, content } = await open(COLOURED);
		const shown = (selector: string) =>
			container.querySelector(selector)?.textContent;
		expect(shown('[data-text-color="red"]')).toBe("red");
		expect(shown('[data-text-bg="yellow"]')).toBe(" and marked");
		expect(shown('[data-align="center"][data-text-color="blue"]')).toBe(
			"middle",
		);
		expect(shown('[data-align="right"]')).toBe("right");
		expect(changes()).toBe(0);
		expect(withoutOwnIds(content(), COLOURED)).toEqual(COLOURED);
	});

	it("takes nothing from a page into a style: other values are not drawn", async () => {
		const bad = "url(https://example.com/a.png)";
		const { container } = await open([
			p({ text: "x", textColor: bad, textBg: "red;position:fixed" }),
			el("p", [t("y")], { align: bad, textColor: bad, textBg: { a: 1 } }),
		]);
		expect(container.innerHTML).not.toContain("example.com");
		expect(container.innerHTML).not.toContain("position:fixed");
		expect(
			container.querySelector("[data-text-color],[data-text-bg],[data-align]"),
		).toBeNull();
	});

	it("colours the selected text, and takes a colour away again", async () => {
		const { editor, content } = await open([p(t("one two"))]);
		await act(async () => {
			editor.tf.select(word(4, 7));
			setColour(editor, "textColor", "green");
			setColour(editor, "textBg", "purple");
		});
		expect(content()[0]?.children).toEqual([
			t("one "),
			{ text: "two", textColor: "green", textBg: "purple" },
		]);
		await act(async () => {
			setColour(editor, "textColor", null);
			setColour(editor, "textBg", null);
		});
		expect(content()[0]?.children).toEqual([t("one two")]);
	});

	it("colours and aligns whole blocks, also every selected one", async () => {
		const { editor, content } = await open([p(t("one")), p(t("two"))]);
		await act(async () => {
			editor.tf.select({
				anchor: { path: [0, 0], offset: 0 },
				focus: { path: [1, 0], offset: 1 },
			});
			setBlockColour(editor, "textBg", "orange");
			setAlign(editor, "justify");
		});
		for (const block of content())
			expect(block).toMatchObject({ textBg: "orange", align: "justify" });
		await act(async () => {
			setBlockColour(editor, "textBg", null);
			setAlign(editor, "left");
		});
		const plain = [p(t("one")), p(t("two"))];
		expect(withoutOwnIds(content(), plain)).toEqual(plain);
	});

	it("is chosen from the toolbar, by name", async () => {
		const { editor, content } = await open([p(t("one two"))]);
		await act(async () => editor.tf.select(word(0, 3)));
		// the floating bar over the selection has one too
		fireEvent.click(
			screen.getAllByRole("button", {
				name: "Text and background colour",
			})[0] as HTMLElement,
		);
		await act(async () =>
			fireEvent.click(
				screen.getByRole("button", { name: "Background yellow" }),
			),
		);
		expect(content()[0]?.children?.[0]).toEqual({
			text: "one",
			textBg: "yellow",
		});
	});

	it("offers alignment in the toolbar", async () => {
		const { editor, content } = await open([p(t("one"))]);
		await act(async () => editor.tf.select(word(0, 0)));
		fireEvent.pointerDown(screen.getByRole("button", { name: "Alignment" }), {
			button: 0,
			ctrlKey: false,
		});
		await act(async () =>
			fireEvent.click(
				screen.getByRole("menuitemradio", { name: "Align centre" }),
			),
		);
		expect(content()[0]?.align).toBe("center");
	});

	it.each([
		["Superscript", "superscript"],
		["Subscript", "subscript"],
		["Keyboard key", "kbd"],
	])("has a button of its own for %s", async (name, mark) => {
		const { editor, content } = await open([p(t("one two"))]);
		await act(async () => editor.tf.select(word(0, 3)));
		await act(async () =>
			fireEvent.click(screen.getByRole("button", { name })),
		);
		expect(content()[0]?.children?.[0]).toMatchObject({ [mark]: true });
	});

	it("offers no colours to someone who may only look", async () => {
		await open(COLOURED, { readOnly: true });
		expect(
			screen.queryByRole("button", { name: "Text and background colour" }),
		).toBeNull();
	});
});
