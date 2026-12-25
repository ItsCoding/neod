// A change that is one step of undo of its own: nothing typed just before or after goes with it.
import type { PlateEditor } from "platejs/react";

export function asOwnStep(editor: PlateEditor, change: () => void) {
	const yjs = editor as unknown as {
		undoManager?: { stopCapturing(): void };
		flushLocalChanges?: () => void;
	};
	const apart = () => {
		// What was typed just before goes into the shared document as a step of its own.
		yjs.flushLocalChanges?.();
		yjs.undoManager?.stopCapturing();
	};
	apart();
	editor.tf.withNewBatch(() => editor.tf.withoutNormalizing(change));
	apart();
}
