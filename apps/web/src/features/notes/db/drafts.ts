// What is typed for an entry's page before the page is there. It is kept in this browser until it is in the page, so that
// closing the panel, a reload or a page that could not be made loses nothing.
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

export function writeDraft(entryId: string, text: string): void {
	if (!text) {
		clearDraft(entryId);
		return;
	}
	memory.set(entryId, text);
	try {
		localStorage.setItem(PREFIX + entryId, text);
	} catch {
		// Kept in memory.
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
