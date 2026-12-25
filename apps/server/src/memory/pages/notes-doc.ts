import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { yTextToSlateElement } from "@slate-yjs/core";
import * as Y from "yjs";
import { createNoteTreeReader } from "../../notes/readers.js";
import type { NotesStore } from "../../notes/store.js";

// A note as neod reads it here. Every update a socket sends is saved before it is relayed, so what the store holds is
// what the open editors have.

export function loadDoc(
	store: Pick<NotesStore, "loadDoc">,
	noteId: string,
): Y.Doc {
	const state = store.loadDoc(noteId);
	const doc = new Y.Doc();
	if (state.snapshot) Y.applyUpdate(doc, state.snapshot);
	for (const update of state.updates) Y.applyUpdate(doc, update.bytes);
	return doc;
}

/** The top-level blocks of a page; a page with nothing in it has none. */
export function readBlocks(
	store: Pick<NotesStore, "loadDoc">,
	noteId: string,
): unknown[] {
	const doc = loadDoc(store, noteId);
	try {
		const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		// read from a type with nothing in it, there is one bare text that is not there
		if (content.length === 0) return [];
		return yTextToSlateElement(content).children as unknown[];
	} finally {
		doc.destroy();
	}
}

/** The note while it is neither in the trash (its folders too) nor gone. */
export function liveNote(
	store: Pick<NotesStore, "get" | "tree">,
	noteId: string,
): { title: string } | null {
	const node = createNoteTreeReader(store).get(noteId);
	return node && node.trashedAt === null ? { title: node.title } : null;
}
