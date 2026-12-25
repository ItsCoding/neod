// What the menus really put into a page: the marks an older neod goes by, and where the cursor is left.
import { mentionElement, thingCardElement } from "@neo/shared";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it } from "vitest";
import { insertDate } from "./date-chip";
import { el, type Node, p, t } from "./drawn-fixture";
import { insertInlineFormula } from "./drawn-transforms";
import { LocalNoteEditor } from "./Editor";
import { putCard, putMention } from "./mention-transforms";
import { installEditorDom } from "./test-dom";
import { insertBlock } from "./transforms";

beforeEach(() => installEditorDom());

async function open(value?: Node[]) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
			value={value as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	await act(async () => made.tf.select(made.api.end([]) as never));
	return made;
}

/** Every element of the page, whatever is inside what. */
const all = (nodes: Node[]): Node[] =>
	nodes.flatMap((n) => (n.children ? [n, ...all(n.children)] : []));
const marks = (editor: PlateEditor, type: string) => {
	const found = all(editor.children as Node[]).find((n) => n.type === type);
	if (!found) throw new Error(`no ${type}`);
	return { neoInline: found.neoInline, neoVoid: found.neoVoid };
};

const INLINE = { neoInline: true, neoVoid: true };
const BLOCK = { neoInline: undefined, neoVoid: true };
const PLAIN = { neoInline: undefined, neoVoid: undefined };

type Put = (editor: PlateEditor) => void;
const block =
	(key: string): Put =>
	(editor) =>
		insertBlock(editor, key);

describe("the real insert", () => {
	it.each<[string, Put, string, object]>([
		["Table of contents", block("toc"), "toc", BLOCK],
		["Formula", block("equation"), "equation", BLOCK],
		["Note box", block("action_box_note"), "callout", PLAIN],
		["Diagram", block("action_diagram"), "code_block", PLAIN],
		["Tabs", block("action_tabs"), "tabs", PLAIN],
		["a tab's name", block("action_tabs"), "tab_title", BLOCK],
		["Date", (e) => insertDate(e), "date", INLINE],
		[
			"a formula in the line",
			(e) => insertInlineFormula(e, "x"),
			"inline_equation",
			INLINE,
		],
		[
			"a mention",
			(e) => putMention(e, "page", "p1", "Page"),
			"mention",
			INLINE,
		],
		["a card", (e) => putCard(e, "machine", "m1", "box"), "thing_card", BLOCK],
	])("of %s writes its marks", async (_, put, type, want) => {
		const editor = await open();
		await act(async () => put(editor));
		expect(marks(editor, type)).toEqual(want);
	});

	it("has the same marks as the helpers of the fixtures", () => {
		expect(mentionElement("page", "p1", "Page")).toMatchObject(INLINE);
		expect(thingCardElement("machine", "m1", "box")).toMatchObject({
			neoVoid: true,
		});
	});

	it.each([
		["an empty line", ""],
		["a line with words", "words"],
	])(
		"of a table of contents from %s leaves the cursor on a line after it, where typing shows",
		async (_, words) => {
			const editor = await open([p(t(words))]);
			await act(async () => insertBlock(editor, "toc"));
			await act(async () => editor.tf.insertText("seen"));
			const types = (editor.children as Node[]).map((n) => n.type);
			expect(types.slice(words ? 1 : 0, words ? 3 : 2)).toEqual(["toc", "p"]);
			expect(screen.getByText("seen")).toBeTruthy();
			const toc = (editor.children as Node[]).find((n) => n.type === "toc");
			expect(toc?.children).toEqual([{ text: "" }]);
		},
	);

	it("text that is in a table of contents is shown, not hidden", async () => {
		await open([el("toc", [t("typed into it")]), p(t(""))]);
		expect(screen.getByText("typed into it")).toBeTruthy();
	});
});
