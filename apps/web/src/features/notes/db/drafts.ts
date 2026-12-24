// What is typed for an entry's page before the page is there. It is kept in this browser until it is in the page, so that
// closing the panel, a reload or a page that could not be made loses nothing.
import { unsentRecords } from "../editor/unsent";

const PREFIX = "neo.notes.entry-draft.";

/** Also when the browser refuses to store: the draft then lasts as long as this window. */
const memory = new Map<string, string>();

export function readDraft(entryId: string): string {
	try {
		return localStorage.getItem(PREFIX + entryId) ?? "";
	} catch {
		return memory.get(entryId) ?? "";
	}
}

/** False when this browser would not store it. */
export function writeDraft(entryId: string, text: string): boolean {
	if (!text) {
		clearDraft(entryId);
		return true;
	}
	memory.set(entryId, text);
	try {
		localStorage.setItem(PREFIX + entryId, text);
		return true;
	} catch {
		// Kept in memory.
		return false;
	}
}

export function clearDraft(entryId: string): void {
	memory.delete(entryId);
	try {
		localStorage.removeItem(PREFIX + entryId);
	} catch {
		// Nothing was stored.
	}
}

/** The entries of this database with text typed here that may not be in their page yet. */
export function waitingEntries(databaseId: string): string[] {
	const found = new Set<string>();
	for (const record of unsentRecords()) {
		if (record.databaseId === databaseId && record.entryId && !record.refused)
			found.add(record.entryId);
	}
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			// A text for a page not made yet does not say its database: the server does.
			if (key?.startsWith(PREFIX)) found.add(key.slice(PREFIX.length));
		}
	} catch {
		// Nothing is stored here.
	}
	return [...found];
}
