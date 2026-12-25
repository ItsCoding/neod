// The lines of a box: a new box has none of its own, Enter makes one inside it, and a second Enter goes on below it.
import { act, render, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { expect, it } from "vitest";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";

type Node = { type?: string; text?: string; children?: Node[] };
const words = (node: Node): string =>
	node.text ?? (node.children ?? []).map(words).join("");

it("has no empty line unless Enter made one, and a second Enter takes it out again", async () => {
	installEditorDom();
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	const blocks = () => (made.children as Node[]).map((n) => [n.type, words(n)]);
	const type = async (text: string) => {
		for (const sign of text) await act(async () => made.tf.insertText(sign));
	};
	await act(async () => made.tf.select(made.api.end([]) as never));
	await type("!note Backups run at night.");
	expect(blocks()[0]).toEqual(["callout", "Backups run at night."]);
	await act(async () => made.tf.insertBreak());
	expect(blocks()[0]).toEqual(["callout", "Backups run at night.\n"]);
	await act(async () => made.tf.insertBreak());
	expect(blocks().slice(0, 2)).toEqual([
		["callout", "Backups run at night."],
		["p", ""],
	]);
});
