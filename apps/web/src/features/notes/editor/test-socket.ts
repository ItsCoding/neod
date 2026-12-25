// A stand-in for neo's `/ws/notes/:id` server and the browser WebSocket, for tests. The server speaks the same
// y-websocket messages as apps/server/src/notes/sync.ts: it answers a client's sync step 1, relays updates and awareness
// to the other clients, and keeps its own Y.Doc.
import { NOTES_ACCESS_MESSAGE, NOTES_CLOSE } from "@neo/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import type { SocketLike } from "./collab";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

export class FakeSocket implements SocketLike {
	binaryType = "blob";
	readyState = 0;
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	/** Open, but nothing gets through either way, and nothing says so (a network that changed, a laptop that slept). */
	dead = false;
	/** What is still waiting to leave this device. */
	bufferedAmount = 0;
	/** Told that its changes are not taken. */
	toldNo = false;
	/** Messages the client sent before the server accepted it are dropped, like a real socket that is not open yet. */
	constructor(
		readonly url: string,
		private readonly server: FakeNotesServer,
	) {}

	send(data: Uint8Array) {
		if (this.readyState === 1) this.server.receive(this, data);
	}

	close(code = 1000) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.server.leave(this);
		// A client-initiated close is not reported to the client's own handlers (the provider detached them).
		void code;
	}

	/** Server side: the connection is established. */
	open() {
		this.readyState = 1;
		this.onopen?.({});
	}

	/** Server side: bytes to the client. */
	deliver(message: Uint8Array) {
		if (this.readyState !== 1 || this.dead) return;
		const copy = message.slice().buffer;
		this.onmessage?.({ data: copy });
	}

	/** Server side: the connection ends with a close code. */
	serverClose(code: number) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.server.leave(this);
		this.onclose?.({ code });
	}
}

export class FakeNotesServer {
	readonly doc = new Y.Doc();
	readonly awareness = new awarenessProtocol.Awareness(this.doc);
	readonly sockets: FakeSocket[] = [];
	/** False: new sockets stay in CONNECTING (the network is down). */
	reachable = true;
	/** As notes/sync.ts treats a client that may only view: its changes are dropped, the socket stays. */
	viewOnly = false;
	/** As notes/sync.ts: a question (sync step 1) this soon after the one before gets no answer. */
	questionGapMs = 0;
	private readonly questioned = new WeakMap<FakeSocket, number>();
	/** How long an answer takes to arrive: a slow line. */
	latency = 0;
	/** Changes are dropped without a word. */
	swallow = false;
	/** Close code for new connections instead of opening them (4401, 4404, ...). */
	refuseWith: number | null = null;

	constructor() {
		this.awareness.setLocalState(null);
		this.doc.on("update", (update: Uint8Array, origin: unknown) => {
			const message = this.syncMessage((encoder) =>
				syncProtocol.writeUpdate(encoder, update),
			);
			for (const socket of this.sockets) {
				if (socket !== origin) socket.deliver(message);
			}
		});
		this.awareness.on(
			"update",
			(
				change: { added: number[]; updated: number[]; removed: number[] },
				origin: unknown,
			) => {
				const message = this.awarenessMessage([
					...change.added,
					...change.updated,
					...change.removed,
				]);
				for (const socket of this.sockets) {
					if (socket !== origin) socket.deliver(message);
				}
			},
		);
	}

	/** The factory to hand to a provider (`createSocket`). */
	readonly createSocket = (url: string): SocketLike => {
		const socket = new FakeSocket(url, this);
		this.sockets.push(socket);
		queueMicrotask(() => {
			if (!this.sockets.includes(socket) || socket.readyState !== 0) return;
			if (!this.reachable) return;
			if (this.refuseWith !== null) {
				socket.serverClose(this.refuseWith);
				return;
			}
			socket.open();
			socket.deliver(
				this.syncMessage((encoder) =>
					syncProtocol.writeSyncStep1(encoder, this.doc),
				),
			);
			if (this.awareness.getStates().size > 0) {
				socket.deliver(
					this.awarenessMessage(Array.from(this.awareness.getStates().keys())),
				);
			}
		});
		return socket;
	};

	/** Sockets that are open. */
	get open() {
		return this.sockets.filter((s) => s.readyState === 1);
	}

	/** Drops every connection the way a network failure does. */
	dropAll(code = 1006) {
		for (const socket of [...this.sockets]) socket.serverClose(code);
	}

	leave(socket: FakeSocket) {
		const at = this.sockets.indexOf(socket);
		if (at >= 0) this.sockets.splice(at, 1);
		const lost = Array.from(this.awareness.getStates().keys()).filter(
			(client) => this.clientsOf.get(socket)?.has(client),
		);
		if (lost.length > 0) {
			awarenessProtocol.removeAwarenessStates(this.awareness, lost, null);
		}
	}

	private readonly clientsOf = new Map<FakeSocket, Set<number>>();

	/** Every connection there is now goes dead. */
	silence() {
		for (const socket of this.sockets) socket.dead = true;
	}

	private tellAccess(socket: FakeSocket) {
		socket.toldNo = this.viewOnly;
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, NOTES_ACCESS_MESSAGE);
		encoding.writeVarUint(encoder, this.viewOnly ? 0 : 1);
		socket.deliver(encoding.toUint8Array(encoder));
	}

	receive(socket: FakeSocket, data: Uint8Array) {
		if (socket.dead) return;
		const decoder = decoding.createDecoder(data);
		const type = decoding.readVarUint(decoder);
		if (type === MESSAGE_SYNC) {
			const question =
				decoding.peekVarUint(decoder) === syncProtocol.messageYjsSyncStep1;
			if (this.swallow && !question) return;
			if (this.viewOnly && !question) {
				this.tellAccess(socket);
				return;
			}
			if (this.questionGapMs > 0 && question) {
				const at = Date.now();
				if (at - (this.questioned.get(socket) ?? 0) < this.questionGapMs)
					return;
				this.questioned.set(socket, at);
			}
			const encoder = encoding.createEncoder();
			encoding.writeVarUint(encoder, MESSAGE_SYNC);
			syncProtocol.readSyncMessage(decoder, encoder, this.doc, socket);
			// As notes/sync.ts: what depends on data the server does not have is dropped, and the socket ends.
			const { store } = this.doc;
			if (store.pendingStructs || store.pendingDs) {
				store.pendingStructs = null;
				store.pendingDs = null;
				socket.serverClose(NOTES_CLOSE.BAD_FRAME);
				return;
			}
			if (encoding.length(encoder) > 1) {
				const answer = encoding.toUint8Array(encoder);
				if (this.latency > 0)
					setTimeout(() => socket.deliver(answer), this.latency);
				else socket.deliver(answer);
			}
			if (question && (this.viewOnly || socket.toldNo)) this.tellAccess(socket);
		} else if (type === MESSAGE_AWARENESS) {
			const update = decoding.readVarUint8Array(decoder);
			const before = new Set(this.awareness.getStates().keys());
			awarenessProtocol.applyAwarenessUpdate(this.awareness, update, socket);
			const mine = this.clientsOf.get(socket) ?? new Set<number>();
			for (const client of this.awareness.getStates().keys()) {
				if (!before.has(client)) mine.add(client);
			}
			this.clientsOf.set(socket, mine);
		}
	}

	private syncMessage(write: (encoder: encoding.Encoder) => void) {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		write(encoder);
		return encoding.toUint8Array(encoder);
	}

	private awarenessMessage(clients: number[]) {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
		encoding.writeVarUint8Array(
			encoder,
			awarenessProtocol.encodeAwarenessUpdate(this.awareness, clients),
		);
		return encoding.toUint8Array(encoder);
	}
}
