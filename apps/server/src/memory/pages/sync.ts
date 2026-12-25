import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import * as Y from "yjs";
import type { NotesLive } from "../../notes/events.js";
import type { NotesStore } from "../../notes/store.js";
import { plainTextOf } from "../../notes/sync.js";
import { applyPlan, planDoc, referencesIn, takenIn } from "./doc.js";
import { liveNote, loadDoc, readBlocks } from "./notes-doc.js";
import type { Pages } from "./store.js";

// Makes the note of a page hold the references the tables say it should, after they changed. It can run any number of
// times; a stop anywhere is made good by the next run of it.

export interface DocEditor {
	/** Changes the document of a page, saved and shown to who has it open. No version of the page is kept for it. */
	edit(noteId: string, change: (content: Y.XmlText) => void): void;
}

export function createDocEditor(deps: {
	store: Pick<
		NotesStore,
		"get" | "loadDoc" | "appendUpdate" | "saveSnapshot" | "tree"
	>;
	/** The editor of open pages; absent with Notes off, and before the server listens. */
	live(): NotesLive | undefined;
}): DocEditor {
	const { store } = deps;
	/** A page nobody has open: one in the trash, or with no live editor at all. */
	function stored(noteId: string, change: (content: Y.XmlText) => void) {
		const doc = loadDoc(store, noteId);
		try {
			let made: Uint8Array | undefined;
			doc.on("update", (update: Uint8Array) => {
				made = update;
			});
			doc.transact(() => change(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)));
			if (!made) return;
			const seq = store.appendUpdate(noteId, made);
			// folded at once, so that what was taken out is not kept in an update
			store.saveSnapshot(
				noteId,
				Y.encodeStateAsUpdate(doc),
				seq,
				plainTextOf(doc),
			);
		} finally {
			doc.destroy();
		}
	}
	return {
		edit(noteId, change) {
			const live = deps.live();
			if (live && liveNote(store, noteId))
				live.edit(noteId, null, change, undefined, { quiet: true });
			else stored(noteId, change);
		},
	};
}

export interface SyncDeps {
	pages: Pick<
		Pages,
		"page" | "wanted" | "kept" | "markInserted" | "unmarkInserted" | "gone"
	>;
	store: Pick<NotesStore, "get" | "loadDoc" | "tree">;
	editor: DocEditor;
}

/** A page in the trash is not written. */
export function syncPage(deps: SyncDeps, pageId: string): void {
	const { pages, store, editor } = deps;
	const page = pages.page(pageId);
	if (!page || page.goneAt !== null) return;
	if (!store.get(page.noteId)) {
		pages.gone(page.id);
		return;
	}
	if (!liveNote(store, page.noteId)) return;
	const plan = planDoc(
		readBlocks(store, page.noteId),
		pages.wanted(page.id),
		pages.kept(),
	);
	if (plan.insert.length > 0 || plan.remove.length > 0)
		editor.edit(page.noteId, (content) => applyPlan(content, plan));
	// what neod took out it may put in again, should it be read again
	pages.unmarkInserted(plan.remove);
	pages.markInserted([...plan.inserted, ...plan.insert.map((i) => i.id)]);
}

/**
 * The paragraphs of these pages that are the owner's now: taken over, or taken out, by any hand and at any time. Read
 * from the documents and noted for good (`Pages.observe`), also for paragraphs that are hidden or dropped just now.
 */
export function ownerTook(
	deps: {
		pages: Pick<Pages, "page" | "observe">;
		store: SyncDeps["store"];
	},
	pageIds: string[],
): string[] {
	return pageIds.flatMap((id) => {
		const page = deps.pages.page(id);
		if (!page || page.goneAt !== null || !deps.store.get(page.noteId))
			return [];
		const blocks = readBlocks(deps.store, page.noteId);
		return deps.pages.observe(page.id, {
			references: new Set(referencesIn(blocks)),
			taken: takenIn(blocks),
		});
	});
}
