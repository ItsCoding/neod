// Every block of a page needs an id of its own: block selection, dragging and the block menu find blocks by it, so two
// blocks with one id are both deleted when one is selected. Two things keep that from happening.
//
// New blocks: Plate's `NodeId` gives a split or inserted block its id by changing the operation on the way in, and
// slate-yjs records the operation it is handed. So `NodeId` has to be the outer of the two, or the stored page keeps the
// old id. It must also leave alone what comes from the document (another device, undo, redo): an id changed there would
// only be changed in this editor, not in the page.
//
// Pages stored before this have equal ids. They are not touched on opening; `repairBlockIds` gives the second and later
// blocks of an id a new one right before something goes by id.
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { ElementApi, NodeApi, NodeIdPlugin, type Path } from "platejs";
import type { PlateEditor } from "platejs/react";

/** The part of a slate-yjs editor used here (`@slate-yjs/core` is not a dependency of the web app itself). */
type SharedEditor = {
	sharedRoot: { doc: { transact: (run: () => void, origin: unknown) => void } };
	applyRemoteEvents: (events: unknown, origin: unknown) => void;
	isLocalOrigin: (origin: unknown) => boolean;
	flushLocalChanges: () => void;
};

const shared = (editor: unknown): SharedEditor | null =>
	typeof (editor as Partial<SharedEditor>).applyRemoteEvents === "function"
		? (editor as SharedEditor)
		: null;

/** The origin of the repair's transaction: ours (not applied back to the editor), but none that undo tracks. */
const REPAIR = Symbol("repair-block-ids");

/** Editors that are applying a change from the document right now. */
const applyingRemote = new WeakSet<object>();

/**
 * Gives every block whose id an earlier block already has a new one, and says whether it changed anything. The first one
 * keeps the id. The new ids follow from the old, so two devices that do this at the same moment choose the same ones. It
 * reaches the other devices like any edit, is no step of undo, and does nothing in a page that can only be read.
 */
export function repairBlockIds(editor: PlateEditor): boolean {
	if (editor.api.isReadOnly()) return false;
	const taken = new Set<string>();
	const again: { path: Path; id: string }[] = [];
	for (const [node, path] of NodeApi.nodes(editor)) {
		if (!ElementApi.isElement(node) || typeof node.id !== "string") continue;
		if (taken.has(node.id)) again.push({ path, id: node.id });
		else taken.add(node.id);
	}
	if (again.length === 0) return false;

	const renumber = () => {
		for (const { path, id } of again) {
			let n = 2;
			while (taken.has(`${id}-${n}`)) n += 1;
			taken.add(`${id}-${n}`);
			// The operation itself: `setNodes` is turned onto the selected blocks while there is a block selection.
			// biome-ignore lint/suspicious/noExplicitAny: Plate types `apply` as unknown
			(editor as any).apply({
				type: "set_node",
				path,
				properties: { id },
				newProperties: { id: `${id}-${n}` },
			});
		}
	};
	const yjs = shared(editor);
	// what is still waiting is a step of its own, under its own origin
	yjs?.flushLocalChanges();
	editor.tf.withoutSaving(() => {
		renumber();
		// A transaction inside another takes the outer one's origin.
		yjs?.sharedRoot.doc.transact(() => yjs.flushLocalChanges(), REPAIR);
	});
	return true;
}

const selecting = (editor: PlateEditor) =>
	(editor.getOption(BlockSelectionPlugin, "selectedIds")?.size ?? 0) > 0;

/**
 * `NodeId` around slate-yjs (the low priority: its overrides are applied after the Yjs plugin's), and the repair whenever
 * blocks become selected or the page changes under a selection, so that an id in a selection always means one block.
 */
export const BlockIdPlugin = NodeIdPlugin.configure(({ editor }) => ({
	priority: -1,
	options: { filter: () => !applyingRemote.has(editor) },
})).extend({
	extendEditor: ({ editor }) => {
		const plate = editor as unknown as PlateEditor;
		plate
			.getOptionsStore(BlockSelectionPlugin)
			?.subscribe("selectedIds", () => {
				if (selecting(plate)) repairBlockIds(plate);
			});

		const yjs = shared(editor);
		if (yjs) {
			const isLocalOrigin = yjs.isLocalOrigin;
			yjs.isLocalOrigin = (origin) =>
				origin === REPAIR || isLocalOrigin(origin);

			const apply = yjs.applyRemoteEvents;
			yjs.applyRemoteEvents = (events, origin) => {
				// Held back so that what the normalizers add afterwards counts as ours again.
				plate.tf.withoutNormalizing(() => {
					applyingRemote.add(editor);
					try {
						apply(events, origin);
					} finally {
						applyingRemote.delete(editor);
					}
				});
				yjs.flushLocalChanges();
				if (selecting(plate)) repairBlockIds(plate);
			};
		}
		return editor;
	},
});
