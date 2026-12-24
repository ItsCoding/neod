import { useEditorRef } from "platejs/react";
import { useEffect } from "react";
import { flushSync } from "react-dom";
import { repairBlockIds } from "@/features/notes/editor/block-ids";

const TEXT = "[data-slate-string], [data-slate-zero-width]";

/**
 * Repairs equal block ids when a gesture that goes by id begins. It listens before React does and draws at once, so the
 * handler of the same event already reads the new ids. Pressing into text or typing is no such gesture.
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

		// the drag handle, the gutter, a toggle's button, the space a block selection is drawn from; any other button
		const onPointerDown = (event: PointerEvent) => {
			if (!inPage(event.target)) return;
			if (event.button > 0 || !event.target.closest(TEXT)) repair();
		};
		const onPointerOver = (event: PointerEvent) => {
			if (inPage(event.target) && event.target.closest(".slate-gutterLeft"))
				repair();
		};
		const onContextMenu = (event: Event) => {
			if (inPage(event.target)) repair();
		};
		// Escape selects the block of the cursor, Ctrl/Cmd+A all of them
		const onKeyDown = (event: KeyboardEvent) => {
			const all = (event.ctrlKey || event.metaKey) && event.key === "a";
			if ((event.key === "Escape" || all) && inPage(event.target)) repair();
		};

		const listeners = [
			["pointerdown", onPointerDown],
			["pointerover", onPointerOver],
			["contextmenu", onContextMenu],
			["keydown", onKeyDown],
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
