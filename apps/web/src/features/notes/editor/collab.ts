// Live collaboration of one note: a Yjs provider for neo's sync socket `GET /ws/notes/<noteId>`
// (docs/superpowers/specs/notes-N1-as-built.md). The wire format is y-websocket's: every message starts with a varuint
// (0 sync, 1 awareness, 3 query awareness, and neod's own 4: whether changes are taken). This provider adds what the editor needs on top: reconnects with a growing
// delay, a state for the banner, and the server's close codes (signed out, page gone, too big) which end the retrying.
//
// Plate's `YjsPlugin` builds providers from a registered type, so `registerNotesProvider()` registers `NotesProvider`
// under the type "notes". The document keeps every local edit in memory while the socket is down; the state-vector exchange
// of the next connection merges both sides.
import { NOTES_ACCESS_MESSAGE, NOTES_CLOSE } from "@neo/shared";
import { registerProviderType, type UnifiedProvider } from "@platejs/yjs";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
/** The origin of what a kept copy puts into a document: not typed here. */
export const KEPT = "kept-copy";
/** How many times longer an answer is waited for, at most, after connections were given up for the lack of one. */
const PATIENCE_MAX = 16;
/** How long a question may stay without any answer before the connection is taken to be dead, and made anew. */
const ANSWER_MS = 8_000;
/** The same for the question asked after waking up: it is asked because the connection is in doubt. */
const PROBE_MS = 3_000;
/** The server ignores a question that follows another within a second. */
const ASK_GAP_MS = 1_100;

const MESSAGE_QUERY_AWARENESS = 3;

/** What the banner shows. `gone`, `signed-out`, `too-big` and `no-access` are final: the provider stops trying. */
export type CollabState =
	| "connecting"
	| "synced"
	| "offline"
	| "gone"
	| "signed-out"
	| "too-big"
	| "no-access";

/** What the status line says of a page: its connection, or that something typed is not confirmed. */
export type LiveState = CollabState | "unconfirmed";

/** The part of `WebSocket` the provider uses (tests pass a fake). */
export interface SocketLike {
	binaryType: string;
	readyState: number;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number }) => void) | null;
	onerror: ((event: unknown) => void) | null;
	send(data: Uint8Array): void;
	readonly bufferedAmount?: number;
	close(code?: number): void;
}

export type Backoff = {
	initialMs: number;
	maxMs: number;
	/** 0..1 share of the delay that is randomised. */
	jitter: number;
};

export const DEFAULT_BACKOFF: Backoff = {
	initialMs: 500,
	maxMs: 15_000,
	jitter: 0.3,
};

export type NotesProviderOptions = {
	/** `ws(s)://<panel>/ws/notes/<id>` (see `notesSocketUrl`). */
	url: string;
	/** Called on every state change. */
	onState?: (state: CollabState) => void;
	createSocket?: (url: string) => SocketLike;
	backoff?: Backoff;
	random?: () => number;
	/** Hands over how to ask the server what it holds; the answer comes as `onHeld`. */
	connected?: (ask: () => void) => void;
	/** The server holds everything that is in the document. */
	onHeld?: () => void;
	/** The server has what was typed before the last question; `newer`: more was typed since. */
	onAnswer?: (newer: boolean) => void;
	/** The server says that it drops this client's changes (false), or takes them again (true). */
	onAccess?: (may: boolean) => void;
	/** What the server says it has: its whole state vector (`all`), or how far the changes it sent go. */
	serverHas?: (
		vector: Map<number, number>,
		all: boolean,
		deleted?: Map<number, { clock: number; len: number }[]>,
	) => void;
};

type Handlers = {
	onConnect?: () => void;
	onDisconnect?: () => void;
	onError?: (error: Error) => void;
	onSyncChange?: (synced: boolean) => void;
};

const OPEN = 1;
const CATCH_UP_MS = 10_000;
/** A little more than the server's least time between two questions. */
const ASK_AGAIN_MS = 1_200;

/** The address of a note's socket, derived from where the panel is served (wss on https). */
export function notesSocketUrl(
	noteId: string,
	loc: Pick<Location, "protocol" | "host"> = window.location,
): string {
	const scheme = loc.protocol === "https:" ? "wss:" : "ws:";
	return `${scheme}//${loc.host}/ws/notes/${noteId}`;
}

/** The payload of a sync message. */
function secondOf(message: Uint8Array): Uint8Array {
	const decoder = decoding.createDecoder(message);
	decoding.readVarUint(decoder);
	decoding.readVarUint(decoder);
	return decoding.readVarUint8Array(decoder);
}

/** How far each writer's part of a document goes, and all that was deleted in it. */
type Contents = {
	clocks: Map<number, number>;
	deleted: ReturnType<typeof Y.createDeleteSetFromStructStore>;
};

const contentsOf = (doc: Y.Doc): Contents => ({
	clocks: Y.decodeStateVector(Y.encodeStateVector(doc)),
	deleted: Y.createDeleteSetFromStructStore(doc.store),
});

/** Whether an answer to "what do you have beyond all but the last change of each writer" covers all that is in `doc`. */
export function serverHolds(doc: Y.Doc, answer: Uint8Array): boolean {
	return covers(contentsOf(doc), answer);
}

function covers({ clocks, deleted }: Contents, answer: Uint8Array): boolean {
	const theirs = Y.decodeUpdate(answer);
	const ends = new Map<number, number>();
	for (const struct of theirs.structs) {
		if (struct instanceof Y.Skip) continue;
		const { client, clock } = struct.id;
		ends.set(client, Math.max(ends.get(client) ?? 0, clock + struct.length));
	}
	for (const [client, clock] of clocks) {
		if ((ends.get(client) ?? 0) < clock) return false;
	}
	// Deletions do not move a clock: each one here must be in the server's list. Both lists are walked once, side by side:
	// a page with a long past has tens of thousands of them, and this is asked after every pause in typing.
	for (const [client, items] of deleted.clients) {
		const held = [...(theirs.ds.clients.get(client) ?? [])].sort(
			(a, b) => a.clock - b.clock,
		);
		let next = 0;
		// how far the server's ranges that start at or before the place looked at reach
		let to = 0;
		for (const item of items) {
			for (
				let range = held[next];
				range && range.clock <= Math.max(item.clock, to);
				range = held[++next]
			)
				to = Math.max(to, range.clock + range.len);
			if (to < item.clock + item.len) return false;
		}
	}
	return true;
}

export class NotesProvider implements UnifiedProvider {
	readonly type = "notes";
	readonly awareness: awarenessProtocol.Awareness;
	readonly document: Y.Doc;

	#options: NotesProviderOptions;
	#handlers: Handlers;
	#socket: SocketLike | null = null;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#attempt = 0;
	#want = false;
	#destroyed = false;
	#connected = false;
	#synced = false;
	/**
	 * Whether the server's sync step 1 has been answered on this socket. Until then local updates are held: edits made offline
	 * only reach the server inside the step 2 of that answer (which carries the whole local document), and an update sent before
	 * it would depend on data the server does not have yet.
	 */
	#answered = false;
	/** A question about what the server holds is waiting for its answer. */
	#asked = false;
	/** Whether no sync step 2 has come since the last question. */
	#unanswered = false;
	/** Who waits to be in step with the server; `asked`: their own question is out. */
	#waiting: { asked: boolean; done: (caught: boolean) => void }[] = [];
	/** What was in the document when the unanswered question was asked. */
	#askedFor: Contents | null = null;
	/** Doubled by each connection given up without an answer, on a line that may only be very slow. */
	#patience = 1;
	#askedAt = 0;
	#askLater: ReturnType<typeof setTimeout> | null = null;
	/** Runs until the server says anything at all. */
	#deadline: ReturnType<typeof setTimeout> | null = null;
	/** The server said that it drops this socket's changes. */
	#noChanges = false;
	#state: CollabState = "connecting";

	constructor({
		awareness,
		doc,
		options,
		...handlers
	}: {
		awareness?: awarenessProtocol.Awareness;
		doc?: Y.Doc;
		options: NotesProviderOptions;
	} & Handlers) {
		if (!doc) throw new Error("NotesProvider needs a document");
		this.document = doc;
		this.awareness = awareness ?? new awarenessProtocol.Awareness(doc);
		this.#options = options;
		this.#handlers = handlers;
		doc.on("update", this.#onDocUpdate);
		this.awareness.on("update", this.#onAwarenessUpdate);
		if (typeof window !== "undefined") {
			window.addEventListener("online", this.#onOnline);
			document.addEventListener("visibilitychange", this.#onWake);
		}
		options.connected?.(this.#ask);
	}

	get isConnected() {
		return this.#connected;
	}

	get isSynced() {
		return this.#synced;
	}

	/** True while a socket is open or being opened, or a retry is scheduled: Plate then calls `destroy()` on unmount. */
	get isConnectionPending() {
		return !this.#destroyed && (this.#socket !== null || this.#timer !== null);
	}

	get state() {
		return this.#state;
	}

	connect = () => {
		if (this.#destroyed) return;
		this.#want = true;
		if (this.#isFinal() || this.#socket || this.#timer) return;
		this.#open();
	};

	disconnect = () => {
		this.#want = false;
		this.#clearTimer();
		this.#closeSocket(1000);
	};

	destroy = () => {
		if (this.#destroyed) return;
		this.disconnect();
		this.#destroyed = true;
		this.document.off("update", this.#onDocUpdate);
		this.awareness.off("update", this.#onAwarenessUpdate);
		if (typeof window !== "undefined") {
			window.removeEventListener("online", this.#onOnline);
			document.removeEventListener("visibilitychange", this.#onWake);
		}
	};

	/**
	 * Resolves true once all that the server had when it got a question of this call is in the document (and it has what was
	 * sent before); false when there is no connection, or no answer in time. The server ignores a question that comes within
	 * a second of the one before (apps/server/src/notes/sync.ts), so one without an answer is asked again.
	 */
	catchUp = (timeoutMs = CATCH_UP_MS): Promise<boolean> => {
		if (!this.#synced) return Promise.resolve(false);
		return new Promise((resolve) => {
			let again: ReturnType<typeof setTimeout> | undefined;
			const done = (caught: boolean) => {
				clearTimeout(end);
				clearTimeout(again);
				this.#waiting = this.#waiting.filter((w) => w !== waiter);
				resolve(caught);
			};
			const end = setTimeout(() => done(false), timeoutMs);
			const waiter = { asked: false, done };
			const ask = () => {
				// an answer to somebody else's question, still to come, must not pass for ours
				// (never longer than one turn, also when the clock was set back)
				const wait = this.#unanswered
					? Math.min(ASK_AGAIN_MS, this.#askedAt + ASK_AGAIN_MS - Date.now())
					: 0;
				if (wait > 0) {
					again = setTimeout(ask, wait);
					return;
				}
				waiter.asked = true;
				this.#expect(ANSWER_MS);
				this.#question(
					this.#syncMessage((encoder) =>
						syncProtocol.writeSyncStep1(encoder, this.document),
					),
				);
				again = setTimeout(ask, ASK_AGAIN_MS);
			};
			this.#waiting.push(waiter);
			ask();
		});
	};

	get isDestroyed() {
		return this.#destroyed;
	}

	/** Sends a sync step 1. The server ignores one that comes too soon after the last (`#ask` waits for that). */
	#question(message: Uint8Array) {
		this.#askedAt = Date.now();
		this.#unanswered = true;
		this.#send(message);
	}

	#isFinal() {
		return (
			this.#state === "gone" ||
			this.#state === "signed-out" ||
			this.#state === "too-big" ||
			this.#state === "no-access"
		);
	}

	#setState(state: CollabState) {
		if (this.#state === state) return;
		this.#state = state;
		this.#options.onState?.(state);
	}

	#setSynced(synced: boolean) {
		if (this.#synced === synced) return;
		this.#synced = synced;
		this.#handlers.onSyncChange?.(synced);
	}

	#clearTimer() {
		if (this.#timer !== null) clearTimeout(this.#timer);
		this.#timer = null;
	}

	#closeSocket(code: number) {
		const socket = this.#socket;
		if (!socket) return;
		this.#socket = null;
		socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
		try {
			socket.close(code);
		} catch {
			// Already closing.
		}
		this.#lost();
	}

	/** The socket is gone (closed by us or by the other side). */
	#lost() {
		const wasConnected = this.#connected;
		this.#connected = false;
		this.#answered = false;
		this.#asked = false;
		this.#unanswered = false;
		for (const { done } of this.#waiting) done(false);
		this.#noChanges = false;
		this.#answeredInTime();
		if (this.#askLater !== null) clearTimeout(this.#askLater);
		this.#askLater = null;
		this.#setSynced(false);
		// The other devices' cursors are only valid while we hear from them.
		const others = Array.from(this.awareness.getStates().keys()).filter(
			(client) => client !== this.document.clientID,
		);
		awarenessProtocol.removeAwarenessStates(this.awareness, others, this);
		if (wasConnected) this.#handlers.onDisconnect?.();
	}

	#open() {
		const create =
			this.#options.createSocket ??
			((url: string) => new WebSocket(url) as unknown as SocketLike);
		let socket: SocketLike;
		try {
			socket = create(this.#options.url);
		} catch (error) {
			this.#handlers.onError?.(
				error instanceof Error ? error : new Error(String(error)),
			);
			this.#scheduleRetry();
			return;
		}
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		if (this.#attempt === 0) this.#setState("connecting");
		socket.onopen = () => {
			if (this.#socket !== socket) return;
			this.#connected = true;
			this.#handlers.onConnect?.();
			this.#question(
				this.#syncMessage((encoder) =>
					syncProtocol.writeSyncStep1(encoder, this.document),
				),
			);
			const local = this.awareness.getLocalState();
			if (local !== null) {
				this.#send(this.#awarenessMessage([this.document.clientID]));
			}
		};
		socket.onmessage = (event) => {
			if (this.#socket !== socket) return;
			const data = event.data;
			if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return;
			this.#answeredInTime();
			try {
				this.#receive(
					data instanceof ArrayBuffer
						? new Uint8Array(data)
						: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
				);
			} catch (error) {
				this.#handlers.onError?.(
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		};
		socket.onerror = () => {
			// `close` follows with the code; nothing to do here.
		};
		socket.onclose = (event) => {
			if (this.#socket !== socket) return;
			this.#socket = null;
			this.#lost();
			this.#afterClose(event.code);
		};
	}

	#afterClose(code: number) {
		if (code === NOTES_CLOSE.UNAUTHENTICATED) {
			this.#setState("signed-out");
			return;
		}
		if (code === NOTES_CLOSE.GONE) {
			this.#setState("gone");
			return;
		}
		if (code === NOTES_CLOSE.FORBIDDEN) {
			this.#setState("no-access");
			return;
		}
		if (code === NOTES_CLOSE.TOO_BIG) {
			this.#setState("too-big");
			return;
		}
		this.#setState("offline");
		if (this.#want) this.#scheduleRetry();
	}

	#scheduleRetry() {
		if (!this.#want || this.#destroyed) return;
		this.#setState("offline");
		const { initialMs, maxMs, jitter } =
			this.#options.backoff ?? DEFAULT_BACKOFF;
		const base = Math.min(maxMs, initialMs * 2 ** this.#attempt);
		const random = (this.#options.random ?? Math.random)();
		const delay = Math.round(base * (1 - jitter + jitter * random));
		this.#attempt += 1;
		this.#timer = setTimeout(() => {
			this.#timer = null;
			if (this.#want && !this.#destroyed) this.#open();
		}, delay);
	}

	#onOnline = () => {
		if (!this.#want || this.#destroyed || this.#isFinal()) return;
		// The socket may be one of the network before: ask, and do not wait for it to notice.
		if (this.#socket) {
			this.#ask(PROBE_MS);
			return;
		}
		// The network is back: do not wait for the rest of the delay.
		this.#clearTimer();
		this.#open();
	};

	/** The window is looked at again, maybe after the computer slept. */
	#onWake = () => {
		if (document.visibilityState === "visible") this.#onOnline();
	};

	#answeredInTime() {
		if (this.#deadline !== null) clearTimeout(this.#deadline);
		this.#deadline = null;
	}

	#expect(within: number, waiting = Number.POSITIVE_INFINITY) {
		if (within === PROBE_MS) this.#answeredInTime();
		if (this.#deadline !== null) return;
		this.#deadline = setTimeout(() => {
			this.#deadline = null;
			const left = this.#socket?.bufferedAmount ?? 0;
			// Still busy sending something large: the question is behind it.
			if (left > 0 && left < waiting) {
				this.#expect(within, left);
				return;
			}
			this.#patience = Math.min(PATIENCE_MAX, this.#patience * 2);
			this.#reopen("offline");
		}, within * this.#patience);
	}

	/** Drops this socket and makes another at once. */
	#reopen(state: CollabState) {
		if (!this.#want || this.#destroyed) return;
		this.#closeSocket(1000);
		this.#clearTimer();
		this.#attempt = Math.max(this.#attempt, 1);
		this.#setState(state);
		this.#open();
	}

	#send(message: Uint8Array) {
		const socket = this.#socket;
		if (socket && socket.readyState === OPEN) socket.send(message);
	}

	#syncMessage(write: (encoder: encoding.Encoder) => void) {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		write(encoder);
		return encoding.toUint8Array(encoder);
	}

	#awarenessMessage(clients: number[]) {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
		encoding.writeVarUint8Array(
			encoder,
			awarenessProtocol.encodeAwarenessUpdate(this.awareness, clients),
		);
		return encoding.toUint8Array(encoder);
	}

	#receive(message: Uint8Array) {
		const decoder = decoding.createDecoder(message);
		const type = decoding.readVarUint(decoder);
		switch (type) {
			case MESSAGE_SYNC: {
				const encoder = encoding.createEncoder();
				encoding.writeVarUint(encoder, MESSAGE_SYNC);
				this.#note(message);
				// A copy of the answer, before it is read away.
				const answer =
					this.#asked &&
					decoding.peekVarUint(decoder) === syncProtocol.messageYjsSyncStep2
						? secondOf(message)
						: null;
				const syncType = syncProtocol.readSyncMessage(
					decoder,
					encoder,
					this.document,
					this,
				);
				if (encoding.length(encoder) > 1) {
					this.#send(encoding.toUint8Array(encoder));
				}
				if (syncType === syncProtocol.messageYjsSyncStep1)
					this.#answered = true;
				if (syncType === syncProtocol.messageYjsSyncStep2 && !this.#synced) {
					this.#attempt = 0;
					this.#setSynced(true);
					this.#setState("synced");
				}
				if (syncType === syncProtocol.messageYjsSyncStep2) {
					this.#unanswered = false;
					for (const { asked, done } of this.#waiting) if (asked) done(true);
				}
				if (answer) {
					this.#asked = false;
					const all = serverHolds(this.document, answer);
					// Whether it has what was there at the question, deletions too.
					if (all || (this.#askedFor && covers(this.#askedFor, answer))) {
						this.#patience = 1;
						this.#options.onAnswer?.(!all);
					}
					if (all) this.#options.onHeld?.();
				}
				break;
			}
			case MESSAGE_AWARENESS:
				awarenessProtocol.applyAwarenessUpdate(
					this.awareness,
					decoding.readVarUint8Array(decoder),
					this,
				);
				break;
			case NOTES_ACCESS_MESSAGE: {
				const may = decoding.readVarUint(decoder) === 1;
				if (may === !this.#noChanges) break;
				this.#noChanges = !may;
				this.#options.onAccess?.(may);
				// The first exchange of a new connection carries everything that was dropped on this one.
				if (may) this.#reopen("connecting");
				break;
			}
			case MESSAGE_QUERY_AWARENESS:
				this.#send(
					this.#awarenessMessage(Array.from(this.awareness.getStates().keys())),
				);
				break;
			default:
			// An unknown type is ignored (the server never sends one).
		}
	}

	/** Tells what a sync message of the server says about what it has, before the message takes effect. */
	#note(message: Uint8Array) {
		if (!this.#options.serverHas) return;
		const decoder = decoding.createDecoder(message);
		decoding.readVarUint(decoder);
		const type = decoding.readVarUint(decoder);
		const payload = decoding.readVarUint8Array(decoder);
		if (type === syncProtocol.messageYjsSyncStep1) {
			const states = decoding.createDecoder(payload);
			const vector = new Map<number, number>();
			for (let n = decoding.readVarUint(states); n > 0; n--) {
				const client = decoding.readVarUint(states);
				vector.set(client, decoding.readVarUint(states));
			}
			this.#options.serverHas(vector, true);
			return;
		}
		const ends = new Map<number, number>();
		const end = (client: number, clock: number) =>
			ends.set(client, Math.max(ends.get(client) ?? 0, clock));
		const { structs, ds } = Y.decodeUpdate(payload);
		for (const struct of structs) {
			if (struct instanceof Y.Skip) continue;
			end(struct.id.client, struct.id.clock + struct.length);
		}
		// What it says is deleted, it has had: it never keeps a deletion of something it does not know.
		for (const [client, items] of ds.clients)
			for (const item of items) end(client, item.clock + item.len);
		this.#options.serverHas(ends, false, ds.clients);
	}

	/**
	 * A sync step 1 that claims to lack the last change of every writer: the server's step 2 then carries it when it has it,
	 * and its list of deletions, so that "it holds it" is read from what it says and not from what was sent to it.
	 */
	#ask = (within = ANSWER_MS) => {
		if (!this.#synced) return;
		// (a clock that was set back must not hold the question up)
		const since = Math.abs(Date.now() - this.#askedAt);
		if (since < ASK_GAP_MS) {
			this.#askLater ??= setTimeout(() => {
				this.#askLater = null;
				this.#ask(within);
			}, ASK_GAP_MS - since);
			return;
		}
		this.#askedAt = Date.now();
		if (!this.#asked) this.#askedFor = contentsOf(this.document);
		const clocks = Y.decodeStateVector(Y.encodeStateVector(this.document));
		const vector = encoding.createEncoder();
		encoding.writeVarUint(vector, clocks.size);
		for (const [client, clock] of clocks) {
			encoding.writeVarUint(vector, client);
			encoding.writeVarUint(vector, Math.max(0, clock - 1));
		}
		this.#asked = true;
		// Before it is sent: the answer ends the wait.
		this.#expect(within);
		this.#question(
			this.#syncMessage((encoder) => {
				encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
				encoding.writeVarUint8Array(encoder, encoding.toUint8Array(vector));
			}),
		);
	};

	#onDocUpdate = (update: Uint8Array, origin: unknown) => {
		if (origin === this || !this.#answered) return;
		this.#send(
			this.#syncMessage((encoder) => {
				// A kept copy goes as the exchange of a new connection does: what it takes away was removed some time ago,
				// and the server keeps a version first.
				if (origin === KEPT) {
					encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
					encoding.writeVarUint8Array(encoder, update);
				} else syncProtocol.writeUpdate(encoder, update);
			}),
		);
	};

	#onAwarenessUpdate = (
		change: { added: number[]; updated: number[]; removed: number[] },
		origin: unknown,
	) => {
		if (origin === this) return;
		const clients = [...change.added, ...change.updated, ...change.removed];
		this.#send(this.#awarenessMessage(clients));
	};
}

let registered = false;

/** Makes `{type: "notes", options}` a provider type for Plate's `YjsPlugin` (idempotent). */
export function registerNotesProvider(): void {
	if (registered) return;
	registered = true;
	registerProviderType("notes", NotesProvider);
}
