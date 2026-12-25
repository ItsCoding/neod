import { EventEmitter } from "node:events";
import {
	CLIPBOARD_MAX_ENTRIES,
	type ClipboardEntry,
	type ClipboardHistory,
	type SessionId,
} from "@neo/shared";
import { Osc52Parser } from "./osc52.js";

/** At most this many entries are accepted per session in any window of this length; the rest are dropped and counted. */
export const RATE_LIMIT_COUNT = 20;
export const RATE_LIMIT_WINDOW_MS = 10_000;
/** The texts of one session's history together. Older entries make room; the newest one always stays. */
export const MAX_HISTORY_BYTES = 2 * 1024 * 1024;

/** The same copy reported by another stream of the session within this long is one copy (see `ClipboardStore.add`). */
export const DUPLICATE_WINDOW_MS = 2000;

/** `repeated`: the text of the newest entry again (announced again, the entry moves to the new time). */
export type AddResult =
	"added" | "repeated" | "duplicate" | "rate-limited" | "ignored";

export interface ClipboardEvents {
	entry: [event: { sessionId: SessionId; entry: ClipboardEntry }];
	cleared: [event: { sessionId: SessionId }];
}

interface SessionClipboard {
	entries: ClipboardEntry[];
	bytes: number;
	nextId: number;
	dropped: number;
	/** When the entries accepted in the last window arrived. */
	accepted: number[];
	/** The stream and time of the newest accepted copy. */
	lastSource?: object;
	lastAt: number;
}

/**
 * The clipboard history of terminal sessions: what programs in a session copied with OSC 52, the last 50 per session,
 * shared by every device attached to it. RAM only. It is never written to the database, a file, a log or the audit trail,
 * and a session's history goes when the session ends (`drop`) or neo restarts. The content is untrusted input from whatever
 * runs in the session: it is stored and sent as text, nothing more.
 */
export class ClipboardStore {
	readonly events = new EventEmitter<ClipboardEvents>();
	readonly #clock: () => number;
	readonly #sessions = new Map<string, SessionClipboard>();
	readonly #known: (sessionId: string) => boolean;

	/** `known`: whether the session exists and is running; nothing is kept for any other id. */
	constructor(
		clock: () => number = Date.now,
		known: (sessionId: string) => boolean = () => true,
	) {
		this.#clock = clock;
		this.#known = known;
	}

	history(sessionId: string): ClipboardHistory {
		const session = this.#sessions.get(sessionId);
		return {
			entries: session ? [...session.entries] : [],
			dropped: session?.dropped ?? 0,
		};
	}

	/**
	 * An observer for one PTY output stream of a session: it looks for OSC 52 copies and adds them. It changes nothing in
	 * the stream (the caller forwards every byte) and never answers anything. One per attachment: each has its own parser state.
	 */
	tap(sessionId: SessionId): (chunk: Uint8Array) => void {
		const parser = new Osc52Parser();
		// Who reported a copy: one stream (device) of the session. See `add`.
		const source = {};
		return (chunk) => {
			for (const result of parser.push(chunk)) {
				if (result.kind === "copy") this.add(sessionId, result.text, source);
				else if (result.reason === "oversize") this.#drop(sessionId);
			}
		};
	}

	/**
	 * Adds a copy. `source` says which stream reported it (`tap` passes its own).
	 *
	 * - The same text as the newest entry, reported by ANOTHER stream within `DUPLICATE_WINDOW_MS` of the newest copy, is
	 *   the same copy seen by another tmux client (every attached device is a client and tmux's own copy commands send a
	 *   selection to all of them; neo's copy bindings and `load-buffer -w` send it to one): it counts once and says nothing.
	 * - The same text as the newest entry otherwise (the same stream, or later) is a new copy of it: the owner may have put
	 *   something else on their clipboard meanwhile. The list keeps one entry (no consecutive duplicates) but it moves to
	 *   the new time and the copy is announced again, so the controller's browser writes its clipboard again.
	 */
	add(sessionId: SessionId, text: string, source?: object): AddResult {
		if (text === "" || !this.#known(sessionId)) return "ignored";
		const session = this.#session(sessionId);
		const now = this.#clock();
		const newest = session.entries.at(-1);
		const repeat = newest?.text === text;
		if (
			repeat &&
			source !== undefined &&
			session.lastSource !== undefined &&
			source !== session.lastSource &&
			now - session.lastAt < DUPLICATE_WINDOW_MS
		) {
			return "duplicate";
		}
		session.accepted = session.accepted.filter(
			(at) => now - at < RATE_LIMIT_WINDOW_MS,
		);
		if (session.accepted.length >= RATE_LIMIT_COUNT) {
			session.dropped += 1;
			return "rate-limited";
		}
		session.accepted.push(now);
		session.lastSource = source;
		session.lastAt = now;
		if (newest && repeat) {
			const entry: ClipboardEntry = { ...newest, at: now };
			session.entries[session.entries.length - 1] = entry;
			this.events.emit("entry", { sessionId, entry });
			return "repeated";
		}
		const bytes = Buffer.byteLength(text);
		const entry: ClipboardEntry = { id: session.nextId, at: now, bytes, text };
		session.nextId += 1;
		session.entries.push(entry);
		session.bytes += bytes;
		while (
			session.entries.length > CLIPBOARD_MAX_ENTRIES ||
			(session.bytes > MAX_HISTORY_BYTES && session.entries.length > 1)
		) {
			const oldest = session.entries.shift();
			session.bytes -= oldest?.bytes ?? 0;
		}
		this.events.emit("entry", { sessionId, entry });
		return "added";
	}

	/** Empties the history and the dropped count (`terminal.clipboard.clear`). Ids keep counting. */
	clear(sessionId: string): void {
		const session = this.#sessions.get(sessionId);
		if (!session || (session.entries.length === 0 && session.dropped === 0)) {
			return;
		}
		session.entries = [];
		session.bytes = 0;
		session.dropped = 0;
		this.events.emit("cleared", { sessionId });
	}

	/** The session is over: nothing of it is kept. */
	drop(sessionId: string): void {
		this.#sessions.delete(sessionId);
	}

	#drop(sessionId: string): void {
		if (this.#known(sessionId)) this.#session(sessionId).dropped += 1;
	}

	#session(sessionId: string): SessionClipboard {
		let session = this.#sessions.get(sessionId);
		if (!session) {
			session = {
				entries: [],
				bytes: 0,
				nextId: 1,
				dropped: 0,
				accepted: [],
				lastAt: 0,
			};
			this.#sessions.set(sessionId, session);
		}
		return session;
	}
}
