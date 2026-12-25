// "Insert" with the cursor where a thing cannot stand: in a block of code, and in a cell of a table.
import { act, render, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it } from "vitest";
import { el, type Node, p, t } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { putCard } from "./mention-transforms";
import { installEditorDom } from "./test-dom";
import { insertBlock } from "./transforms";
import { ENTRIES, type Entry } from "./ui/menu-entries";

beforeEach(() => installEditorDom());

const line = (text: string) => el("code_line", [t(text)]);
const code = () => el("code_block", [line("ls"), line("uptime")]);
const table = () =>
	el("table", [el("tr", [el("td", [p(t("cell"))]), el("td", [p(t("b"))])])]);

async function open(value: Node[], at: number[]) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
			value={[...value, p(t("end"))] as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	await act(async () => made.tf.select({ path: at, offset: 2 }));
	return made;
}

const later = () => act(() => new Promise((done) => setTimeout(done, 20)));
const choose = async (editor: PlateEditor, entry: Entry) => {
	await act(async () => {
		if (entry.block) insertBlock(editor, entry.value);
		else entry.run(editor);
	});
	await later();
};
const words = (node: Node): string =>
	node.text ?? (node.children ?? []).map(words).join("\n");

/** What stays where the cursor is: text, its looks, and a sign typed for the emoji list. */
const IN_PLACE = [
	"action_kbd",
	"action_emoji",
	"action_colour",
	"action_align",
	"action_sup",
	"action_sub",
];
const entries = ENTRIES.flatMap((group) => group.items)
	.filter((entry) => !IN_PLACE.includes(entry.value))
	.map((entry) => [entry.label, entry] as const);

describe("with the cursor in a block of code", () => {
	it.each(entries)("%s leaves the code as it was", async (_, entry) => {
		const editor = await open([code()], [0, 0, 0]);
		await choose(editor, entry);
		const [first] = editor.children as Node[];
		expect(first?.type).toBe("code_block");
		expect(first?.children?.map((each) => [each.type, words(each)])).toEqual([
			["code_line", "ls"],
			["code_line", "uptime"],
		]);
	});

	it("a card goes into a line of its own after the whole block", async () => {
		const editor = await open([code()], [0, 0, 0]);
		await act(async () => putCard(editor, "machine", "m1", "box"));
		const [first, second] = editor.children as Node[];
		expect(first?.children?.length).toBe(2);
		expect(second?.type).toBe("thing_card");
	});
});

const NOT_IN_A_CELL = [
	"table",
	"column_group",
	"tabs",
	"toc",
	"thing_card",
	"callout",
];
const inside = (node: Node, found: string[] = []): string[] => {
	for (const child of node.children ?? []) {
		if (child.type) found.push(child.type);
		inside(child, found);
	}
	return found;
};

describe("with the cursor in a cell of a table", () => {
	it.each(entries)(
		"%s puts nothing into the cell that cannot stand there",
		async (_, entry) => {
			const editor = await open([table()], [0, 0, 0, 0, 0]);
			await choose(editor, entry);
			const [first] = editor.children as Node[];
			expect(first?.type).toBe("table");
			const held = inside(first as Node);
			for (const type of NOT_IN_A_CELL) expect(held).not.toContain(type);
			expect(held).not.toContain("code_block");
			expect(held).not.toContain("database");
		},
	);
});
