import * as Y from "yjs";
import type { NotesStore } from "./store.js";

// Pages edited before P-114 stored their text for the search only when a snapshot was taken, so a page whose updates were never
// folded (it is not opened again) stays unsearchable. This pass, run once shortly after the start, opens each such page the way
// the sync does, folds its updates into a snapshot and stores the text with it: the same step the sync takes when the last editor
// leaves. A page that is folded drops out of the list, so the next start finds only what is new.

/** The most pages one pass takes on; the rest wait for the next start (a page that was folded is not met again). */
export const BACKFILL_MAX_PAGES = 500;

export interface BackfillLog {
	info(fields: Record<string, unknown>, message: string): void;
	warn(fields: Record<string, unknown>, message: string): void;
}

export interface BackfillResult {
	/** Pages that were looked at. */
	checked: number;
	/** Pages whose text is stored now. */
	indexed: number;
	/** Pages that could not be read or saved (they are tried again at the next start). */
	failed: number;
}

/**
 * One pass. Pages are handled one at a time, with the event loop given back after each, so the server answers while it runs.
 * Never throws; `stopped()` ends it early (the server is closing). Nothing of a page's text is logged.
 */
export async function backfillTextIndex(
	store: NotesStore,
	log: BackfillLog,
	options: {
		/** The text of a page for the search (`plainTextOf`). */
		textOf: (doc: Y.Doc) => string;
		stopped?: () => boolean;
		/** A page an editor has open is left to the sync, which folds and indexes it itself. */
		isOpen?: (id: string) => boolean;
		maxPages?: number;
	},
): Promise<BackfillResult> {
	const result: BackfillResult = { checked: 0, indexed: 0, failed: 0 };
	let ids: string[];
	try {
		ids = store.pagesWithUnfoldedUpdates(
			options.maxPages ?? BACKFILL_MAX_PAGES,
		);
	} catch (error) {
		log.warn(
			{ name: error instanceof Error ? error.name : "unknown" },
			"notes text index backfill could not list the pages",
		);
		return result;
	}
	for (const id of ids) {
		if (options.stopped?.()) break;
		if (options.isOpen?.(id)) continue;
		result.checked += 1;
		const doc = new Y.Doc();
		try {
			const saved = store.loadDoc(id);
			if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot);
			for (const update of saved.updates) Y.applyUpdate(doc, update.bytes);
			// Updates whose dependencies are missing are left out, as the sync leaves them out when it opens the page.
			doc.store.pendingStructs = null;
			doc.store.pendingDs = null;
			const upTo = saved.updates.reduce(
				(newest, update) => Math.max(newest, update.seq),
				saved.upToSeq,
			);
			store.saveSnapshot(
				id,
				Y.encodeStateAsUpdate(doc),
				upTo,
				options.textOf(doc),
			);
			result.indexed += 1;
		} catch (error) {
			// Also a page that was folded by an open editor in the meantime (the snapshot no longer fits): it was indexed there.
			result.failed += 1;
			log.warn(
				{ page: id, name: error instanceof Error ? error.name : "unknown" },
				"notes text index backfill skipped a page",
			);
		} finally {
			doc.destroy();
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	if (result.checked > 0)
		log.info({ ...result }, "notes text index backfill finished");
	return result;
}
