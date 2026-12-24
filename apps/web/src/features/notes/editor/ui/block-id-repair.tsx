import { useEditorRef } from "platejs/react";
import { useEffect } from "react";
import { flushSync } from "react-dom";
import { holdHandle, repairBlockIds } from "@/features/notes/editor/block-ids";

/** The drag handles and a toggle's button: pressing one goes by the block's id. */
const HANDLE = "[data-block-handle]";

/** Where a selection area can be drawn from (what `@platejs/selection` starts one on). */
const emptySpace = (target: Element) =>
	target instanceof HTMLElement &&
	(target.dataset.slateEditor === "true" ||
		target.dataset.plateSelectable === "true");

/**
 * Repairs equal block ids when a gesture that goes by id begins: a press on a drag handle or a toggle's button, the right
 * button or a block's menu, and a selection being drawn with the mouse. It listens before React does and draws at once,
 * so the handler of the same event already reads the new ids. Pointing, clicking, typing and swiping are no such gesture.
 * (Escape and Ctrl/Cmd+A are seen to where they select: `block-ids.ts`.)
 */
export function BlockIdRepair() {
	const editor = useEditorRef();

	useEffect(() => {
		const repair = () => {
			if (repairBlockIds(editor)) flushSync(() => editor.api.onChange());
		};
		const inPage = (target: EventTarget | null): target is Element =>
			target instanceof Element &&
			!!document.getElementById(editor.meta.uid as string)?.contains(target);

		// a press on empty space that may become a selection area: where it began
		let armed: { x: number; y: number } | null = null;
		const onPointerDown = (event: PointerEvent) => {
			armed = null;
			if (!inPage(event.target)) return;
			if (event.button === 2) repair();
			if (event.button !== 0) return;
			if (event.target.closest(HANDLE)) {
				repair();
				holdHandle(editor, true);
			} else if (event.pointerType !== "touch" && emptySpace(event.target))
				armed = { x: event.clientX, y: event.clientY };
		};
		// The first movement, before the few pixels after which the area is drawn and reads the ids.
		const onPointerMove = (event: PointerEvent) => {
			if (!armed || !(event.buttons & 1)) return;
			if (event.clientX === armed.x && event.clientY === armed.y) return;
			armed = null;
			repair();
		};
		// (a drag that starts ends the pointer too, after it has taken its blocks along)
		const onPointerEnd = () => {
			armed = null;
			holdHandle(editor, false);
		};
		// Also the menu key, and a finger held on a picture or on text (Android sends this for it): a menu goes by id, so
		// this may write on a long press too.
		const onContextMenu = (event: Event) => {
			if (inPage(event.target)) repair();
		};

		const listeners = [
			["pointerdown", onPointerDown],
			["pointermove", onPointerMove],
			["pointerup", onPointerEnd],
			["pointercancel", onPointerEnd],
			["contextmenu", onContextMenu],
		] as [string, EventListener][];
		for (const [type, listener] of listeners)
			document.addEventListener(type, listener, true);
		return () => {
			for (const [type, listener] of listeners)
				document.removeEventListener(type, listener, true);
		};
	}, [editor]);

	return null;
}
