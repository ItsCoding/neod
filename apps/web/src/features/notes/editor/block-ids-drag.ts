// A drag holds the id and the node its block had when it was taken up. A change from another device that arrives before
// the drop can give that id to another block (an editor of the released version copies ids), so the drag also remembers
// where its blocks are, and the drop goes by those places.
import { DndPlugin, type DragItemNode } from "@platejs/dnd";
import { NodeApi, type PathRef, type TElement } from "platejs";
import type { PlateEditor } from "platejs/react";
import { flushSync } from "react-dom";
import { repairBlockIds } from "@/features/notes/editor/block-ids";

/** The places of the last drag in an editor, followed until the next one begins (a drop can reach two targets). */
const followed = new WeakMap<PlateEditor, PathRef[]>();

/** For `useDraggable`'s `drag`: what is added to the drag when the block with this id is taken up. */
export const takeUp = (editor: PlateEditor, id: unknown) => ({
	item: () => {
		for (const ref of followed.get(editor) ?? []) ref.unref();
		const dragging = editor.getOption(DndPlugin, "draggingId") as unknown;
		const all =
			Array.isArray(dragging) && dragging.length > 1 && dragging.includes(id)
				? [id, ...dragging.filter((other) => other !== id)]
				: [id];
		const places = all.flatMap((one) => {
			const entry = editor.api.node({ at: [], id: one as string });
			return entry ? [editor.api.pathRef(entry[1])] : [];
		});
		followed.set(editor, places);
		// Plate adds these to its own `id` and `element`; the type asks for a whole item.
		return { places } as unknown as DragItemNode;
	},
});

/**
 * Before a drop: points the drag at the blocks that were taken up, as they are now. `false` when none of them is in the
 * page any more: then there is nothing to move and nothing to select.
 */
export function stillThere(editor: PlateEditor, dragItem: unknown): boolean {
	const item = dragItem as {
		places?: PathRef[];
		id?: unknown;
		element?: TElement;
	};
	if (!item.places) return true;
	// ids mean one block each while the drop finds its blocks by them
	if (repairBlockIds(editor)) flushSync(() => editor.api.onChange());
	const blocks = item.places.flatMap((ref) =>
		ref.current ? [NodeApi.get(editor, ref.current) as TElement] : [],
	);
	const [first] = blocks;
	if (!first) return false;
	item.element = first;
	item.id = blocks.length > 1 ? blocks.map((block) => block.id) : first.id;
	return true;
}
