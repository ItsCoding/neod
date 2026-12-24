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

// What was typed into a page that is there while its connection was down: the page's document, kept in this browser until
// the server has it. Applying it again changes nothing, so it can be sent from any later visit.
const UNSENT = "neo.notes.entry-unsent.";

type Held = { databaseId: string; entryId: string; update: string };

function held(key: string): Held | null {
	try {
		return JSON.parse(localStorage.getItem(key) ?? "null") as Held | null;
	} catch {
		return null;
	}
}

export function unsentPage(databaseId: string, entryId: string) {
	const key = UNSENT + entryId;
	return {
		read(): Uint8Array | null {
			const update = held(key)?.update;
			return update
				? Uint8Array.from(atob(update), (c) => c.charCodeAt(0))
				: null;
		},
		write(update: Uint8Array) {
			let binary = "";
			for (const byte of update) binary += String.fromCharCode(byte);
			const value: Held = { databaseId, entryId, update: btoa(binary) };
			try {
				localStorage.setItem(key, JSON.stringify(value));
			} catch {
				// Full or refused: the editor stays open and the window asks before it closes.
			}
		},
		clear() {
			try {
				localStorage.removeItem(key);
			} catch {
				// Nothing was stored.
			}
		},
	};
}

export const hasUnsent = (entryId: string): boolean =>
	held(UNSENT + entryId) !== null;

/** The entries of this database with text typed here that may not be in their page yet. */
export function waitingEntries(databaseId: string): string[] {
	const found = new Set<string>();
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (key?.startsWith(UNSENT)) {
				const value = held(key);
				if (value?.databaseId === databaseId) found.add(value.entryId);
			}
			// A text for a page not made yet does not say its database: the server does.
			if (key?.startsWith(PREFIX)) found.add(key.slice(PREFIX.length));
		}
	} catch {
		// Nothing is stored here.
	}
	return [...found];
}
