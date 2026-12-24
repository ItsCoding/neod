import { NeoError } from "@neo/shared";
import type { Db } from "../db/open.js";
import { AttachmentFailure } from "./attachments.js";
import type { NotesService } from "./events.js";
import { keepSharedFiles } from "./version-files.js";

// "Delete for good" of a note: its files first, then its rows. Used by the Notes router and, for the page of an entry, by
// the databases router.

/** The note and everything below it: a title or a place changes the path of all of it in the JSON backup. */
export function withDescendants(
	tree: readonly { id: string; parentId: string | null }[],
	id: string,
): string[] {
	const out = [id];
	for (let i = 0; i < out.length; i += 1) {
		for (const node of tree) {
			if (node.parentId === out[i]) out.push(node.id);
		}
	}
	return out;
}

/**
 * Notes being deleted for good right now, per store. A delete first removes the attachments (which waits for the storage) and
 * only then the rows; a restore in between would bring back a note whose files are gone, so while a note is in here neither it,
 * nor anything below it, nor an ancestor that would bring it back can be restored or deleted again.
 */
const deleting = new WeakMap<object, Set<string>>();
export const deletingOf = (store: object): Set<string> => {
	const known = deleting.get(store);
	if (known) return known;
	const set = new Set<string>();
	deleting.set(store, set);
	return set;
};

/** Deletes a trashed note for good and returns the ids removed. */
export async function deleteNoteForever(
	db: Db,
	{ store, files }: NotesService,
	id: string,
): Promise<string[]> {
	// The attachments of the note and of everything under it go first: a storage that cannot be reached stops the
	// delete (the note stays in the trash) instead of leaving files nobody can reach. Only a trashed note is purged;
	// a live one is left to the store, which answers CONFLICT.
	const subtree = withDescendants(store.tree(), id);
	const busy = deletingOf(store);
	if (subtree.some((note) => busy.has(note)))
		throw new NeoError("CONFLICT", "That note is already being deleted");
	// An upload that started before the note went to the trash is still running: its file would land after the purge.
	if (
		files &&
		subtree.some((note) => files.attachments.activeUploads(note) > 0)
	)
		throw new NeoError(
			"CONFLICT",
			"A file is still being uploaded into that note; try again in a moment",
		);
	// Marked until the rows are gone (or the delete failed): a restore meanwhile is refused, so the files of a note
	// that comes back are never the ones removed here.
	for (const note of subtree) busy.add(note);
	try {
		if (files && store.get(id)?.trashedAt != null) {
			// What another page, version or entry still uses becomes that one's, so the purge below leaves it.
			await keepSharedFiles({ db, store }, new Set(subtree), busy);
			for (const note of subtree) {
				try {
					await files.attachments.purgeNote(note);
				} catch (error) {
					if (error instanceof AttachmentFailure)
						throw new NeoError(
							"UNAVAILABLE",
							`The attachments could not be deleted, so the note was kept: ${error.message}`,
						);
					throw error;
				}
			}
		}
		return store.deleteForever(id);
	} finally {
		for (const note of subtree) busy.delete(note);
	}
}
