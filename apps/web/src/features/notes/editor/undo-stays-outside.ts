import { BlockSelectionPlugin } from "@platejs/selection/react";
import { useEditorRef } from "platejs/react";
import { useEffect } from "react";

/** What has an undo of its own inside a note: a field (a picture's caption), and all of a database block. */
const OWN_UNDO = "input, textarea, select, .db-block";

/**
 * The browser keeps one list of undo steps for the whole document. A field beside a note that has nothing left to undo
 * therefore goes on to undo what was typed into the note, down to an empty page. A note's text is only undone this way
 * while the keyboard is in that text, or is nowhere in particular and was in that note last (a block that was just
 * deleted). Ctrl+Z in the text, in a block selection and the toolbar ask the editor itself and do not come by here.
 */
export function useUndoStaysOutside() {
	const editor = useEditorRef();

	useEffect(() => {
		const root = () => editor.api.toDOMNode(editor);
		const inText = (element: Element) =>
			!!root()?.contains(element) && !element.closest(OWN_UNDO);
		/** Where the keyboard was last: here, or somewhere else. */
		let here = false;
		const onFocus = (event: Event) => {
			const target = event.target as Element;
			// (the hidden field that has the keyboard while blocks are selected)
			const blocks = editor.getOptions(BlockSelectionPlugin).shadowInputRef;
			here = inText(target) || target === blocks?.current;
		};
		const guard = (event: Event) => {
			const { inputType } = event as InputEvent;
			if (inputType !== "historyUndo" && inputType !== "historyRedo") return;
			// this note's text: a field's own undo is aimed at the field
			if (event.target !== root()) return;
			const active = document.activeElement;
			const nowhere = !active || active === document.body;
			if (nowhere ? here : inText(active)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		const active = document.activeElement;
		here = !!active && inText(active);
		document.addEventListener("focusin", onFocus, true);
		// Before the editor's own listener, which would undo in the document.
		document.addEventListener("beforeinput", guard, true);
		return () => {
			document.removeEventListener("focusin", onFocus, true);
			document.removeEventListener("beforeinput", guard, true);
		};
	}, [editor]);
}
