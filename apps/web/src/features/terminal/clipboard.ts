import {
	CLIPBOARD_MAX_ENTRIES,
	type ClipboardEntry,
	type ClipboardHistory,
} from "@neo/shared";
import { useSyncExternalStore } from "react";
import { clipboardWritten } from "@/lib/copied-pictures";

/** What the browser knows of a session's clipboard history (the server holds the real one, in memory). */
export type ClipboardState = {
	/** Oldest first. */
	entries: readonly ClipboardEntry[];
	/** Copies the server ignored (too large, too many). */
	dropped: number;
};

const EMPTY: ClipboardState = { entries: [], dropped: 0 };

/** A small store for one session; `useClipboardHistory` reads it. Not persisted anywhere: it is gone with the page. */
export class ClipboardStore {
	#state: ClipboardState = EMPTY;
	readonly #listeners = new Set<() => void>();

	get = (): ClipboardState => this.#state;

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	hasSubscribers(): boolean {
		return this.#listeners.size > 0;
	}

	/** The history the server has now (attach, reconnect, opening the panel). */
	replace(history: ClipboardHistory): void {
		this.#set({
			entries: history.entries.slice(-CLIPBOARD_MAX_ENTRIES),
			dropped: history.dropped,
		});
	}

	/** Changes whenever a clear or a repeated copy makes an answer that is still on its way out of date. */
	#epoch = 0;

	get epoch(): number {
		return this.#epoch;
	}

	/**
	 * What `terminal.clipboard.list` says, without losing a copy that was pushed while the answer was on its way: entries
	 * newer than the list's last one stay. `asked` is `epoch` from before the query; if a clear or a repeat came in since,
	 * the answer is older than what the store knows and is ignored (the next open asks again).
	 */
	merge(history: ClipboardHistory, asked = this.#epoch): void {
		if (asked !== this.#epoch) return;
		const newest = history.entries.at(-1)?.id ?? 0;
		const pushed = this.#state.entries.filter((entry) => entry.id > newest);
		this.#set({
			entries: [...history.entries, ...pushed].slice(-CLIPBOARD_MAX_ENTRIES),
			dropped: history.dropped,
		});
	}

	/**
	 * A new copy. An older one (a pushed entry that the history already has) is ignored. The newest entry again (same id) is
	 * the same text copied once more: it takes the new time.
	 */
	push(entry: ClipboardEntry): void {
		const last = this.#state.entries.at(-1);
		if (last && entry.id < last.id) return;
		if (last && entry.id === last.id) this.#epoch += 1;
		const kept =
			last && entry.id === last.id
				? this.#state.entries.slice(0, -1)
				: this.#state.entries;
		this.#set({
			...this.#state,
			entries: [...kept, entry].slice(-CLIPBOARD_MAX_ENTRIES),
		});
	}

	clear(): void {
		this.#epoch += 1;
		if (this.#state === EMPTY) return;
		this.#set(EMPTY);
	}

	#set(next: ClipboardState): void {
		this.#state = next;
		for (const listener of [...this.#listeners]) listener();
	}
}

const stores = new Map<string, ClipboardStore>();

/** The store of a session, made on first use. */
export function clipboardStore(sessionId: string): ClipboardStore {
	let store = stores.get(sessionId);
	if (!store) {
		store = new ClipboardStore();
		stores.set(sessionId, store);
	}
	return store;
}

const holders = new Map<string, number>();

/**
 * A terminal of this session is open; returns the function that says it was closed. When the last one closes the history
 * is forgotten in this browser (the server still has it until the session ends), but the store object stays if something
 * (a panel that is still unmounting, a remount) is subscribed to it, so no one is left on an orphan.
 */
export function retainClipboard(sessionId: string): () => void {
	holders.set(sessionId, (holders.get(sessionId) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const left = (holders.get(sessionId) ?? 1) - 1;
		if (left > 0) {
			holders.set(sessionId, left);
			return;
		}
		holders.delete(sessionId);
		const store = stores.get(sessionId);
		store?.clear();
		if (store && !store.hasSubscribers()) stores.delete(sessionId);
	};
}

export function useClipboardHistory(sessionId: string): ClipboardState {
	const store = clipboardStore(sessionId);
	return useSyncExternalStore(store.subscribe, store.get);
}

/**
 * Puts text on the browser's clipboard. The async API needs a secure context, focus and (Safari) a user gesture; where it
 * is missing or refuses, the old `execCommand("copy")` is tried, which works inside a click handler. Rejects when neither
 * did, so the caller can offer a button.
 */
export async function copyText(text: string): Promise<void> {
	clipboardWritten();
	try {
		if (!navigator.clipboard?.writeText) throw new Error("no clipboard API");
		await navigator.clipboard.writeText(text);
		return;
	} catch {
		// try the fallback
	}
	if (!legacyCopy(text)) throw new Error("the browser refused to copy");
}

function legacyCopy(text: string): boolean {
	const area = document.createElement("textarea");
	area.value = text;
	area.setAttribute("readonly", "");
	area.setAttribute("aria-hidden", "true");
	area.style.cssText =
		"position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none";
	const active = document.activeElement;
	document.body.append(area);
	try {
		area.select();
		return document.execCommand("copy");
	} catch {
		return false;
	} finally {
		area.remove();
		if (active instanceof HTMLElement) active.focus({ preventScroll: true });
	}
}

/**
 * Controls and invisible characters that change how text reads or pastes: bidi marks and overrides, zero-width,
 * separators, fillers, the tag characters U+E0000-E007F (invisible ASCII that programs and LLMs read) and the
 * variation selectors U+FE00-FE0D and U+E0100-E01EF (runs of them hide bytes behind a visible character).
 * U+FE0E and U+FE0F are handled in `visibleText`: normal after an emoji or symbol, hidden text otherwise.
 */
const INVISIBLE =
	// biome-ignore lint/suspicious/noMisleadingCharacterClass: single code points on purpose
	/[\u{ad}\u{34f}\u{61c}\u{115f}\u{1160}\u{180e}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2060}-\u{206f}\u{3164}\u{fe00}-\u{fe0d}\u{feff}\u{ffa0}\u{fff9}-\u{fffb}\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;

const isVariationSelector = (char: string | undefined): boolean => {
	const code = char?.codePointAt(0) ?? 0;
	return (
		(code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef)
	);
};

/**
 * What the panel shows for an entry: the text with every control character and invisible character made visible
 * (`␛` for ESC, `␍` for CR, `‹U+202E›` for a bidi override), so the owner sees what "Copy" would paste. Newline and tab stay.
 * Only for display; what is copied is the original text. `hidden` counts the characters replaced.
 */
export function visibleText(text: string): { text: string; hidden: number } {
	let hidden = 0;
	let out = "";
	const chars = [...text];
	for (const [i, char] of chars.entries()) {
		const code = char.codePointAt(0) ?? 0;
		// A lone U+FE0E/U+FE0F after a non-ASCII base is the emoji/text style; after ASCII, or in a run, it hides data.
		const strayStyle =
			(code === 0xfe0e || code === 0xfe0f) &&
			((chars[i - 1]?.codePointAt(0) ?? 0) < 0x80 ||
				isVariationSelector(chars[i - 1]) ||
				isVariationSelector(chars[i + 1]));
		if (char === "\n" || char === "\t") out += char;
		else if (code < 0x20) {
			hidden += 1;
			out += String.fromCodePoint(0x2400 + code);
		} else if (code === 0x7f) {
			hidden += 1;
			out += "␡";
		} else if (
			(code >= 0x80 && code <= 0x9f) ||
			strayStyle ||
			INVISIBLE.test(char)
		) {
			hidden += 1;
			out += `‹U+${code.toString(16).toUpperCase().padStart(4, "0")}›`;
		} else out += char;
	}
	return { text: out, hidden };
}
