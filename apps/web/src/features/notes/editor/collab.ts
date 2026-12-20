// Live collaboration of one note: a Yjs provider for neo's sync socket `GET /ws/notes/<noteId>`
// (docs/superpowers/specs/notes-N1-as-built.md). The wire format is y-websocket's: every message starts with a varuint
// (0 sync, 1 awareness, 3 query awareness). This provider adds what the editor needs on top: reconnects with a growing
// delay, a state for the banner, and the server's close codes (signed out, page gone, too big) which end the retrying.
//
// Plate's `YjsPlugin` builds providers from a registered type, so `registerNotesProvider()` registers `NotesProvider`
// under the type "notes". The document keeps every local edit in memory while the socket is down; the state-vector exchange
// of the next connection merges both sides.
import { NOTES_CLOSE } from "@neo/shared";
import { registerProviderType, type UnifiedProvider } from "@platejs/yjs";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import type * as Y from "yjs";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_QUERY_AWARENESS = 3;

/** What the banner shows. `gone`, `signed-out` and `too-big` are final: the provider stops trying. */
export type CollabState =
	"connecting" | "synced" | "offline" | "gone" | "signed-out" | "too-big";

/** The part of `WebSocket` the provider uses (tests pass a fake). */
export interface SocketLike {
	binaryType: string;
	readyState: number;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number }) => void) | null;
	onerror: ((event: unknown) => void) | null;
	send(data: Uint8Array): void;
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
};

type Handlers = {
	onConnect?: () => void;
	onDisconnect?: () => void;
	onError?: (error: Error) => void;
	onSyncChange?: (synced: boolean) => void;
};

const OPEN = 1;

/** The address of a note's socket, derived from where the panel is served (wss on https). */
export function notesSocketUrl(
	noteId: string,
	loc: Pick<Location, "protocol" | "host"> = window.location,
): string {
	const scheme = loc.protocol === "https:" ? "wss:" : "ws:";
	return `${scheme}//${loc.host}/ws/notes/${noteId}`;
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
		}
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
		}
	};

	#isFinal() {
		return (
			this.#state === "gone" ||
			this.#state === "signed-out" ||
			this.#state === "too-big"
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
			this.#send(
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
		// The network is back: do not wait for the rest of the delay.
		if (!this.#want || this.#destroyed || this.#socket || this.#isFinal())
			return;
		this.#clearTimer();
		this.#open();
	};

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
				break;
			}
			case MESSAGE_AWARENESS:
				awarenessProtocol.applyAwarenessUpdate(
					this.awareness,
					decoding.readVarUint8Array(decoder),
					this,
				);
				break;
			case MESSAGE_QUERY_AWARENESS:
				this.#send(
					this.#awarenessMessage(Array.from(this.awareness.getStates().keys())),
				);
				break;
			default:
			// An unknown type is ignored (the server never sends one).
		}
	}

	#onDocUpdate = (update: Uint8Array, origin: unknown) => {
		if (origin === this || !this.#answered) return;
		this.#send(
			this.#syncMessage((encoder) => syncProtocol.writeUpdate(encoder, update)),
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
