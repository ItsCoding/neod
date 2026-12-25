import type { PlateEditor } from "platejs/react";

/**
 * The keyboard back into the text, at the editor's cursor, at once: the next key already lands there.
 *
 * `editor.tf.focus()` is not enough for that. Right after a change of the selection it waits 10 ms, and it does nothing
 * when the editor still thinks it has the keyboard, which it does after the keyboard went to a button or a field inside
 * the page (the bar of the tabs, a list, a card). Letters typed then are lost, or land where the cursor was before.
 */
export function focusText(editor: PlateEditor) {
	const text = editor.api.toDOMNode(editor);
	if (!text) return;
	if (!editor.selection) editor.tf.select(editor.api.start([]) as never);
	text.focus({ preventScroll: true });
	if (!editor.selection) return;
	const { anchor, focus } = editor.selection as NonNullable<
		PlateEditor["selection"]
	>;
	// What was just put in may not be drawn yet: then slate sets the cursor once it is, the keyboard being here.
	try {
		const from = editor.api.toDOMPoint(anchor);
		const to = editor.api.toDOMPoint(focus);
		if (from && to)
			window.getSelection()?.setBaseAndExtent(from[0], from[1], to[0], to[1]);
	} catch {}
}
