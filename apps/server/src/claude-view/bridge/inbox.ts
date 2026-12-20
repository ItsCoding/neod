import {
	classifyAck,
	type HeldReason,
	type ModState,
	newMessageId,
	type OutgoingMessage,
	type PollRequest,
	type RefusedReason,
	type ReportedCommand,
} from "./protocol.js";

// The per-Claude-session inbox of the mod sender: a pure state machine (a clock is injected, nothing else). One message at a
// time per session, in order, a Stop first. A message the mod was handed and has not answered is never handed over again: the
// mod forgets what it saw when it reloads, so a second offer could type the prompt twice. It ends `unconfirmed` and the owner
// decides whether to send it again ("not confirmed never triggers an automatic second send").

export interface InboxKey {
	target: string;
	claudeSession: string;
}
export interface InboxLimits {
	maxWaiting: number;
	kept: number;
	offeredTimeoutMs: number;
	heldTtlMs: number;
	/** A Stop that nobody took within this is of no use any more: the turn it was meant for is over. */
	stopTtlMs: number;
	presenceMs: number;
	clientIdMs: number;
}
export const INBOX_LIMITS: InboxLimits = {
	maxWaiting: 10,
	kept: 20,
	offeredTimeoutMs: 180_000,
	heldTtlMs: 30 * 60_000,
	stopTtlMs: 30_000,
	presenceMs: 10_000,
	clientIdMs: 10 * 60_000,
};
/** A box with nothing open that was not polled for this long is dropped by `sweep`. */
const BOX_IDLE_MS = 60 * 60_000;
export const PREVIEW_CHARS = 2_000;

export type SendState =
	| "queued"
	| "offered"
	| "held"
	| "submitted"
	| "ran"
	| "stopped"
	| "refused"
	| "unconfirmed"
	| "expired"
	| "cancelled"
	| "superseded"
	| "error";

const FINAL_STATES: readonly SendState[] = [
	"submitted",
	"ran",
	"stopped",
	"refused",
	"unconfirmed",
	"expired",
	"cancelled",
	"superseded",
	"error",
];

/** Which route a message was accepted on; it keeps it (a tmux message is never offered to a mod that starts polling later). */
export type SendSource = "mod" | "tmux";

export interface SendView {
	id: string;
	kind: "prompt" | "command" | "stop";
	source: SendSource;
	/** The tmux route pasted the text before it stopped: it may sit in the terminal prompt, unsent. */
	pasted?: true;
	state: SendState;
	/** The owner's own words, for the strip only: a prompt's first 2,000 characters, or "/name args". Never audited. */
	preview: string;
	/** The preview is not the whole text (a long prompt): sending it again from the preview would send less than the owner wrote. */
	cut?: true;
	command?: string;
	heldFor?: HeldReason;
	refusedFor?: RefusedReason;
	/** A command's output text (at most 8,000 characters), only for `ran`. */
	output?: string;
	queuedAt: number;
	settledAt?: number;
}
export interface NewMessage {
	/** Default `mod`. */
	source?: SendSource;
	kind: "prompt" | "command" | "stop";
	text?: string;
	command?: string;
	args?: string;
	clientId: string;
	/** The panel login session id that sent it. */
	owner: string;
	/** Opaque, handed back in `onSettled`. */
	audit: Record<string, unknown>;
}
export interface Presence {
	lastPollAt: number;
	state: ModState;
	waitingFor?: string;
	paused: boolean;
	turn: boolean;
	modVersion?: string;
	commands?: ReportedCommand[];
}
export type InboxRefusal = "queue-full" | "clear-pending";
export class InboxRefused extends Error {
	constructor(readonly reason: InboxRefusal) {
		super(reason);
		this.name = "InboxRefused";
	}
}

/** What the tmux worker is handed: the whole message, not the cut preview. */
export interface TmuxWork {
	view: SendView;
	message: OutgoingMessage;
}

interface Entry {
	view: SendView;
	owner: string;
	audit: Record<string, unknown>;
	/** What the mod is handed; dropped once the message is final. */
	payload?: OutgoingMessage;
	/** Handed to the mod and not answered yet (the view says `held` while a held message is handed over again). */
	offeredAt?: number;
	clientKey: string;
	/**
	 * The owner took it back (or the session ended, or its time ran out) while the mod had it in hand: it is not offered again and
	 * ends by the mod's next answer: `held` ends as this, a final answer ends as what really happened.
	 */
	pending?: "cancelled" | "superseded" | "expired";
}
interface Box {
	key: InboxKey;
	entries: Entry[];
	presence?: Presence;
	lastTouch: number;
}

const isFinal = (view: SendView) => FINAL_STATES.includes(view.state);

export class BridgeInbox {
	private readonly now: () => number;
	private readonly limits: InboxLimits;
	private readonly onSettled?: (
		key: InboxKey,
		view: SendView,
		audit: Record<string, unknown>,
	) => void;
	private readonly boxes = new Map<string, Box>();
	private readonly clientIds = new Map<string, { id: string; at: number }>();
	private readonly listeners = new Set<(key: InboxKey) => void>();

	constructor(options: {
		now: () => number;
		limits?: Partial<InboxLimits>;
		onSettled?: (
			key: InboxKey,
			view: SendView,
			audit: Record<string, unknown>,
		) => void;
	}) {
		this.now = options.now;
		this.limits = { ...INBOX_LIMITS, ...options.limits };
		this.onSettled = options.onSettled;
	}

	private box(key: InboxKey, create: true): Box;
	private box(key: InboxKey, create: false): Box | undefined;
	private box(key: InboxKey, create: boolean): Box | undefined {
		const id = `${key.target}\n${key.claudeSession}`;
		let box = this.boxes.get(id);
		if (!box && create) {
			box = {
				key: { target: key.target, claudeSession: key.claudeSession },
				entries: [],
				lastTouch: this.now(),
			};
			this.boxes.set(id, box);
		}
		return box;
	}

	private emit(key: InboxKey): void {
		for (const listener of this.listeners) {
			try {
				listener(key);
			} catch {
				// a listener must never break the inbox
			}
		}
	}

	onChange(callback: (key: InboxKey) => void): () => void {
		this.listeners.add(callback);
		return () => {
			this.listeners.delete(callback);
		};
	}

	/** The message this (owner, clientId) queued within `clientIdMs`, if it is still kept (under any session of the machine): a retry of the same press. */
	existing(
		key: InboxKey,
		owner: string,
		clientId: string,
	): SendView | undefined {
		const known = this.clientIds.get(`${owner}\n${clientId}`);
		if (!known || this.now() - known.at >= this.limits.clientIdMs)
			return undefined;
		for (const box of this.boxes.values()) {
			if (box.key.target !== key.target) continue;
			const entry = box.entries.find((e) => e.view.id === known.id);
			if (entry) return { ...entry.view };
		}
		return undefined;
	}

	/** Same (owner, clientId) within `clientIdMs` returns the existing view and queues nothing. */
	enqueue(key: InboxKey, message: NewMessage): SendView {
		const now = this.now();
		const known = this.existing(key, message.owner, message.clientId);
		if (known) return known;
		const box = this.box(key, true);
		const clientKey = `${message.owner}\n${message.clientId}`;
		if (message.kind === "stop") {
			// one open Stop per session: another press is the same wish
			const open = box.entries.find(
				(e) => e.view.kind === "stop" && !isFinal(e.view),
			);
			if (open) return { ...open.view };
		} else {
			const open = box.entries.filter((e) => !isFinal(e.view));
			if (open.some((e) => e.view.command === "clear"))
				throw new InboxRefused("clear-pending");
			if (open.length >= this.limits.maxWaiting)
				throw new InboxRefused("queue-full");
		}
		const id = newMessageId();
		const text = message.text ?? "";
		const args = message.args ?? "";
		const full =
			message.kind === "stop"
				? "Stop"
				: message.kind === "command"
					? `/${message.command ?? ""}${args ? ` ${args}` : ""}`
					: text;
		const view: SendView = {
			id,
			kind: message.kind,
			source: message.source ?? "mod",
			state: "queued",
			preview: full.slice(0, PREVIEW_CHARS),
			queuedAt: now,
		};
		if (full.length > PREVIEW_CHARS) view.cut = true;
		if (message.kind === "command") view.command = message.command;
		const payload: OutgoingMessage =
			message.kind === "stop"
				? { id, kind: "stop" }
				: message.kind === "command"
					? { id, kind: "command", command: message.command ?? "", args }
					: { id, kind: "prompt", text };
		box.entries.push({
			view,
			owner: message.owner,
			audit: message.audit,
			payload,
			clientKey,
		});
		this.clientIds.set(clientKey, { id, at: now });
		box.lastTouch = now;
		this.trim(box);
		this.emit(box.key);
		return { ...view };
	}

	/** Applies the acknowledgements, records presence, then hands the mod its next message (at most one). */
	poll(target: string, request: PollRequest): OutgoingMessage[] {
		const now = this.now();
		const key: InboxKey = { target, claudeSession: request.session };
		const box = this.box(key, true);
		const wasLoaded = this.loaded(key);
		const before = box.presence;
		const commands = request.commands ?? before?.commands;
		box.presence = {
			lastPollAt: now,
			state: request.state,
			waitingFor: request.waitingFor,
			paused: request.paused,
			turn: request.turn === true,
			modVersion: request.mod,
			commands,
		};
		box.lastTouch = now;
		let changed =
			!wasLoaded ||
			before?.paused !== request.paused ||
			before?.modVersion !== request.mod;
		for (const ack of request.acks) {
			if (box.entries.some((e) => e.view.id === ack.id)) {
				changed = this.applyAck(box, ack) || changed;
				continue;
			}
			// A message of a session that has since ended (a /clear runs and the next poll is the new session's): its ack comes
			// under the new session id. The id is neo's own random one, so it finds its message in whichever box of the machine.
			for (const other of this.boxes.values()) {
				if (other === box || other.key.target !== target) continue;
				if (!other.entries.some((e) => e.view.id === ack.id)) continue;
				if (this.applyAck(other, ack)) this.emit(other.key);
				break;
			}
		}

		const out: OutgoingMessage[] = [];
		// a tmux message is the worker's, never the mod's
		const open = box.entries.filter(
			(e) => !isFinal(e.view) && e.view.source === "mod",
		);
		if (!open.some((e) => e.offeredAt !== undefined)) {
			const next = open.find((e) => e.view.kind === "stop") ?? open[0];
			if (next?.payload) {
				next.offeredAt = now;
				if (next.view.state === "queued") next.view.state = "offered";
				out.push(next.payload);
				changed = true;
			}
		}
		if (changed) this.emit(key);
		return out;
	}

	/**
	 * The next message of the tmux route for the worker of this session: the same offer rule as `poll` (a stop first, else the oldest
	 * that is not final), and only while no tmux message is out. It is marked offered; the worker answers with `mark`.
	 */
	next(key: InboxKey, source: "tmux"): TmuxWork | undefined {
		const box = this.box(key, false);
		if (!box) return undefined;
		const open = box.entries.filter(
			(e) => !isFinal(e.view) && e.view.source === source,
		);
		const out = open.filter((e) => e.offeredAt !== undefined);
		let next: (typeof open)[number] | undefined;
		if (out.length > 0) {
			// a sent message that waits for its confirmation does not hold a Stop back: Stop is for the turn it just started
			// (the mod's route keeps its one-at-a-time rule: the mod acknowledges each message before the next)
			if (source !== "tmux" || out.some((e) => e.view.kind === "stop"))
				return undefined;
			next = open.find(
				(e) => e.view.kind === "stop" && e.offeredAt === undefined,
			);
		} else next = open.find((e) => e.view.kind === "stop") ?? open[0];
		// a message the owner took back while it waited is gone already (`takeBack` settled it)
		if (!next?.payload || next.pending) return undefined;
		next.offeredAt = this.now();
		if (next.view.state === "queued") next.view.state = "offered";
		box.lastTouch = this.now();
		this.emit(key);
		return { view: { ...next.view }, message: next.payload };
	}

	/** The worker's answer for a message it was handed: an ack-shaped outcome (`submitted`, `held:draft`, `refused:dialog-opened`, ...). */
	mark(
		key: InboxKey,
		sendId: string,
		outcome: string,
		extra: { pasted?: true } = {},
	): void {
		const box = this.box(key, false);
		const entry = box?.entries.find((e) => e.view.id === sendId);
		if (!box || !entry || isFinal(entry.view)) return;
		if (entry.view.source !== "tmux") return;
		if (extra.pasted) entry.view.pasted = true;
		this.applyAck(box, { id: sendId, outcome });
		this.emit(key);
	}

	/** Keys with a tmux message that is held: the worker tries them again when the pane's state changes. */
	heldTmux(): InboxKey[] {
		const keys: InboxKey[] = [];
		for (const box of this.boxes.values())
			if (
				box.entries.some(
					(e) =>
						e.view.source === "tmux" &&
						e.view.state === "held" &&
						e.offeredAt === undefined,
				)
			)
				keys.push({ ...box.key });
		return keys;
	}

	/** The keys with a tmux message that is not final: the worker's whole list. */
	openTmux(): InboxKey[] {
		const keys: InboxKey[] = [];
		for (const box of this.boxes.values())
			if (box.entries.some((e) => e.view.source === "tmux" && !isFinal(e.view)))
				keys.push({ ...box.key });
		return keys;
	}

	private applyAck(
		box: Box,
		ack: { id: string; outcome: string; text?: string },
	): boolean {
		const entry = box.entries.find((e) => e.view.id === ack.id);
		if (!entry || isFinal(entry.view)) return false;
		const verdict = classifyAck(ack.outcome);
		if (verdict === "duplicate") return false;
		entry.offeredAt = undefined;
		if (!verdict.final && entry.pending) {
			// the mod still had it, and the owner wanted it gone: it did not go in, so it ends as they asked
			this.settle(box, entry, entry.pending);
			return true;
		}
		if (!verdict.final) {
			entry.view.state = "held";
			entry.view.heldFor = verdict.held;
			return true;
		}
		entry.view.refusedFor = verdict.refusedFor;
		if (verdict.state === "ran" && typeof ack.text === "string")
			entry.view.output = ack.text.slice(0, 8_000);
		this.settle(box, entry, verdict.state);
		if (verdict.state === "submitted" && entry.view.kind === "prompt")
			this.dropStaleStops(box);
		return true;
	}

	/** A Stop that was queued before a message went in would abort that message's turn, not the one the owner saw. */
	private dropStaleStops(box: Box): void {
		for (const other of box.entries) {
			if (
				other.view.kind !== "stop" ||
				isFinal(other.view) ||
				other.offeredAt !== undefined
			)
				continue;
			this.settle(box, other, "expired");
		}
	}

	/** The mod has this one and has not answered (a held message is handed over again at once, so it almost always has). */
	private inHand(entry: Entry): boolean {
		return entry.offeredAt !== undefined;
	}

	/** Takes a message back for `state`: at once when the mod does not have it, else at the mod's next answer. */
	private takeBack(
		box: Box,
		entry: Entry,
		state: "cancelled" | "superseded" | "expired",
	): void {
		if (!this.inHand(entry)) {
			this.settle(box, entry, state);
			return;
		}
		entry.pending ??= state;
		entry.payload = undefined;
	}

	private settle(box: Box, entry: Entry, state: SendState): void {
		entry.view.state = state;
		entry.view.settledAt = this.now();
		if (state !== "refused") entry.view.refusedFor = undefined;
		if (state !== "held") entry.view.heldFor = undefined;
		entry.payload = undefined;
		entry.offeredAt = undefined;
		this.trim(box);
		try {
			this.onSettled?.(box.key, { ...entry.view }, entry.audit);
		} catch {
			// the audit must never break the inbox
		}
	}

	/** The oldest final messages beyond `kept` are dropped. */
	private trim(box: Box): void {
		while (box.entries.length > this.limits.kept) {
			const index = box.entries.findIndex((e) => isFinal(e.view));
			if (index < 0) break;
			box.entries.splice(index, 1);
		}
	}

	/**
	 * Queued or held only; the owner changed their mind. A message the mod holds right now (state `offered`) cannot be taken back. One
	 * the mod holds again (held and handed over once more) is marked: it is not offered again and ends by the mod's answer, so a prompt
	 * that went in is never reported as cancelled. `owner`, when given, must be the one that sent it.
	 */
	cancel(key: InboxKey, sendId: string, owner?: string): SendView | undefined {
		const box = this.box(key, false);
		const entry = box?.entries.find((e) => e.view.id === sendId);
		if (!box || !entry) return undefined;
		if (owner !== undefined && entry.owner !== owner) return undefined;
		if (entry.view.state !== "queued" && entry.view.state !== "held")
			return undefined;
		this.takeBack(box, entry, "cancelled");
		this.emit(key);
		return { ...entry.view };
	}

	/** Disarm: queued and held messages of that owner (every owner when none is named), in the same way as `cancel`. */
	cancelWaiting(key: InboxKey, owner?: string): number {
		const box = this.box(key, false);
		if (!box) return 0;
		let count = 0;
		for (const entry of box.entries) {
			if (owner !== undefined && entry.owner !== owner) continue;
			if (entry.view.state !== "queued" && entry.view.state !== "held")
				continue;
			// taken back already, the mod's answer ends it: a second press must not count (or audit) it again
			if (entry.pending) continue;
			this.takeBack(box, entry, "cancelled");
			count += 1;
		}
		if (count > 0) this.emit(key);
		return count;
	}

	/**
	 * The session was cleared or resumed: whatever waited for it can no longer be delivered. A message the mod took and has not answered
	 * yet (state `offered`) is not touched: it ends by its ack, which may come under the new session's id (the `/clear` itself), or by the
	 * timeout as unconfirmed. A held one the mod has in hand ends by its next answer, as `cancel` does.
	 */
	supersede(key: InboxKey): void {
		const box = this.box(key, false);
		if (!box) return;
		let changed = false;
		for (const entry of box.entries) {
			if (isFinal(entry.view) || entry.view.state === "offered") continue;
			this.takeBack(box, entry, "superseded");
			changed = true;
		}
		if (changed) this.emit(key);
	}

	/** Something of this machine is not settled yet: its link has to stay open for it. */
	hasOpen(target: string): boolean {
		for (const box of this.boxes.values())
			if (
				box.key.target === target &&
				box.entries.some((e) => !isFinal(e.view))
			)
				return true;
		return false;
	}

	sweep(): void {
		const now = this.now();
		for (const [id, box] of this.boxes) {
			let changed = false;
			for (const entry of box.entries) {
				if (isFinal(entry.view)) continue;
				const waiting =
					entry.view.state === "queued" || entry.view.state === "held";
				const ttl =
					entry.view.kind === "stop"
						? this.limits.stopTtlMs
						: this.limits.heldTtlMs;
				if (waiting && !entry.pending && now - entry.view.queuedAt > ttl) {
					this.takeBack(box, entry, "expired");
					changed = true;
				} else if (
					entry.offeredAt !== undefined &&
					now - entry.offeredAt >= this.limits.offeredTimeoutMs
				) {
					this.settle(box, entry, "unconfirmed");
					changed = true;
				}
			}
			if (changed) this.emit(box.key);
			if (
				box.entries.every((e) => isFinal(e.view)) &&
				now - box.lastTouch > BOX_IDLE_MS
			)
				this.boxes.delete(id);
		}
		for (const [clientKey, known] of this.clientIds)
			if (now - known.at >= this.limits.clientIdMs)
				this.clientIds.delete(clientKey);
	}

	/** The kept messages of the session, oldest first. */
	sends(key: InboxKey): SendView[] {
		return (this.box(key, false)?.entries ?? []).map((e) => ({ ...e.view }));
	}

	presence(key: InboxKey): Presence | undefined {
		const presence = this.box(key, false)?.presence;
		return presence ? { ...presence } : undefined;
	}

	/** The mod polled within `presenceMs`, or it holds a message right now (it is busy handling it). */
	loaded(key: InboxKey): boolean {
		const box = this.box(key, false);
		if (!box?.presence) return false;
		if (this.now() - box.presence.lastPollAt <= this.limits.presenceMs)
			return true;
		return box.entries.some(
			(e) =>
				e.view.source === "mod" &&
				e.offeredAt !== undefined &&
				!isFinal(e.view),
		);
	}
}
