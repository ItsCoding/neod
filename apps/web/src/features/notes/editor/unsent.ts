// What was typed into a page and that the server has not confirmed: the page's document, kept in this browser until the
// server says it holds all of it. Applying it again changes nothing, so it can be sent from any later visit, and it merges
// with what others wrote meanwhile. Every tab keeps its own copy, so that two tabs never write over each other.
//
// It is the owner's text, like the drafts of entry pages: signing out does not remove it, and it is gone once it is sent.
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import {
	type Backoff,
	NotesProvider,
	notesSocketUrl,
	type SocketLike,
} from "./collab";

const PREFIX = "neo.notes.unsent.";
/** A copy is written at once, and then at most this often while the typing goes on. */
const WRITE_GAP_MS = 250;
/** How long after the last change the server is asked what it holds. It ignores a second question within one second. */
const ASK_MS = 1200;
const ASK_MAX_MS = 30_000;
/** The origin of what a kept copy puts into a document: not typed here. */
const KEPT = "kept-copy";

/** Where an entry's page belongs: the database loads the entry to send its text. */
export type KeptFor = { databaseId: string; entryId: string };

type Stored = Partial<KeptFor> & {
	update: string;
	at: number;
	/** The server refused it as too large: it is not applied again, only offered to be copied. */
	refused?: boolean;
};

export type UnsentRecord = Stored & {
	key: string;
	noteId: string;
	raw: string;
};

const listeners = new Set<() => void>();
const changed = () => {
	for (const listener of listeners) listener();
};

/** Told when a copy appears, changes or goes, in this tab or another one. */
export function watchUnsent(listener: () => void): () => void {
	listeners.add(listener);
	window.addEventListener("storage", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", listener);
	};
}

export function unsentRecords(noteId?: string): UnsentRecord[] {
	const found: UnsentRecord[] = [];
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (!key?.startsWith(PREFIX)) continue;
			const note = key.slice(PREFIX.length).split(".")[0] ?? "";
			if (noteId !== undefined && note !== noteId) continue;
			const raw = localStorage.getItem(key);
			if (raw === null) continue;
			try {
				const value = JSON.parse(raw) as Stored;
				if (typeof value?.update === "string")
					found.push({ ...value, key, noteId: note, raw });
			} catch {
				// Not a copy of ours.
			}
		}
	} catch {
		// This browser gives no storage.
	}
	return found.sort((a, b) => a.at - b.at);
}

const bytesOf = (update: string) =>
	Uint8Array.from(atob(update), (c) => c.charCodeAt(0));

function textOf(update: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < update.length; i += 0x8000)
		binary += String.fromCharCode(...update.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** Removes a copy that nobody has written since it was read. */
function removeUnchanged(key: string, raw: string): void {
	try {
		if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
	} catch {
		// Nothing is stored.
	}
}

export function discardUnsent(noteId: string): void {
	for (const record of unsentRecords(noteId))
		removeUnchanged(record.key, record.raw);
	stopSender(noteId);
	changed();
}

/** The words of what is kept of a page, one line per block: to be copied when the page cannot take them. */
export function unsentText(noteId: string): string {
	const doc = new Y.Doc();
	for (const record of unsentRecords(noteId)) {
		try {
			Y.applyUpdate(doc, bytesOf(record.update));
		} catch {
			// A damaged copy does not hide the others.
		}
	}
	const walk = (text: Y.XmlText): string => {
		let out = "";
		for (const op of text.toDelta() as Array<{ insert: unknown }>) {
			if (typeof op.insert === "string") out += op.insert;
			else if (op.insert instanceof Y.XmlText) {
				if (out !== "" && !out.endsWith("\n")) out += "\n";
				out += `${walk(op.insert)}\n`;
			}
		}
		return out;
	};
	const text = walk(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText))
		.replace(/\n{2,}/g, "\n")
		.trim();
	doc.destroy();
	return text;
}

/** The copy that one open document keeps. */
export function createKeeper(
	ydoc: Y.Doc,
	noteId: string,
	{
		belongsTo,
		onStored,
	}: {
		belongsTo?: KeptFor;
		/** Whether the last write went through. */
		onStored?: (stored: boolean) => void;
	} = {},
) {
	const key = `${PREFIX}${noteId}.${Math.random().toString(36).slice(2, 10)}`;
	/** Copies of other tabs and earlier visits that are in this document now: key to what was read. */
	const absorbed = new Map<string, string>();
	let own = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let wrote = Number.NEGATIVE_INFINITY;

	const write = (refused = false) => {
		clearTimeout(timer);
		timer = undefined;
		wrote = Date.now();
		const value: Stored = {
			...belongsTo,
			update: textOf(Y.encodeStateAsUpdate(ydoc)),
			at: wrote,
			...(refused ? { refused } : null),
		};
		let stored = true;
		try {
			localStorage.setItem(key, JSON.stringify(value));
		} catch {
			// Full or refused: the text is only in this document.
			stored = false;
		}
		// What was taken over is in this copy now.
		if (stored) {
			for (const [other, raw] of absorbed) removeUnchanged(other, raw);
			absorbed.clear();
		}
		onStored?.(stored);
		changed();
	};

	return {
		/** Puts the copies of this page into the document. True when there was one. */
		load(): boolean {
			let any = false;
			for (const record of unsentRecords(noteId)) {
				if (record.refused || record.key === key) continue;
				if (absorbed.get(record.key) === record.raw) continue;
				try {
					Y.applyUpdate(ydoc, bytesOf(record.update), KEPT);
				} catch {
					continue;
				}
				absorbed.set(record.key, record.raw);
				any = true;
			}
			return any;
		},
		/** Something was typed. */
		typed() {
			own = true;
			if (timer !== undefined) return;
			const wait = wrote + WRITE_GAP_MS - Date.now();
			if (wait <= 0) write();
			else timer = setTimeout(write, wait);
		},
		/** Writes what still waits to be written (the tab is going). */
		flush() {
			if (timer !== undefined) write();
		},
		/** The server holds everything that is in the document. */
		confirmed() {
			clearTimeout(timer);
			timer = undefined;
			for (const [other, raw] of absorbed) removeUnchanged(other, raw);
			absorbed.clear();
			if (own) {
				try {
					localStorage.removeItem(key);
				} catch {
					// Nothing is stored.
				}
			}
			own = false;
			onStored?.(true);
			changed();
		},
		refused() {
			if (own || absorbed.size > 0) write(true);
		},
		/** Whether something here may not be on the server. */
		get pending() {
			return own || absorbed.size > 0;
		},
	};
}

/** Asks the server, after a pause and then ever more rarely, until it has confirmed. */
export function createAsker(ask: () => void, pending: () => boolean) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let wait = ASK_MS;
	const stop = () => clearTimeout(timer);
	const run = () => {
		if (!pending()) return;
		ask();
		wait = Math.min(ASK_MAX_MS, wait * 2);
		timer = setTimeout(run, wait);
	};
	return {
		soon() {
			stop();
			wait = ASK_MS;
			timer = setTimeout(run, wait);
		},
		stop,
	};
}

export type SendOptions = {
	createSocket?: (url: string) => SocketLike;
	backoff?: Backoff;
	url?: string;
};

const senders = new Map<string, () => void>();

export function stopSender(noteId: string): void {
	senders.get(noteId)?.();
}

export function stopSenders(): void {
	for (const stop of [...senders.values()]) stop();
}

/**
 * Sends what is kept of a page whose editor was closed before the server had it, without showing anything. It ends when the
 * server has it, or when the page cannot take it (the copy stays then).
 */
export function sendKept(noteId: string, options: SendOptions = {}): void {
	stopSender(noteId);
	let end = () => {};
	// One tick later: an editor that opens the same page at once takes over before anything is connected.
	const start = setTimeout(() => {
		const doc = new Y.Doc();
		const keeper = createKeeper(doc, noteId);
		if (!keeper.load()) {
			senders.delete(noteId);
			doc.destroy();
			return;
		}
		const awareness = new Awareness(doc);
		// Nobody is in the page: no cursor for the others.
		awareness.setLocalState(null);
		let ask = () => {};
		const asker = createAsker(
			() => ask(),
			() => keeper.pending,
		);
		const provider = new NotesProvider({
			doc,
			awareness,
			options: {
				url: options.url ?? notesSocketUrl(noteId),
				createSocket: options.createSocket,
				backoff: options.backoff,
				connected: (question) => {
					ask = question;
				},
				onHeld: () => {
					keeper.confirmed();
					stopSender(noteId);
				},
				onState: (state) => {
					asker.stop();
					if (state === "synced") asker.soon();
					if (state === "too-big") keeper.refused();
					if (state === "gone" || state === "signed-out" || state === "too-big")
						setTimeout(() => stopSender(noteId), 0);
				},
			},
		});
		end = () => {
			asker.stop();
			provider.destroy();
			awareness.destroy();
			doc.destroy();
		};
		provider.connect();
	}, 0);
	senders.set(noteId, () => {
		clearTimeout(start);
		senders.delete(noteId);
		end();
	});
}
