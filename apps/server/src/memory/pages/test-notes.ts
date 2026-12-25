import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import * as Y from "yjs";
import type { NotesStore } from "../../notes/store.js";

// What the tests of pages do to a note in the place of an editor. Made-up sentences only.

/** Adds blocks at the end of a page, as one saved update. */
export function appendBlocks(
	store: Pick<NotesStore, "loadDoc" | "appendUpdate">,
	noteId: string,
	blocks: unknown[],
): void {
	const state = store.loadDoc(noteId);
	const doc = new Y.Doc();
	if (state.snapshot) Y.applyUpdate(doc, state.snapshot);
	for (const update of state.updates) Y.applyUpdate(doc, update.bytes);
	let made: Uint8Array | undefined;
	doc.on("update", (update: Uint8Array) => {
		made = update;
	});
	const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	const length = content.length;
	content.applyDelta([
		...(length > 0 ? [{ retain: length }] : []),
		...slateNodesToInsertDelta(blocks as never),
	]);
	if (made) store.appendUpdate(noteId, made);
	doc.destroy();
}
