// Every block of a page needs an id of its own: block selection, dragging and the block menu find blocks by it, so two
// blocks with one id are both deleted when one is selected. Two things keep that from happening.
//
// New blocks: Plate's `NodeId` gives a split or inserted block its id by changing the operation on the way in, and
// slate-yjs records the operation it is handed. So `NodeId` has to be the outer of the two, or the stored page keeps the
// old id. It must also leave alone what comes from the document (another device, undo, redo): an id changed there would
// only be changed in this editor, not in the page.
import { NodeIdPlugin } from "platejs";
import type { PlateEditor } from "platejs/react";

/** The part of a slate-yjs editor used here (`@slate-yjs/core` is not a dependency of the web app itself). */
type SharedEditor = {
	applyRemoteEvents: (events: unknown, origin: unknown) => void;
	flushLocalChanges: () => void;
};

const shared = (editor: unknown): SharedEditor | null =>
	typeof (editor as Partial<SharedEditor>).applyRemoteEvents === "function"
		? (editor as SharedEditor)
		: null;

/** Editors that are applying a change from the document right now. */
const applyingRemote = new WeakSet<object>();

/** `NodeId` around slate-yjs: the low priority has its overrides applied after the Yjs plugin's. */
export const BlockIdPlugin = NodeIdPlugin.configure(({ editor }) => ({
	priority: -1,
	options: { filter: () => !applyingRemote.has(editor) },
})).extend({
	extendEditor: ({ editor }) => {
		const plate = editor as unknown as PlateEditor;
		const yjs = shared(editor);
		if (yjs) {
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
			};
		}
		return editor;
	},
});
