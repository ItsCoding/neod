import { BlockSelectionPlugin } from "@platejs/selection/react";
import type { PlateEditor } from "platejs/react";
import type { MouseEvent } from "react";

/**
 * The selectable blocks around an element of the page, innermost first. Not a table's row: it shows no selection of its
 * own, so beside a cell's lines the table is what is meant.
 */
function blocksAround(target: Element): string[] {
	const ids: string[] = [];
	for (
		let block = target.closest(".slate-selectable");
		block;
		block = block.parentElement?.closest(".slate-selectable") ?? null
	) {
		const id = block.getAttribute("data-block-id");
		if (id && block.tagName !== "TR") ids.push(id);
	}
	return ids;
}

/**
 * A right click or a long press in the page: selects the block it is about, the innermost one under the pointer. A block
 * that already is part of a selection keeps it. In the line the text cursor is in, the browser's own menu is meant:
 * the event goes no further, to nothing that would open the block menu. (Plate's own handlers are switched off: one on
 * every block around the pointer, the outermost had the last word.)
 */
export function selectBlockForMenu(editor: PlateEditor, event: MouseEvent) {
	const target = event.target as Element;
	// (a drag handle selects its block itself when it is pressed)
	if (target.closest(".slate-gutterLeft")) return;
	const around = blocksAround(target);
	const [id] = around;
	if (!id) return;
	const { selectedIds } = editor.getOptions(BlockSelectionPlugin);
	const { blockSelection } = editor.getApi(BlockSelectionPlugin);
	if (event.shiftKey) return blockSelection.add(id);
	if (around.some((each) => selectedIds?.has(each))) return;
	const cursor = editor.selection ? editor.api.block() : undefined;
	if (
		cursor &&
		!editor.api.isVoid(cursor[0]) &&
		target.closest(".slate-selectable") ===
			editor.api.toDOMNode(cursor[0])?.closest(".slate-selectable")
	)
		return event.stopPropagation();
	editor.setOption(BlockSelectionPlugin, "selectedIds", new Set([id]));
}
