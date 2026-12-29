// Direct mode for the owner: a file goes from one browser to another over a WebRTC data channel, without the host. The same
// protocol is in the guest page's script (apps/server/src/drop/public/assets-direct.ts); change both together.
//
// Signalling (JSON in the `data` of a room signal, at most 16 KiB, relayed by neo only to the named member):
//   offer   {t:"offer", id, name, size, sdp}   the sender asks; the receiver must accept
//   answer  {t:"answer", id, sdp}              the receiver accepted
//   ice     {t:"ice", id, c}                   a candidate, either way
//   decline {t:"decline", id}                  no thanks, or the sender gave up
// Data channel "file": the sender sends binary chunks of 64 KiB, then the text "done"; the receiver answers "ok" when it holds
// every byte. The sender then tells the room (a name and a size, never bytes) so the feed has a "sent directly" line.

import { shownName } from "@neo/shared";

export const ICE_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];
export const CHUNK_BYTES = 64 * 1024;
/** Sending pauses above this much unsent data in the channel and goes on below `LOW_WATER`. */
export const HIGH_WATER = 1024 * 1024;
export const LOW_WATER = 256 * 1024;
/** From the answer to an open channel; after it the user is asked whether to send through the host instead. */
export const CONNECT_MS = 15_000;
/** How long an offer waits for its answer (the other person has to accept). */
export const ANSWER_MS = 120_000;
/** The receiver holds the file in memory, so a direct transfer is capped. */
export const MAX_DIRECT_BYTES = 1024 * 1024 * 1024;
export const MAX_PENDING_OFFERS = 5;
const SIGNAL_MAX_BYTES = 16_384;

export const FALLBACK_TEXT =
	"Direct connection not possible. Send through the host instead?";

type Wire =
	| { t: "offer"; id: string; name: string; size: number; sdp: string }
	| { t: "answer"; id: string; sdp: string }
	| { t: "ice"; id: string; c: unknown }
	| { t: "decline"; id: string };

export type DirectState =
	| "offered" // receiver: an offer waits for the user
	| "waiting" // sender: the offer is out
	| "connecting"
	| "transferring"
	| "done"
	| "failed"
	| "declined"
	| "fallback"; // sender: no direct connection; the user is asked

export interface DirectEntry {
	id: string;
	role: "send" | "receive";
	peer: string;
	peerLabel: string;
	name: string;
	size: number;
	state: DirectState;
	/** Bytes sent or received so far. */
	bytes: number;
	error?: string;
	/** The received file, as an object URL, once it is whole. */
	url?: string;
	/** The owner took the received file (the Save link). */
	saved?: boolean;
}

export interface DirectDeps {
	/** Sends one signalling message to a member (never throws; a failure shows up as a connection that does not open). */
	signal(to: string, data: string): void;
	/** Tells the room a file went straight to a member. */
	announce(to: string, name: string, size: number): void;
	labelOf(id: string): string;
	/** "Send through the host": the file goes up the normal way. */
	upload(file: File): void;
	createPeer?: () => RTCPeerConnection;
	createUrl?: (blob: Blob) => string;
	revokeUrl?: (url: string) => void;
}

interface Live {
	entry: DirectEntry;
	pc?: RTCPeerConnection;
	dc?: RTCDataChannel;
	file?: File;
	chunks: ArrayBuffer[];
	pending: RTCIceCandidateInit[];
	remoteSet: boolean;
	timer?: ReturnType<typeof setTimeout>;
	offerSdp?: string;
	dead: boolean;
}

/** The name as it may be a file name here: no path, no control characters. */
export function safeName(name: string): string {
	let out = "";
	for (const ch of name) {
		const code = ch.codePointAt(0) ?? 0;
		out += code < 32 || ch === "/" || ch === "\\" ? "_" : ch;
	}
	return shownName(out.slice(0, 200)) || "file";
}

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

function newId(): string {
	const bytes = new Uint8Array(8);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function parse(data: string): Wire | null {
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const w = value as Record<string, unknown>;
	if (typeof w.id !== "string" || w.id.length > 64) return null;
	switch (w.t) {
		case "offer":
			return typeof w.name === "string" &&
				typeof w.sdp === "string" &&
				typeof w.size === "number" &&
				Number.isInteger(w.size) &&
				w.size >= 0
				? (w as unknown as Wire)
				: null;
		case "answer":
			return typeof w.sdp === "string" ? (w as unknown as Wire) : null;
		case "ice":
			return "c" in w ? (w as unknown as Wire) : null;
		case "decline":
			return w as unknown as Wire;
		default:
			return null;
	}
}

export class DirectEngine {
	private live = new Map<string, Live>();
	private listeners = new Set<() => void>();
	private view: DirectEntry[] = [];

	constructor(private deps: DirectDeps) {}

	subscribe = (fn: () => void) => {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	};
	getSnapshot = () => this.view;

	private changed() {
		this.view = [...this.live.values()].map((l) => ({ ...l.entry }));
		for (const fn of this.listeners) fn();
	}

	private make(entry: Omit<DirectEntry, "bytes">): Live {
		const l: Live = {
			entry: { ...entry, bytes: 0 },
			chunks: [],
			pending: [],
			remoteSet: false,
			dead: false,
		};
		this.live.set(entry.id, l);
		return l;
	}

	private signal(l: Live, wire: Wire) {
		const data = JSON.stringify(wire);
		if (bytesOf(data) > SIGNAL_MAX_BYTES) {
			this.fail(l, "The connection details are too large to send.");
			return;
		}
		this.deps.signal(l.entry.peer, data);
	}

	private peer(l: Live): RTCPeerConnection {
		const pc = this.deps.createPeer
			? this.deps.createPeer()
			: new RTCPeerConnection({ iceServers: ICE_SERVERS });
		l.pc = pc;
		pc.onicecandidate = (event) => {
			if (event.candidate && !l.dead) {
				this.signal(l, {
					t: "ice",
					id: l.entry.id,
					c: event.candidate.toJSON
						? event.candidate.toJSON()
						: event.candidate,
				});
			}
		};
		pc.oniceconnectionstatechange = () => {
			if (pc.iceConnectionState === "failed") this.fail(l, FALLBACK_TEXT);
		};
		return pc;
	}

	private stop(l: Live) {
		l.dead = true;
		if (l.timer) clearTimeout(l.timer);
		l.timer = undefined;
		try {
			l.dc?.close();
			l.pc?.close();
		} catch {
			// already closed
		}
		l.chunks = [];
	}

	/** A connection that did not come or broke: the sender is asked about the host, the receiver is told. */
	private fail(l: Live, reason: string) {
		if (l.dead) return;
		this.stop(l);
		if (l.entry.role === "send") {
			l.entry.state = "fallback";
			l.entry.error = reason;
			this.signal2(l, { t: "decline", id: l.entry.id });
		} else {
			l.entry.state = "failed";
			l.entry.error = reason;
		}
		this.changed();
	}

	/** A signal that may go after the connection is stopped (the peer is told we are gone). */
	private signal2(l: Live, wire: Wire) {
		this.deps.signal(l.entry.peer, JSON.stringify(wire));
	}

	/** Offers a file to a member. */
	send(to: string, file: File): string | undefined {
		if (file.size > MAX_DIRECT_BYTES)
			return "That file is too large to send directly (1 GB at most).";
		const id = newId();
		const l = this.make({
			id,
			role: "send",
			peer: to,
			peerLabel: this.deps.labelOf(to),
			name: file.name,
			size: file.size,
			state: "waiting",
		});
		l.file = file;
		const pc = this.peer(l);
		const dc = pc.createDataChannel("file");
		l.dc = dc;
		dc.binaryType = "arraybuffer";
		dc.bufferedAmountLowThreshold = LOW_WATER;
		dc.onopen = () => {
			if (l.timer) clearTimeout(l.timer);
			l.entry.state = "transferring";
			this.changed();
			this.pump(l, dc);
		};
		dc.onmessage = (event) => {
			if (event.data === "ok" && !l.dead) {
				l.entry.state = "done";
				l.entry.bytes = l.entry.size;
				this.stop(l);
				this.deps.announce(to, l.entry.name, l.entry.size);
				this.changed();
			}
		};
		dc.onclose = () => {
			if (!l.dead && l.entry.state === "transferring") {
				this.fail(l, "The other side closed the connection.");
			}
		};
		l.timer = setTimeout(() => this.fail(l, "No answer."), ANSWER_MS);
		void pc
			.createOffer()
			.then(async (offer) => {
				await pc.setLocalDescription(offer);
				if (l.dead) return;
				this.signal(l, {
					t: "offer",
					id,
					name: file.name.slice(0, 200),
					size: file.size,
					sdp: pc.localDescription?.sdp ?? offer.sdp ?? "",
				});
			})
			.catch(() => this.fail(l, FALLBACK_TEXT));
		this.changed();
		return undefined;
	}

	/** Sends the file in chunks, pausing while the channel has too much unsent. */
	private pump(l: Live, dc: RTCDataChannel) {
		const file = l.file as File;
		let offset = 0;
		const next = (): void => {
			if (l.dead) return;
			if (offset >= file.size) {
				dc.send("done");
				return;
			}
			if (dc.bufferedAmount > HIGH_WATER) {
				dc.onbufferedamountlow = () => {
					dc.onbufferedamountlow = null;
					next();
				};
				return;
			}
			const end = Math.min(offset + CHUNK_BYTES, file.size);
			void file
				.slice(offset, end)
				.arrayBuffer()
				.then((buffer) => {
					if (l.dead) return;
					dc.send(buffer);
					offset = end;
					l.entry.bytes = end;
					this.changed();
					next();
				})
				.catch(() => this.fail(l, "The file could not be read."));
		};
		next();
	}

	/** One signalling message from a member (its sender is the one neo says it is). */
	handleSignal(from: string, data: string) {
		const wire = parse(data);
		if (!wire) return;
		if (wire.t === "offer") {
			this.onOffer(from, wire);
			return;
		}
		const l = this.live.get(wire.id);
		// A message for a session of someone else is ignored: only the peer of a session may speak in it.
		if (!l || l.dead || l.entry.peer !== from) return;
		if (wire.t === "decline") {
			this.stop(l);
			l.entry.state = l.entry.role === "send" ? "declined" : "failed";
			if (l.entry.role === "receive") l.entry.error = "The sender stopped it.";
			this.changed();
		} else if (wire.t === "answer" && l.entry.role === "send" && l.pc) {
			if (l.entry.state !== "waiting") return;
			if (l.timer) clearTimeout(l.timer);
			l.timer = setTimeout(() => this.fail(l, FALLBACK_TEXT), CONNECT_MS);
			l.entry.state = "connecting";
			const pc = l.pc;
			void pc
				.setRemoteDescription({ type: "answer", sdp: wire.sdp })
				.then(() => this.flush(l))
				.catch(() => this.fail(l, FALLBACK_TEXT));
			this.changed();
		} else if (wire.t === "ice") {
			const candidate = wire.c as RTCIceCandidateInit;
			if (l.remoteSet && l.pc)
				void l.pc.addIceCandidate(candidate).catch(() => {});
			else l.pending.push(candidate);
		}
	}

	private flush(l: Live) {
		l.remoteSet = true;
		for (const c of l.pending.splice(0))
			void l.pc?.addIceCandidate(c).catch(() => {});
	}

	private onOffer(from: string, wire: Extract<Wire, { t: "offer" }>) {
		if (this.live.has(wire.id)) return;
		const waiting = [...this.live.values()].filter(
			(l) => l.entry.state === "offered",
		).length;
		const decline = () =>
			this.deps.signal(from, JSON.stringify({ t: "decline", id: wire.id }));
		if (wire.size > MAX_DIRECT_BYTES || waiting >= MAX_PENDING_OFFERS) {
			decline();
			return;
		}
		const l = this.make({
			id: wire.id,
			role: "receive",
			peer: from,
			peerLabel: this.deps.labelOf(from),
			name: safeName(wire.name),
			size: wire.size,
			state: "offered",
		});
		l.offerSdp = wire.sdp;
		this.changed();
	}

	accept(id: string) {
		const l = this.live.get(id);
		if (
			!l ||
			l.dead ||
			l.entry.role !== "receive" ||
			l.entry.state !== "offered"
		)
			return;
		const pc = this.peer(l);
		l.entry.state = "connecting";
		l.timer = setTimeout(() => this.fail(l, FALLBACK_TEXT), CONNECT_MS * 2);
		pc.ondatachannel = (event) => {
			const dc = event.channel;
			l.dc = dc;
			dc.binaryType = "arraybuffer";
			dc.onopen = () => {
				if (l.timer) clearTimeout(l.timer);
				l.entry.state = "transferring";
				this.changed();
			};
			dc.onmessage = (message) => this.onChunk(l, dc, message.data);
			dc.onclose = () => {
				if (!l.dead && l.entry.state === "transferring") {
					this.fail(l, "The sender closed the connection.");
				}
			};
		};
		void (async () => {
			try {
				await pc.setRemoteDescription({ type: "offer", sdp: l.offerSdp ?? "" });
				this.flush(l);
				const answer = await pc.createAnswer();
				await pc.setLocalDescription(answer);
				this.signal(l, {
					t: "answer",
					id,
					sdp: pc.localDescription?.sdp ?? answer.sdp ?? "",
				});
			} catch {
				this.fail(l, "The connection could not be made.");
			}
		})();
		this.changed();
	}

	private onChunk(l: Live, dc: RTCDataChannel, data: unknown) {
		if (l.dead) return;
		if (data === "done") {
			if (l.entry.bytes !== l.entry.size) {
				this.fail(l, "The file arrived incomplete.");
				return;
			}
			const blob = new Blob(l.chunks, { type: "application/octet-stream" });
			l.chunks = [];
			l.entry.url = (this.deps.createUrl ?? URL.createObjectURL)(blob);
			l.entry.state = "done";
			dc.send("ok");
			// the sender closes the connection once it hears "ok"
			l.dead = true;
			if (l.timer) clearTimeout(l.timer);
			this.changed();
			return;
		}
		if (!(data instanceof ArrayBuffer)) return;
		l.chunks.push(data);
		l.entry.bytes += data.byteLength;
		if (l.entry.bytes > l.entry.size) {
			this.fail(l, "More arrived than was offered.");
			return;
		}
		this.changed();
	}

	/** The receiver says no, or the sender gives up. */
	decline(id: string) {
		const l = this.live.get(id);
		if (!l) return;
		if (!l.dead) this.signal2(l, { t: "decline", id });
		this.stop(l);
		if (l.entry.state === "done") return;
		this.live.delete(id);
		this.changed();
	}

	/** "Send through the host": the file goes up the normal way. */
	fallback(id: string) {
		const l = this.live.get(id);
		if (l?.entry.state !== "fallback" || !l.file) return;
		this.deps.upload(l.file);
		this.live.delete(id);
		this.changed();
	}

	/** The owner took the received file: nothing of it is lost from here on. */
	saved(id: string) {
		const l = this.live.get(id);
		if (!l) return;
		l.entry.saved = true;
		this.changed();
	}

	dismiss(id: string) {
		const l = this.live.get(id);
		if (!l) return;
		this.stop(l);
		if (l.entry.url) (this.deps.revokeUrl ?? URL.revokeObjectURL)(l.entry.url);
		this.live.delete(id);
		this.changed();
	}

	dispose() {
		for (const l of this.live.values()) {
			if (!l.dead && l.entry.state !== "done")
				this.signal2(l, { t: "decline", id: l.entry.id });
			this.stop(l);
			if (l.entry.url)
				(this.deps.revokeUrl ?? URL.revokeObjectURL)(l.entry.url);
		}
		this.live.clear();
		this.listeners.clear();
	}
}
