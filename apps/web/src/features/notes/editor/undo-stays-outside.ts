import { BlockSelectionPlugin } from "@platejs/selection/react";
import { Hotkeys } from "platejs";
import { useEditorRef } from "platejs/react";
import { useEffect } from "react";

/** Where typing has an undo of its own: a text field, another note's text, and all of a database block. */
const TYPED_ELSEWHERE =
	'textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"], [type="range"], [type="color"], [type="file"]), [contenteditable="true"], [contenteditable=""], .db-block';

/**
 * The browser keeps one list of undo steps for the whole document. A field beside a note that has nothing left to undo
 * therefore goes on to undo what was typed into the note, down to an empty page. That is stopped while the keyboard is
 * in such a place, or was in one last. Anything else that takes the keyboard (a button, a menu, the body of a desktop
 * window, nothing at all) leaves the note's undo as it is. Ctrl+Z in the text, in a block selection and the toolbar ask
 * the editor itself and do not come by here.
 *
 * From outside the text the keys ask the editor too: the browser's list may hold another note's step on top, and holds
 * no redo (the editor cancels the browser's undo and does its own).
 */
export function useUndoStaysOutside() {
	const editor = useEditorRef();

	useEffect(() => {
		const root = () => editor.api.toDOMNode(editor);
		/** The hidden field that has the keyboard while this note's blocks are selected. */
		const blocks = () =>
			editor.getOptions(BlockSelectionPlugin).shadowInputRef?.current;
		/** Whether the keyboard was last where something else is typed. */
		let away = false;
		// The editor puts its cursor back when a field inside the text (a picture's caption) is left by a press beside the
		// note, which gives the text the keyboard again. Nobody went there.
		let leavingField = false;
		const onPointerDown = (event: PointerEvent) => {
			const text = root();
			const active = document.activeElement;
			leavingField =
				!!active &&
				active !== text &&
				!!text?.contains(active) &&
				active.matches("input, textarea") &&
				!text.contains(event.target as Node);
		};
		const onPointerEnd = () => {
			leavingField = false;
		};
		const look = (element: Element) => {
			const text = root();
			const place = element.closest(TYPED_ELSEWHERE);
			if (element === blocks() || element === text) away = false;
			// (a button or a tick box of the text is the text)
			else if (place && place !== text) away = true;
			else if (text?.contains(element)) away = false;
		};
		const onFocus = (event: Event) => {
			const element = event.target as HTMLElement;
			if (leavingField && element === root()) element.blur();
			else look(element);
		};
		const guard = (event: Event) => {
			const { inputType } = event as InputEvent;
			if (inputType !== "historyUndo" && inputType !== "historyRedo") return;
			// this note's text: a field's own undo is aimed at the field
			if (event.target !== root()) return;
			// In a block selection the editor has undone by itself already: the browser would undo a second time.
			const selecting = blocks();
			if (!away && !(selecting && document.activeElement === selecting)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			const undo = Hotkeys.isUndo(event);
			const redo = Hotkeys.isRedo(event);
			// (in the text and in a block selection the key was answered before it got here)
			if (!(undo || redo) || event.defaultPrevented || away) return;
			const active = document.activeElement;
			if (active === root() || active === blocks() || editor.api.isReadOnly())
				return;
			event.preventDefault();
			if (undo) editor.undo();
			else editor.redo();
		};
		if (document.activeElement) look(document.activeElement);
		const presses = [
			["pointerdown", onPointerDown],
			["pointerup", onPointerEnd],
			["pointercancel", onPointerEnd],
		] as [string, EventListener][];
		for (const [type, listener] of presses)
			document.addEventListener(type, listener, true);
		document.addEventListener("focusin", onFocus, true);
		// Before the editor's own listener, which would undo in the document.
		document.addEventListener("beforeinput", guard, true);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			for (const [type, listener] of presses)
				document.removeEventListener(type, listener, true);
			document.removeEventListener("focusin", onFocus, true);
			document.removeEventListener("beforeinput", guard, true);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [editor]);
}
