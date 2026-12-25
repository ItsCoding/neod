// Puts a draft into the editor of the page. A part of its own, so that the database page does not load the editor.
import type { PlateEditor } from "platejs/react";

/**
 * Types `text` at the end of the page, one paragraph per line. What is there already (another device was first) stays.
 * The cursor is left after it.
 */
export function typeInto(editor: PlateEditor, text: string): void {
	const [first = "", ...rest] = text.split("\n");
	const blank =
		editor.children.length === 1 &&
		editor.children[0]?.type === "p" &&
		editor.api.string([0]) === "";
	const paragraphs = (blank ? rest : [first, ...rest]).map((line) => ({
		type: "p",
		children: [{ text: line }],
	}));
	editor.tf.select(editor.api.end([]));
	// Typed, not inserted: a single "/" opens the menu of blocks, as the placeholder says.
	if (blank) editor.tf.insertText(first);
	if (paragraphs.length) {
		editor.tf.insertNodes(paragraphs, { at: [editor.children.length] });
		editor.tf.select(editor.api.end([]));
	}
}
