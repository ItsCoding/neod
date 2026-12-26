import type { IncomingMessage } from "node:http";
import {
	NeoError,
	NOTES_ACCESS_MESSAGE,
	NOTES_CLOSE,
	NOTES_LIMITS,
	NOTES_YJS_CONTENT_KEY,
	NoteId,
	type NotesLimits,
} from "@neo/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type { RawData, WebSocket } from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import type { FollowSocket } from "../access/follow.js";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth, Session } from "../auth/sessions.js";
import { isAllowedOrigin } from "../csrf.js";
import type { PanelPolicy } from "../panel-policy.js";
import type { RefusalAudit } from "../terminal/ws.js";
import type { NotesEvents, NotesLive } from "./events.js";
import { backfillTextIndex } from "./index-backfill.js";
import type { NotesStore } from "./store.js";
import { createVersionKeeper, type PageKeeper } from "./version-keeper.js";
import type { NoteVersions } from "./versions.js";

// `GET /ws/notes/:id`: the Yjs sync of one page, in the message format of y-websocket (a client that speaks it, such as
// y-websocket's own provider, works unchanged): every message starts with a varuint type, 0 sync (y-protocols/sync),
// 1 awareness (y-protocols/awareness), 3 query awareness. The server never edits a document: it applies what clients send,
// saves each accepted update before it relays it, and folds the updates into a snapshot now and then. Whatever a socket
// sends is untrusted bytes, and nothing of the text is ever logged or audited.

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_QUERY_AWARENESS = 3;
const OPEN = 1;
const REVALIDATE_MS = 10_000;
const PING_MS = 30_000;
/** Awareness ids one socket may speak for (a browser tab has one). */
const MAX_CONTROLLED_IDS = 8;
/** A second sync step 1 from the same socket within this long is ignored (each one is a full encode of the page). */
const STEP1_MIN_GAP_MS = 1000;
/** How long the policy's answer on whether a socket may edit is kept. */
const EDIT_CHECK_MS = 1000;
/** Bytes waiting to be sent to one socket, in multiples of the largest message; beyond this the socket is too slow and dropped. */
const MAX_BUFFERED_MESSAGES = 8;
/** Walking a document for its text stops after this many nodes. */
const MAX_TEXT_NODES = 200_000;
const MAX_TEXT_DEPTH = 64;

export interface NotesSyncDeps {
	/** The network of the request: a session only counts on the network it was made on. */
	networkOf: NetworkOfRequest;
	/** Holds a socket against the access policy. Absent in tests of the sync alone. */
	follow?: FollowSocket;
	auth: Auth;
	store: NotesStore;
	events: NotesEvents;
	/** Where versions of pages are kept. Absent: none are (tests of the sync alone). */
	versions?: NoteVersions;
	policy: PanelPolicy;
	/** Audit of refused upgrades: `notes.refused <reason>`. */
	audit: RefusalAudit;
	/** Whether the owner switched the `notes` feature on. Off: every upgrade is answered 404. */
	enabled: boolean;
	/** The address of the TCP peer. Tests replace it; it is never read from a header. */
	peerAddress?: (request: IncomingMessage) => string | undefined;
	/**
	 * Whether this request's session may change Notes right now (the network access policy: `notes` is view only from some
	 * networks, or needs a 2FA unlock). Asked for every update a socket sends, at most once a second; an update that is refused is
	 * dropped (audited `notes.refused access`) and the socket stays open, so the page can still be read live.
	 */
	mayEdit(request: FastifyRequest, session: Session): boolean;
	limits?: Partial<NotesLimits>;
	/** How often an open socket re-checks its session and its page. */
	revalidateMs?: number;
	/** How often an open socket is pinged; a socket that did not answer the last ping is dropped. */
	pingMs?: number;
	/** How long after the last update of a page its text is stored for the search. */
	indexMs?: number;
	/** How long after the start the one-time text index backfill runs. */
	backfillMs?: number;
}

/** The text of a page for the search: the blocks of the shared type `content`, one per line. Never throws. */
export function plainTextOf(
	doc: Y.Doc,
	maxChars: number = NOTES_LIMITS.maxSearchTextChars,
): string {
	let nodes = 0;
	let chars = 0;
	const walk = (text: Y.XmlText, depth: number): string => {
		if (depth > MAX_TEXT_DEPTH) return "";
		let out = "";
		for (const op of text.toDelta() as Array<{ insert: unknown }>) {
			if (++nodes > MAX_TEXT_NODES || chars > maxChars) break;
			if (typeof op.insert === "string") {
				out += op.insert;
				chars += op.insert.length;
			} else if (op.insert instanceof Y.XmlText) {
				// A mention, a date or a formula in a line reads in its line.
				if ((op.insert.getAttribute("neoInline") as unknown) === true) {
					out += walk(op.insert, depth + 1);
					continue;
				}
				if (out !== "" && !out.endsWith("\n")) out += "\n";
				out += `${walk(op.insert, depth + 1)}\n`;
			}
		}
		return out;
	};
	try {
		return walk(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText), 0)
			.replace(/\n{2,}/g, "\n")
			.trim()
			.slice(0, maxChars);
	} catch {
		// Another shared type under that name, or a document that cannot be read: nothing to search in.
		return "";
	}
}

const sizeOf = (data: RawData): number =>
	Array.isArray(data)
		? data.reduce((total, part) => total + part.length, 0)
		: data.byteLength;

const rawToBytes = (data: RawData): Uint8Array =>
	Array.isArray(data)
		? Buffer.concat(data)
		: data instanceof ArrayBuffer
			? new Uint8Array(data)
			: data;

interface Conn {
	socket: WebSocket;
	/** The awareness ids this socket speaks for; removed when it leaves. */
	controlled: Set<number>;
	close(code: number, reason: string): void;
}

/** What `ownAwarenessUpdate` needs to know of a socket. */
export interface AwarenessSpeaker {
	/** The awareness ids this socket speaks for; removed when it leaves. */
	controlled: Set<number>;
	close(code: number, reason: string): void;
}

/**
 * The part of an awareness update this socket may apply. A removal (null state) is only for an id the socket controls: a
 * null for an unknown id fires no event but still adds an entry to the awareness metadata (unbounded memory), and a null for
 * another device's id would take its presence away. An id that another socket controls is not touched. Null when nothing is left.
 * A state is judged by what y-protocols will store, which is its canonical JSON: `" null"` is a removal, and so is `1e400`
 * (it parses to Infinity, which JSON writes as `null`). Not JSON: throws (the caller ends the socket).
 */
export function ownAwarenessUpdate(
	update: Uint8Array,
	conn: AwarenessSpeaker,
	others: Iterable<AwarenessSpeaker>,
	maxIds: number = MAX_CONTROLLED_IDS,
): Uint8Array | null {
	const decoder = decoding.createDecoder(update);
	const count = decoding.readVarUint(decoder);
	const kept: Array<{ client: number; clock: number; state: string }> = [];
	const foreignIds = (client: number): boolean => {
		for (const other of others)
			if (other !== conn && other.controlled.has(client)) return true;
		return false;
	};
	for (let i = 0; i < count; i += 1) {
		const client = decoding.readVarUint(decoder);
		const clock = decoding.readVarUint(decoder);
		const state = JSON.stringify(JSON.parse(decoding.readVarString(decoder)));
		if (foreignIds(client)) continue;
		if (state === "null" && !conn.controlled.has(client)) continue;
		kept.push({ client, clock, state });
	}
	// A frame that would take the socket past its ids is refused as a whole, before anything is applied or relayed.
	const fresh = new Set(
		kept
			.filter((e) => e.state !== "null" && !conn.controlled.has(e.client))
			.map((e) => e.client),
	);
	if (conn.controlled.size + fresh.size > maxIds) {
		conn.close(1008, "too many awareness ids");
		return null;
	}
	if (kept.length === 0) return null;
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, kept.length);
	for (const entry of kept) {
		encoding.writeVarUint(encoder, entry.client);
		encoding.writeVarUint(encoder, entry.clock);
		encoding.writeVarString(encoder, entry.state);
	}
	return encoding.toUint8Array(encoder);
}

interface OpenDoc {
	id: string;
	doc: Y.Doc;
	awareness: awarenessProtocol.Awareness;
	conns: Set<Conn>;
	/** The newest seq saved (the store's, snapshot included). */
	lastSeq: number;
	updatesSinceSnapshot: number;
	/** The snapshot plus the updates since, in bytes. */
	docBytes: number;
	/** An update could not be saved: this document is dropped and reloaded from the store. */
	failed: boolean;
	/** Keeps the page as it was before a change (see `version-keeper.ts`). */
	kept: PageKeeper | undefined;
}

/** How long after the last update the text of a page is stored for the search (it does not wait for a snapshot). */
const INDEX_MS = 5000;
/** How long after the start the pass runs that indexes pages which were edited before the text was stored on a pause. */
export const BACKFILL_DELAY_MS = 1000;
/** How long the author of a server-side edit shows as a present peer in an open page. */
const AUTHOR_PRESENCE_MS = 4000;
/** The origin of a server-side edit: not a socket, so the update is relayed to every one of them. */
const LIVE_ORIGIN = "live-edit";

/**
 * Registers `GET /ws/notes/:id` and returns the server-side editor of the same open documents (`NotesService.live`): a change made
 * through it goes the way an editor's change goes (saved, then relayed to every socket), so open editors update at once.
 */
export function registerNotesSync(
	app: FastifyInstance,
	deps: NotesSyncDeps,
): NotesLive {
	const { auth, store, events } = deps;
	const limits = { ...NOTES_LIMITS, ...deps.limits };
	const peerOf =
		deps.peerAddress ??
		((request: IncomingMessage) => request.socket.remoteAddress);
	const docs = new Map<string, OpenDoc>();
	/** The timers that take a server-side author's presence away again, by page. */
	const presence = new Map<string, ReturnType<typeof setTimeout>>();
	/** The timers that store a page's text for the search once its updates stop, by page. */
	const indexing = new Map<string, ReturnType<typeof setTimeout>>();
	/**
	 * What may wait to be sent to one socket. It must be larger than the largest page: the first thing a device gets is the whole
	 * page (sync step 2, up to `maxDocBytes`), and a limit below that would drop the reader on the next cursor message, over and
	 * over on a slow link. Beyond a page there is room for `MAX_BUFFERED_MESSAGES` ordinary messages.
	 */
	const slowReaderLimit =
		limits.maxDocBytes + limits.maxUpdateBytes * MAX_BUFFERED_MESSAGES;

	const logError = (error: unknown, what: string) =>
		app.log.error(
			{ name: error instanceof Error ? error.name : "unknown" },
			what,
		);
	const keeper =
		deps.versions &&
		createVersionKeeper({
			versions: deps.versions,
			store,
			onError: (what, error) => logError(error, what),
		});

	/** A page that can be edited: it exists, is a page and is not in the trash. */
	const livePage = (id: string): boolean => {
		const node = store.get(id);
		return (
			node !== undefined && node.kind === "page" && node.trashedAt === null
		);
	};

	/** Whether the document holds updates it could not apply (their dependencies are missing). */
	const hasPending = (doc: Y.Doc): boolean =>
		doc.store.pendingStructs !== null || doc.store.pendingDs !== null;

	/** Drops updates the document could not apply. What is in the document stays what was integrated (and saved). */
	const clearPending = (doc: Y.Doc) => {
		doc.store.pendingStructs = null;
		doc.store.pendingDs = null;
	};

	const send = (conn: Conn, message: Uint8Array) => {
		const { socket } = conn;
		if (socket.readyState !== OPEN) return;
		if (socket.bufferedAmount > slowReaderLimit) {
			// A reader that cannot keep up would make the server hold its backlog in memory.
			conn.close(1013, "too slow");
			return;
		}
		socket.send(message, { binary: true }, (error) => {
			if (error) socket.terminate();
		});
	};

	const syncMessage = (write: (encoder: encoding.Encoder) => void) => {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		write(encoder);
		return encoding.toUint8Array(encoder);
	};

	const awarenessMessage = (
		awareness: awarenessProtocol.Awareness,
		clients: number[],
	) => {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
		encoding.writeVarUint8Array(
			encoder,
			awarenessProtocol.encodeAwarenessUpdate(awareness, clients),
		);
		return encoding.toUint8Array(encoder);
	};

	/**
	 * Stores the text of the page for the search, whatever state its snapshot is in (P-114). What the document holds is what is
	 * integrated; the text is not part of the saved updates, so it can always be made again.
	 */
	const indexText = (open: OpenDoc) => {
		clearTimeout(indexing.get(open.id));
		indexing.delete(open.id);
		if (open.failed) return;
		try {
			store.setPlainText(open.id, plainTextOf(open.doc));
		} catch (error) {
			logError(error, "notes text not indexed");
		}
	};

	/** Stores the text for the search once the updates of the page have paused for `INDEX_MS`. */
	const scheduleIndex = (open: OpenDoc) => {
		clearTimeout(indexing.get(open.id));
		const timer = setTimeout(() => {
			indexing.delete(open.id);
			if (docs.get(open.id) === open) indexText(open);
		}, deps.indexMs ?? INDEX_MS);
		timer.unref();
		indexing.set(open.id, timer);
	};

	/** Folds the updates into a snapshot and stores the text for the search. A failure keeps the updates, which are still saved. */
	const compact = (open: OpenDoc) => {
		// Never fold what the document only holds as pending (data whose dependencies the server lacks) into a snapshot.
		if (open.failed || hasPending(open.doc)) {
			// Said once per skipped fold; the text for the search is stored all the same.
			app.log.warn(
				{ page: open.id, failed: open.failed },
				"notes snapshot skipped",
			);
			indexText(open);
			return;
		}
		try {
			const bytes = Y.encodeStateAsUpdate(open.doc);
			store.saveSnapshot(open.id, bytes, open.lastSeq, plainTextOf(open.doc));
			open.updatesSinceSnapshot = 0;
			open.docBytes = bytes.byteLength;
			// The text was stored with the snapshot: nothing is waiting.
			clearTimeout(indexing.get(open.id));
			indexing.delete(open.id);
		} catch (error) {
			logError(error, "notes snapshot failed");
			indexText(open);
		}
	};

	/**
	 * The Yjs client id the server's own changes of a page were last made with, and how far it had counted then. Every id
	 * a page has seen stays in it for good, so it is used again, but only while the document counts exactly as far: then
	 * it holds everything ever made with that id, and nothing can get the same number twice. Else (a change that was not
	 * saved after all, another database) a new one is drawn.
	 */
	const writers = new Map<string, { client: number; clock: number }>();

	/** What `change` does to the page, made on a copy of it (nothing is saved or relayed): one update, or none. */
	const updateOfChange = (
		open: OpenDoc,
		change: (content: Y.XmlText) => void,
	): { update: Uint8Array | undefined; client: number } => {
		const scratch = new Y.Doc();
		try {
			Y.applyUpdate(scratch, Y.encodeStateAsUpdate(open.doc));
			// Set after the page is in: Yjs gives up an id that an update from elsewhere counts for.
			const writer = writers.get(open.id);
			if (writer && Y.getState(scratch.store, writer.client) === writer.clock)
				scratch.clientID = writer.client;
			let update: Uint8Array | undefined;
			scratch.on("update", (made: Uint8Array) => {
				update = made;
			});
			scratch.transact(() =>
				change(scratch.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)),
			);
			return { update, client: scratch.clientID };
		} finally {
			scratch.destroy();
		}
	};

	/** Removes a document from memory. `snapshot`: fold it into a snapshot first (not when it is known to differ from the store). */
	const release = (open: OpenDoc, snapshot: boolean) => {
		if (docs.get(open.id) !== open) return;
		docs.delete(open.id);
		clearTimeout(presence.get(open.id));
		presence.delete(open.id);
		clearTimeout(indexing.get(open.id));
		indexing.delete(open.id);
		if (snapshot && !open.failed && open.updatesSinceSnapshot > 0)
			compact(open);
		open.awareness.destroy();
		open.doc.destroy();
	};

	const dropAll = (open: OpenDoc, code: number, reason: string) => {
		for (const conn of [...open.conns]) conn.close(code, reason);
	};

	/** Loads a page from the store. Throws when the stored state cannot be read: never start from an empty document. */
	const openDoc = (id: string): OpenDoc => {
		const existing = docs.get(id);
		if (existing) return existing;
		const saved = store.loadDoc(id);
		const doc = new Y.Doc();
		let bytes = 0;
		if (saved.snapshot) {
			Y.applyUpdate(doc, saved.snapshot);
			bytes += saved.snapshot.byteLength;
		}
		for (const update of saved.updates) {
			Y.applyUpdate(doc, update.bytes);
			bytes += update.bytes.byteLength;
		}
		if (hasPending(doc)) {
			// A store that holds updates with missing dependencies (an old database, a partial restore): what cannot be applied is
			// left out, once, so that no later edit is blamed for it.
			logError(
				new Error("pending updates in the store"),
				`notes page ${id} has stored updates that cannot be applied; ignored`,
			);
			clearPending(doc);
		}
		const awareness = new awarenessProtocol.Awareness(doc);
		// The server has no presence of its own.
		awareness.setLocalState(null);
		const open: OpenDoc = {
			id,
			doc,
			awareness,
			conns: new Set(),
			lastSeq: saved.updates.reduce(
				(newest, update) => Math.max(newest, update.seq),
				saved.upToSeq,
			),
			updatesSinceSnapshot: saved.updates.length,
			docBytes: bytes,
			failed: false,
			kept: keeper?.page(id, doc),
		};

		// Saved first, then relayed: a device never sees an edit the server could lose.
		doc.on("update", (update: Uint8Array, origin: unknown) => {
			if (open.failed) return;
			// What was there is kept before the change is saved.
			open.kept?.changed(update);
			try {
				open.lastSeq = store.appendUpdate(id, update);
			} catch (error) {
				open.failed = true;
				logError(error, "notes update not saved");
				return;
			}
			open.docBytes += update.byteLength;
			open.updatesSinceSnapshot += 1;
			const message = syncMessage((encoder) =>
				syncProtocol.writeUpdate(encoder, update),
			);
			for (const conn of open.conns) if (conn !== origin) send(conn, message);
			events.emit({ kind: "content", ids: [id] });
			if (open.updatesSinceSnapshot >= limits.compactAfterUpdates)
				compact(open);
			else scheduleIndex(open);
		});

		awareness.on(
			"update",
			(
				change: { added: number[]; updated: number[]; removed: number[] },
				origin: unknown,
			) => {
				const from = origin as Conn | null;
				if (from && open.conns.has(from)) {
					for (const client of [...change.added, ...change.updated])
						from.controlled.add(client);
					for (const client of change.removed) from.controlled.delete(client);
					if (from.controlled.size > MAX_CONTROLLED_IDS) {
						from.close(1008, "too many awareness ids");
						return;
					}
				}
				const message = awarenessMessage(awareness, [
					...change.added,
					...change.updated,
					...change.removed,
				]);
				for (const conn of open.conns) if (conn !== from) send(conn, message);
			},
		);
		docs.set(id, open);
		return open;
	};

	// A page that went to the trash or was deleted: its sockets are closed (4404); the last one out takes the snapshot.
	const offChange = events.subscribe((change) => {
		if (change.kind !== "trashed" && change.kind !== "deleted") return;
		for (const id of change.ids) {
			const open = docs.get(id);
			if (open) dropAll(open, NOTES_CLOSE.GONE, "gone");
		}
	});
	// Pages that were edited before P-114 and never opened again have no text for the search: index them in the background, a
	// moment after the start, and never let a failure or a long pass hold the server up.
	let closing = false;
	if (deps.enabled) {
		const timer = setTimeout(() => {
			void backfillTextIndex(store, app.log, {
				textOf: plainTextOf,
				stopped: () => closing,
				isOpen: (id) => docs.has(id),
			}).catch((error) => logError(error, "notes text index backfill failed"));
		}, deps.backfillMs ?? BACKFILL_DELAY_MS);
		timer.unref();
		app.addHook("onClose", async () => {
			closing = true;
			clearTimeout(timer);
		});
	}
	app.addHook("onClose", async () => {
		offChange();
		for (const open of [...docs.values()]) {
			dropAll(open, NOTES_CLOSE.GOING_AWAY, "server stopping");
			// Sockets that were open have left by now or will not matter: fold what is in memory into the snapshot.
			release(open, true);
		}
	});

	/** Refuses an upgrade with a plain HTTP answer, before anything is switched. */
	const gate = async (
		request: FastifyRequest<{ Params: { id: string } }>,
		reply: FastifyReply,
	) => {
		const ip = deps.policy.clientIp(request, peerOf(request.raw));
		const refuse = (
			status: number,
			reason: string,
			message: string,
			target?: string,
			actor?: string,
		) => {
			try {
				deps.audit(reason, ip, target, actor);
			} catch (error) {
				logError(error, "notes audit failed");
			}
			// Node does not track the socket of an upgrade request: close it once the answer is out.
			reply.raw.once("finish", () => request.raw.socket.destroySoon());
			return reply.code(status).send({ error: message });
		};
		if (!deps.enabled) return refuse(404, "disabled", "Not found");
		if (!deps.policy.hostAllowed(request.headers.host))
			return refuse(421, "host", "Misdirected request");
		if (!isAllowedOrigin(deps.policy.allowedOrigins(), request.headers.origin))
			return refuse(403, "origin", "Forbidden");
		const cookie = request.headers.cookie;
		const session = cookie
			? auth.validate(cookie, deps.networkOf(request.raw))
			: null;
		if (!session) return refuse(401, "unauthenticated", "Sign in first");
		const id = NoteId.safeParse(request.params.id);
		if (!id.success || !livePage(id.data))
			return refuse(
				404,
				"not-found",
				"No such page",
				id.success ? id.data : undefined,
				session.ownerId,
			);
		if ((docs.get(id.data)?.conns.size ?? 0) >= limits.maxClientsPerNote)
			return refuse(
				429,
				"too-many",
				"Too many devices have this page open",
				id.data,
				session.ownerId,
			);
	};

	app.get<{ Params: { id: string } }>(
		"/ws/notes/:id",
		{ websocket: true, onRequest: gate },
		(socket, request) => serve(socket, request),
	);

	const live: NotesLive = {
		edit(id, author, change, restore, options) {
			if (!deps.enabled || !livePage(id))
				throw new NeoError("NOT_FOUND", "No such page");
			const open = openDoc(id);
			const quiet = options?.quiet === true;
			try {
				// Far below the limit: the caller bounds what it adds, this only stops a page that is already close to it.
				// A restore brings back what the page had, and neod's references are a few bytes: they only have to fit (below).
				if (
					open.failed ||
					(!restore && !quiet && open.docBytes > limits.maxDocBytes / 2)
				)
					throw new NeoError("INVALID", "That page is too big to change here");
				// The result is judged too: the change runs once, on a copy, and what it adds must fit under the limit before it
				// is applied to the page. Like the socket, fold first when only the not yet folded updates make it too big.
				const { update: made, client } = updateOfChange(open, change);
				const added = made?.byteLength ?? 0;
				if (
					open.docBytes + added > limits.maxDocBytes &&
					open.updatesSinceSnapshot > 0
				)
					compact(open);
				if (open.docBytes + added > limits.maxDocBytes)
					throw new NeoError("INVALID", "That page is too big to change here");
				if (author && open.conns.size > 0) {
					open.awareness.setLocalState({ data: author });
					clearTimeout(presence.get(id));
					const timer = setTimeout(() => {
						presence.delete(id);
						if (docs.get(id) === open) open.awareness.setLocalState(null);
					}, AUTHOR_PRESENCE_MS);
					timer.unref();
					presence.set(id, timer);
				}
				const content = open.doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
				// Throws when the safety copy cannot be saved: then nothing is changed.
				restore?.before(
					content,
					open.kept?.last() ?? {
						at: store.get(id)?.updatedAt ?? 0,
						device: "",
					},
				);
				open.kept?.before(
					quiet
						? { kind: "neod", device: "" }
						: restore
							? { kind: "restore", device: restore.device }
							: { kind: "ai", device: "assistant" },
				);
				if (made) Y.applyUpdate(open.doc, made, LIVE_ORIGIN);
				if (open.failed) {
					// Not saved: the memory differs from the store, as in `onSync`. Everybody reconnects and syncs from the store.
					dropAll(open, 1011, "could not save");
					release(open, false);
					throw new Error("the page could not be saved");
				}
				writers.set(id, {
					client,
					clock: Y.getState(open.doc.store, client),
				});
				// The text for the search goes with the snapshot taken here.
				compact(open);
			} finally {
				if (docs.get(id) === open && open.conns.size === 0) release(open, true);
			}
		},
	};
	return live;

	function serve(socket: WebSocket, request: FastifyRequest) {
		let closed = false;
		let open: OpenDoc | undefined;
		let alive = true;
		let windowStart = Date.now();
		let windowCount = 0;
		let lastStep1 = Number.NEGATIVE_INFINITY;
		const timers: Array<ReturnType<typeof setInterval>> = [];

		const conn: Conn = {
			socket,
			controlled: new Set(),
			close: (code, reason) => finish(code, reason),
		};

		const leave = () => {
			const doc = open;
			open = undefined;
			if (!doc?.conns.delete(conn)) return;
			if (conn.controlled.size > 0) {
				// Its presence goes with it; the others are told.
				awarenessProtocol.removeAwarenessStates(
					doc.awareness,
					[...conn.controlled],
					null,
				);
			}
			if (doc.conns.size === 0) release(doc, true);
		};

		let unfollow: (() => void) | undefined;
		const finish = (code: number, reason: string) => {
			if (closed) return;
			closed = true;
			unfollow?.();
			for (const timer of timers) clearInterval(timer);
			leave();
			if (socket.readyState === OPEN) socket.close(code, reason);
		};

		socket.on("close", () => {
			closed = true;
			unfollow?.();
			for (const timer of timers) clearInterval(timer);
			leave();
		});
		socket.on("error", () => socket.terminate());
		socket.on("pong", () => {
			alive = true;
		});

		// Fail closed: the checks of the gate again, on the socket that actually opened.
		const cookie = request.headers.cookie;
		const session =
			deps.enabled && cookie
				? auth.validate(cookie, deps.networkOf(request.raw))
				: null;
		const id = NoteId.safeParse((request.params as { id?: string }).id);
		if (!session) return finish(NOTES_CLOSE.UNAUTHENTICATED, "sign in first");
		if (!id.success || !livePage(id.data))
			return finish(NOTES_CLOSE.GONE, "no such page");
		try {
			open = openDoc(id.data);
		} catch (error) {
			logError(error, "notes document could not be loaded");
			return finish(1011, "could not load the page");
		}
		const doc = open;
		if (doc.conns.size >= limits.maxClientsPerNote) {
			open = undefined;
			// Not a single socket on it (a limit of 0): do not keep an empty document in memory.
			if (doc.conns.size === 0) release(doc, false);
			return finish(1013, "too many devices");
		}
		doc.conns.add(conn);
		// Reading goes by the level of the upgrade (view); what may be edited is asked per message below.
		unfollow = deps.follow?.(request.raw, (refusal) =>
			finish(
				refusal.code === "UNAUTHENTICATED"
					? NOTES_CLOSE.UNAUTHENTICATED
					: NOTES_CLOSE.FORBIDDEN,
				"no access",
			),
		);

		const stillValid = () => {
			// Not `validate`: the periodic check of an open socket must not count as activity, or an open socket would keep a session
			// that is idle for its network's limit alive. The tab's own heartbeat does.
			if (!auth.isActive(session.id))
				return finish(NOTES_CLOSE.UNAUTHENTICATED, "signed out");
			if (!livePage(doc.id)) return finish(NOTES_CLOSE.GONE, "gone");
		};
		timers.push(
			setInterval(stillValid, deps.revalidateMs ?? REVALIDATE_MS),
			setInterval(() => {
				if (!alive) return socket.terminate();
				alive = false;
				if (socket.readyState === OPEN) socket.ping();
			}, deps.pingMs ?? PING_MS),
		);
		for (const timer of timers) timer.unref();

		// First the server's state vector (the client answers with what the server lacks), then who is here.
		send(
			conn,
			syncMessage((encoder) => syncProtocol.writeSyncStep1(encoder, doc.doc)),
		);
		const present = [...doc.awareness.getStates().keys()];
		if (present.length > 0)
			send(conn, awarenessMessage(doc.awareness, present));

		// The policy's answer for this socket, asked again at most once a second (an unlock can end, the policy can change).
		let editAnswer = false;
		let editAskedAt = Number.NEGATIVE_INFINITY;
		const mayEdit = (): boolean => {
			const at = Date.now();
			if (at - editAskedAt < EDIT_CHECK_MS) return editAnswer;
			editAskedAt = at;
			try {
				editAnswer = deps.mayEdit(request, session);
			} catch (error) {
				// Fail closed: a check that cannot be made is a no.
				editAnswer = false;
				logError(error, "notes access check failed");
			}
			return editAnswer;
		};

		/** Whether this client was last told that its changes are dropped. */
		let toldNo = false;
		const tellAccess = (may: boolean) => {
			toldNo = !may;
			const encoder = encoding.createEncoder();
			encoding.writeVarUint(encoder, NOTES_ACCESS_MESSAGE);
			encoding.writeVarUint(encoder, may ? 1 : 0);
			send(conn, encoding.toUint8Array(encoder));
		};

		const onSync = (decoder: decoding.Decoder) => {
			const type = decoding.readVarUint(decoder);
			if (type === syncProtocol.messageYjsSyncStep1) {
				const stateVector = decoding.readVarUint8Array(decoder);
				// Each one costs a full encode of the page: a repeat within a second is ignored.
				const at = Date.now();
				if (at - lastStep1 < STEP1_MIN_GAP_MS) return;
				lastStep1 = at;
				send(
					conn,
					syncMessage((encoder) => {
						encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
						encoding.writeVarUint8Array(
							encoder,
							Y.encodeStateAsUpdate(doc.doc, stateVector),
						);
					}),
				);
				// A question is also how a client learns that its changes are taken again.
				const may = mayEdit();
				if (!may || toldNo) tellAccess(may);
				return;
			}
			if (
				type !== syncProtocol.messageYjsSyncStep2 &&
				type !== syncProtocol.messageYjsUpdate
			) {
				throw new Error("unknown sync message");
			}
			const update = decoding.readVarUint8Array(decoder);
			// From here on the message changes the page: the network's policy decides (spec 4). Refused: dropped, the socket stays.
			if (!mayEdit()) {
				try {
					deps.audit(
						"access",
						deps.policy.clientIp(request, peerOf(request.raw)),
						doc.id,
						session.ownerId,
					);
				} catch (error) {
					logError(error, "notes audit failed");
				}
				// Said, so that the page does not go on looking as if the text had arrived.
				tellAccess(false);
				return;
			}
			// The size counts the snapshot plus the updates since, which overstates a page that has been edited a lot (deleted text
			// still costs bytes until it is folded in). Fold first, then judge: a page at its limit can still lose text.
			if (
				doc.docBytes + update.byteLength > limits.maxDocBytes &&
				doc.updatesSinceSnapshot > 0
			)
				compact(doc);
			if (doc.docBytes + update.byteLength > limits.maxDocBytes) {
				finish(NOTES_CLOSE.TOO_BIG, "page too big");
				return;
			}
			let pending = false;
			try {
				doc.kept?.before({
					kind: "device",
					device: session.deviceId,
					update,
					first: type === syncProtocol.messageYjsSyncStep2,
				});
				Y.applyUpdate(doc.doc, update, conn);
			} finally {
				// Also when the apply throws (a delete section that does not decode comes after the structs were integrated and the
				// rest set aside as pending): what could not be applied never stays in memory.
				if (hasPending(doc.doc)) {
					clearPending(doc.doc);
					pending = true;
				}
				if (doc.failed) {
					// Saving failed (also for the integrated part of a mixed update): the memory differs from the store. Everybody
					// reconnects and syncs from the store.
					const failedDoc = doc;
					dropAll(failedDoc, 1011, "could not save");
					release(failedDoc, false);
				}
			}
			if (pending) {
				// The update refers to data the server does not have. Yjs keeps it as pending structs, which fire no update event, are
				// not saved and not counted against the page limit, and would be written into the next snapshot. Only integrated data was
				// saved, so the document in memory still equals the store once the pending part is dropped: the other devices stay
				// connected, and this socket ends with a code the client retries on (its sync step 2 brings what is missing).
				finish(NOTES_CLOSE.BAD_FRAME, "update refers to unknown data");
			}
		};

		socket.on("message", (data: RawData, isBinary: boolean) => {
			if (closed) return;
			try {
				const now = Date.now();
				if (now - windowStart >= 1000) {
					windowStart = now;
					windowCount = 0;
				}
				if (++windowCount > limits.maxMessagesPerSecond)
					return finish(1008, "too many messages");
				if (!isBinary) return finish(1003, "binary frames only");
				if (sizeOf(data) > limits.maxUpdateBytes)
					return finish(NOTES_CLOSE.TOO_BIG, "message too big");
				const decoder = decoding.createDecoder(rawToBytes(data));
				switch (decoding.readVarUint(decoder)) {
					case MESSAGE_SYNC:
						return onSync(decoder);
					case MESSAGE_AWARENESS: {
						const update = decoding.readVarUint8Array(decoder);
						if (update.byteLength > limits.maxAwarenessBytes)
							return finish(NOTES_CLOSE.TOO_BIG, "awareness too big");
						const allowed = ownAwarenessUpdate(update, conn, doc.conns);
						if (allowed !== null)
							awarenessProtocol.applyAwarenessUpdate(
								doc.awareness,
								allowed,
								conn,
							);
						return;
					}
					case MESSAGE_QUERY_AWARENESS: {
						const everyone = [...doc.awareness.getStates().keys()];
						if (everyone.length > 0)
							send(conn, awarenessMessage(doc.awareness, everyone));
						return;
					}
					default:
						return finish(NOTES_CLOSE.BAD_FRAME, "unknown message");
				}
			} catch {
				// Bytes that do not decode: that socket ends, nothing else is touched.
				finish(NOTES_CLOSE.BAD_FRAME, "bad frame");
			}
		});
	}
}
