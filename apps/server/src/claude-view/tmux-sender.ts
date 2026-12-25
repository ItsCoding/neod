import { randomBytes } from "node:crypto";
import type { TerminalDriver } from "@neo/host";
import { isServerTarget, NeoError } from "@neo/shared";
import { opensPanel } from "./bridge/commands.js";
import type { BridgeInbox, InboxKey, TmuxWork } from "./bridge/inbox.js";
import type { SendTarget, TmuxRoute } from "./bridge/sender.js";
import type { EventHub } from "./events.js";
import { PANEL_WAIT } from "./pane.js";
import type { RunScript } from "./probe.js";
import type { ClaudeViewService, Timers } from "./service.js";
import { CHECKSUM } from "./tmux-scripts.js";
import {
	type CloseResult,
	closeOverlay,
	lookAt,
	type Peek,
	peekPane,
	randomBufferName,
	realSleep,
	sendViaTmux,
	stopViaTmux,
	type TmuxIo,
	type TmuxRefusal,
	type TmuxSession,
	type UnknownHold,
} from "./tmux-send.js";

// The worker of the tmux route: for every pane with an open chat view it takes the pane's messages out of the inbox one at a
// time, types them with `sendViaTmux` and reports what happened back to the inbox as the same outcomes the mod would have sent.
// The policy (what may be queued) is the sender's; the guard (what may be typed right now) is pane.ts's. A message that cannot be
// typed yet stays in neo's inbox as `held` and is tried again when the session's state changes and every three seconds while the
// view is open; the sweep ends it after 30 minutes. A message is never typed twice: whatever happens after the paste is final.

export const TMUX_RETRY_MS = 3_000;
/** After the Enter of a command: how many looks for an opened panel, and the pause before each. */
const PANEL_LOOKS = 3;
const PANEL_LOOK_MS = 400;

export interface TmuxSenderDeps {
	inbox: Pick<BridgeInbox, "next" | "mark" | "heldTmux">;
	service: Pick<
		ClaudeViewService,
		"live" | "pane" | "watchDelivery" | "onActivity"
	>;
	driver: () => Pick<TerminalDriver, "runScript">;
	hub?: Pick<EventHub, "hookState">;
	timers?: Timers;
	now?: () => number;
	random?: (size: number) => Buffer;
	/** The pause between the paste and the second look; tests pass an instant one. */
	sleep?: (ms: number) => Promise<void>;
}

const realTimers: Timers = {
	setTimeout(fn, ms) {
		const handle = globalThis.setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout(handle) {
		globalThis.clearTimeout(handle as NodeJS.Timeout);
	},
};

const paneKey = (target: string, terminalId: string) =>
	`${target}\u0000${terminalId}`;
const boxKey = (key: InboxKey) => `${key.target}\u0000${key.claudeSession}`;

/** What the inbox is told for a refusal of `sendViaTmux`, and whether the worker stops (held) or goes on to the next message. */
function outcomeOf(reason: TmuxRefusal): { outcome: string; held: boolean } {
	switch (reason) {
		case "busy":
		case "busy-command":
			return { outcome: "held:busy", held: true };
		case "waiting-for-answer":
			return { outcome: "held:waiting", held: true };
		case "composer-not-empty":
			return { outcome: "held:draft", held: true };
		case "menu-open":
		case "panel-open":
		case "vim-normal":
		case "copy-mode":
		case "screen-unreadable":
		case "session-changed":
			return { outcome: "held:terminal", held: true };
		case "stopped":
			// Claude Code is stopped or in the background: the message waits, and goes when the owner brings it back with `fg`
			return { outcome: "held:stopped", held: true };
		case "not-live":
			return { outcome: "refused:not-live", held: false };
		case "dialog-opened":
			return { outcome: "refused:dialog-opened", held: false };
		case "not-in-prompt":
			return { outcome: "refused:not-in-prompt", held: false };
		case "not-watched":
			return { outcome: "refused:not-watched", held: false };
		case "empty":
		case "too-long":
			return { outcome: "refused:text", held: false };
		case "unreachable":
			return { outcome: "held:unreachable", held: true };
	}
}

export class TmuxSender implements TmuxRoute {
	readonly #deps: TmuxSenderDeps;
	readonly #timers: Timers;
	readonly #now: () => number;
	readonly #random: (size: number) => Buffer;
	readonly #sleep: (ms: number) => Promise<void>;
	/** One chain per pane: the worker, a peek and a close never run at the same time. */
	readonly #chains = new Map<string, Promise<unknown>>();
	/** A run is already waiting in the chain for this pane (a second kick adds nothing). */
	readonly #queued = new Set<string>();
	/** The pane of an inbox box, so the retry timer can find it. */
	readonly #panes = new Map<
		string,
		{ target: string; terminalId: string; hold: UnknownHold }
	>();
	#timer: unknown;
	#stopped = false;
	readonly #offActivity: () => void;

	constructor(deps: TmuxSenderDeps) {
		this.#deps = deps;
		this.#timers = deps.timers ?? realTimers;
		this.#now = deps.now ?? Date.now;
		this.#random = deps.random ?? randomBytes;
		this.#sleep = deps.sleep ?? realSleep;
		this.#offActivity = deps.service.onActivity((target, terminalId) =>
			this.#schedule(target, terminalId),
		);
	}

	/** How many panes are remembered for the retry timer (the ones with a held message). */
	get trackedPanes(): number {
		return this.#panes.size;
	}

	/** An open view with a live Claude session in a pane the machine named, and a driver that can run scripts. */
	available(to: SendTarget): boolean {
		if (this.#stopped || !this.#deps.driver().runScript) return false;
		return this.#session(to.target, to.terminalId) !== null;
	}

	/** The followed Claude with the pane it runs in: what every key is aimed at. Null when either is unknown (nothing is typed). */
	#session(target: string, terminalId: string): TmuxSession | null {
		const live = this.#deps.service.live(target, terminalId);
		const pane = this.#deps.service.pane(target, terminalId);
		return live && pane
			? { pid: live.pid, sessionId: live.sessionId, ...pane }
			: null;
	}

	kick(to: SendTarget): void {
		this.#schedule(to.target, to.terminalId);
	}

	claudeVersion(to: SendTarget): string | undefined {
		return this.#deps.service.live(to.target, to.terminalId)?.version;
	}

	/**
	 * Runs `fn` inside the pane's lock: the worker, a peek, a close and anything else typing into the pane (the plugin card's Load)
	 * take turns, so two tmux step sequences never interleave in one pane.
	 */
	withPane<T>(
		target: string,
		terminalId: string,
		fn: () => Promise<T>,
	): Promise<T> {
		return this.#locked(paneKey(target, terminalId), fn);
	}

	/** The pane as text. Waits for the pane's worker, so it never reads the middle of a paste. */
	peek(target: string, terminalId: string): Promise<Peek> {
		return this.#locked(paneKey(target, terminalId), async () => {
			const session = this.#session(target, terminalId);
			if (!session)
				throw new NeoError(
					"NOT_FOUND",
					"That terminal session is not running.",
				);
			return peekPane(this.#io(target), terminalId, session);
		});
	}

	/** Escape for a TUI-only screen the owner looked at, only while the screen still has the checksum they saw. */
	closeOverlay(
		target: string,
		terminalId: string,
		sum: string,
	): Promise<CloseResult> {
		if (!CHECKSUM.test(sum))
			return Promise.reject(new NeoError("INVALID", "Not a screen checksum"));
		return this.#locked(paneKey(target, terminalId), async () => {
			const live = this.#session(target, terminalId);
			if (!live)
				return {
					ok: false,
					reason: "not-live",
					hint: "Claude Code is not running in this terminal.",
				} as const;
			return closeOverlay(this.#io(target), {
				terminalId,
				session: live,
				hook: () => this.#deps.hub?.hookState(target, live.sessionId),
				nowSeconds: Math.floor(this.#now() / 1000),
				sum,
			});
		});
	}

	stop(): void {
		this.#stopped = true;
		this.#offActivity();
		if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#io(target: string): TmuxIo {
		const driver = this.#deps.driver();
		const run = driver.runScript?.bind(driver) as RunScript | undefined;
		if (!run) throw new Error("This host cannot run scripts on a machine");
		return {
			run,
			target: target === "host" ? undefined : target,
			sleep: this.#sleep,
			bufferName: () => randomBufferName(this.#random),
		};
	}

	#locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const before = this.#chains.get(key) ?? Promise.resolve();
		const run = before.then(fn, fn);
		const tail = run.catch(() => {});
		this.#chains.set(key, tail);
		void tail.then(() => {
			if (this.#chains.get(key) === tail) this.#chains.delete(key);
		});
		return run;
	}

	#schedule(target: string, terminalId: string): void {
		if (this.#stopped) return;
		const key = paneKey(target, terminalId);
		if (this.#queued.has(key)) return;
		this.#queued.add(key);
		void this.#locked(key, async () => {
			this.#queued.delete(key);
			await this.#work(target, terminalId);
		}).catch(() => {
			// the worker answers the inbox for every message it takes; nothing else can be done here
		});
	}

	/** Takes messages one after the other until none is left, one is held, or one is out waiting for its confirmation. */
	async #work(target: string, terminalId: string): Promise<void> {
		for (;;) {
			if (this.#stopped) return;
			const live = this.#session(target, terminalId);
			if (!live) return;
			const key: InboxKey = {
				target,
				claudeSession: live.sessionId.toLowerCase(),
			};
			this.#panes.set(boxKey(key), {
				target,
				terminalId,
				hold: this.#panes.get(boxKey(key))?.hold ?? {},
			});
			const work = this.#deps.inbox.next(key, "tmux");
			if (!work) {
				this.#armTimer();
				return;
			}
			const held = await this.#deliver(key, target, terminalId, live, work);
			if (held) {
				this.#armTimer();
				return;
			}
		}
	}

	/** Returns true when the message is held (the worker stops: the next one waits behind it). */
	async #deliver(
		key: InboxKey,
		target: string,
		terminalId: string,
		live: TmuxSession,
		work: TmuxWork,
	): Promise<boolean> {
		const { view, message } = work;
		const mark = (outcome: string, pasted?: true) =>
			this.#deps.inbox.mark(key, view.id, outcome, pasted ? { pasted } : {});
		try {
			const io = this.#io(target);
			// read afresh at each look: a hook event can arrive during the paste
			const hook = () => this.#deps.hub?.hookState(target, live.sessionId);
			const nowSeconds = Math.floor(this.#now() / 1000);
			const session = live;
			const unknownHold = this.#panes.get(boxKey(key))?.hold;

			if (message.kind === "stop") {
				const stopped = await stopViaTmux(io, {
					terminalId,
					session,
					hook,
					nowSeconds,
				});
				if (stopped.ok) {
					mark("stopped");
					return false;
				}
				switch (stopped.reason) {
					case "not-busy":
						mark("refused:not-busy");
						return false;
					case "waiting-for-answer":
						mark("held:waiting");
						return true;
					case "copy-mode":
						mark("held:terminal");
						return true;
					case "not-live":
						mark("refused:not-live");
						return false;
					case "unreachable":
						mark("error:unreachable");
						return false;
				}
			}

			const text =
				message.kind === "command"
					? `/${message.command ?? ""}${message.args ? ` ${message.args}` : ""}`
					: (message.text ?? "");
			let cancelWatch: (() => void) | undefined;
			const sent = await sendViaTmux(io, {
				terminalId,
				session,
				hook,
				nowSeconds,
				nowMs: this.#now(),
				...(unknownHold ? { unknownHold } : {}),
				text,
				beforeEnter: () => {
					cancelWatch = this.#deps.service.watchDelivery(
						target,
						terminalId,
						{ sendId: view.id, text },
						(update) => {
							mark(
								update.outcome === "delivered"
									? message.kind === "command"
										? "ran"
										: "submitted"
									: "unconfirmed",
							);
							this.#schedule(target, terminalId);
						},
					);
				},
			});
			if (sent.ok) {
				// a command that opens one of Claude Code's panels writes no transcript record while it is open (2.1.353): the
				// open panel, seen in the registry, is its result, and the panel stays for the owner to look at and close
				if (
					message.kind === "command" &&
					opensPanel(message.command ?? "", message.args ?? "") &&
					(await this.#panelOpened(io, terminalId, live))
				) {
					cancelWatch?.();
					mark("ran");
				}
				return false;
			}
			cancelWatch?.();
			const { outcome, held } = outcomeOf(sent.reason);
			if (sent.reason === "unreachable" && sent.pasted) {
				// what was typed stays typed: this is final, the owner finishes it in the terminal. A saved server's connection
				// can be cut with the answer to the Enter on its way, so there neod says that it cannot know.
				mark(
					isServerTarget(target) ? "unconfirmed" : "error:unreachable",
					true,
				);
				return false;
			}
			if (sent.reason === "stopped" && sent.pasted) {
				// the text may already sit in the prompt: trying again by itself could type it twice. The owner looks in the terminal and
				// types it there if it is not (the row offers no second send for a message that was pasted).
				mark("unconfirmed", true);
				return false;
			}
			mark(outcome, sent.pasted ? true : undefined);
			return held;
		} catch {
			// the message was taken out of the inbox: it must be answered, or it would stay offered for ever
			mark("error:unreachable");
			return false;
		}
	}

	/** A few looks right after Enter: did a panel of Claude Code's own open? (The registry says "dialog open".) */
	async #panelOpened(
		io: TmuxIo,
		terminalId: string,
		live: TmuxSession,
	): Promise<boolean> {
		for (let attempt = 0; attempt < PANEL_LOOKS; attempt++) {
			await this.#sleep(PANEL_LOOK_MS);
			try {
				const seen = await lookAt(io, terminalId, live);
				if (!seen.ok) return false;
				const registry = seen.look.registry;
				if (
					registry?.status === "waiting" &&
					registry.waitingFor === PANEL_WAIT
				)
					return true;
			} catch {
				return false;
			}
		}
		return false;
	}

	/** The inbox boxes that no longer hold a message for the retry timer are forgotten. */
	#prune(): void {
		const held = new Set(this.#deps.inbox.heldTmux().map(boxKey));
		for (const key of [...this.#panes.keys()])
			if (!held.has(key)) this.#panes.delete(key);
	}

	/** While a held message of an open view waits: look again every `TMUX_RETRY_MS`. */
	#armTimer(): void {
		this.#prune();
		if (this.#stopped || this.#timer !== undefined) return;
		if (this.#heldPanes().length === 0) return;
		this.#timer = this.#timers.setTimeout(() => {
			this.#timer = undefined;
			for (const pane of this.#heldPanes())
				this.#schedule(pane.target, pane.terminalId);
			this.#armTimer();
		}, TMUX_RETRY_MS);
	}

	/** The panes with a held message whose chat view is open. */
	#heldPanes(): { target: string; terminalId: string }[] {
		const panes: { target: string; terminalId: string }[] = [];
		for (const key of this.#deps.inbox.heldTmux()) {
			const pane = this.#panes.get(boxKey(key));
			if (pane && this.#deps.service.live(pane.target, pane.terminalId))
				panes.push(pane);
		}
		return panes;
	}
}
