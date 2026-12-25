import { claudeFailedText, isServerTarget } from "@neo/shared";
import type { Timers } from "../metrics/service.js";
import type { NotifyService } from "../notify/service.js";

// Turns what the view knows about a pane's Claude Code (busy, idle, waiting) into push messages for the owner's phone: "waits for
// you" after a prompt has stood for a while, "finished" after a long turn, "failed" after a turn that ended on an API error. It is
// quiet while somebody has the chat open, leaves approvals to their own push, and keeps to a cooldown per session and a budget per
// hour. Nothing here reads a transcript or touches a machine: `observe` is fed by whoever looks (the notify loop).

export interface NotifyLimits {
	/** A prompt must stand this long before the owner is told. */
	waitGraceMs: number;
	/** A turn shorter than this is not worth a message. */
	minTurnMs: number;
	/** The same kind for the same session is not pushed again within this time. */
	cooldownMs: number;
	/** Claude pushes in the last hour, all kinds, sessions and machines together. */
	perHour: number;
	/** The share of one machine in them. */
	perMachineHour: number;
}
export const NOTIFY_LIMITS: NotifyLimits = {
	waitGraceMs: 20_000,
	minTurnMs: 60_000,
	cooldownMs: 600_000,
	perHour: 10,
	perMachineHour: 5,
};

const HOUR = 3_600_000;

export interface Observation {
	/** The machine (`host` or a registered name). */
	target: string;
	/** The neo terminal session. */
	terminalId: string;
	/** The neo terminal session's name. */
	name: string | null;
	/** The Claude session in the pane; another one is a new record (`/clear`). */
	claudeSession: string;
	state: "busy" | "idle" | "waiting";
	waitingFor?: string;
	failed?: string;
	pausedForBackground?: boolean;
	/** The turn ended because the owner stopped it: the owner knows, no "finished" push. */
	interrupted?: boolean;
	/** Not in an earlier look at its machine: a session that began a moment ago, not one found when the machine was first looked at. A prompt it shows is announced. */
	live?: boolean;
	/** Epoch ms of the look. */
	at: number;
}

export interface NotifierDeps {
	notify: Pick<NotifyService, "send" | "eventOn" | "deviceCount">;
	/** Does somebody have this session's chat open (a push would only repeat what they see)? */
	watched(target: string, terminalId: string): boolean;
	/** The approvals answer a pending approval with their own push: no "waits for you" on top. */
	approvalPending?(target: string, claudeSession: string): boolean;
	/**
	 * Asked when a prompt has stood for the grace time, before "waits for you" goes out: a fresh look says whether the session still
	 * waits (a prompt answered at the terminal while a command runs sends no event). Without it the last observation decides.
	 */
	confirmWaiting?(o: Observation): Promise<boolean>;
	/** What the owner calls a saved server; undefined for every other target. */
	serverName?(target: string): string | undefined;
	clock?: () => number;
	timers?: Timers;
	limits?: Partial<NotifyLimits>;
}

type Kind = "waiting" | "finished" | "failed";

const clip = (text: string, max: number) =>
	text.length <= max ? text : text.slice(0, max);

const WAITING: Record<string, string> = {
	"permission prompt": "a permission prompt",
	"input needed": "a question",
};

/** `45 s` under a minute, else whole minutes rounded down: `1 min`, `12 min`, `1 h 5 min`. */
export function durationText(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** The words of one push. */
export function pushText(
	kind: Kind,
	o: Observation,
	turnMs?: number,
	/** The saved server's name, where the target's id says nothing. */
	server?: string,
): { title: string; body: string } {
	const name = o.name ? clip(o.name, 60) : "A session";
	const where = server ?? (o.target === "host" ? "the host" : o.target);
	if (kind === "waiting")
		return {
			title: "Claude Code waits for you",
			body: `${name} on ${where} shows ${WAITING[o.waitingFor ?? ""] ?? "a dialog"}.`,
		};
	if (kind === "finished")
		return {
			title: "Claude Code finished",
			body: `${name} on ${where} is done after ${durationText(turnMs ?? 0)}.`,
		};
	return {
		title: "Claude Code stopped",
		body: `${name} on ${where}: ${claudeFailedText(o.failed ?? "")}.`,
	};
}

interface Entry {
	claudeSession: string;
	last: Observation;
	/** When the turn in progress began, if neo saw it begin. */
	turnStart: number | null;
	timer: unknown;
}

const realTimers: Timers = {
	setTimeout: (callback, ms) => {
		const handle = setTimeout(callback, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class ClaudeNotifier {
	readonly #deps: NotifierDeps;
	readonly #limits: NotifyLimits;
	readonly #clock: () => number;
	readonly #timers: Timers;
	readonly #records = new Map<string, Entry>();
	/** When the Claude pushes of the last hour went out (all sessions). */
	#sent: Array<{ at: number; target: string }> = [];
	/** When each session last got each kind (`key`, kind): kept when a session comes and goes, so a flapping pane does not repeat itself. */
	readonly #pushed = new Map<string, number>();

	constructor(deps: NotifierDeps) {
		this.#deps = deps;
		this.#limits = { ...NOTIFY_LIMITS, ...deps.limits };
		this.#clock = deps.clock ?? Date.now;
		this.#timers = deps.timers ?? realTimers;
	}

	static key(target: string, terminalId: string): string {
		return `${target}\u0000${terminalId}`;
	}

	/** One look at a pane's Claude Code. Never throws and never waits for the send. */
	observe(o: Observation): void {
		try {
			this.#observe(o);
		} catch {
			// a notifier that fails must not take the loop that feeds it down
		}
	}

	#observe(o: Observation): void {
		const key = ClaudeNotifier.key(o.target, o.terminalId);
		const rec = this.#records.get(key);
		if (!rec || rec.claudeSession !== o.claudeSession) {
			// what neo finds on start, or in a session that began after /clear, is recorded and not announced
			if (rec) this.#cancel(rec);
			this.#records.set(key, {
				claudeSession: o.claudeSession,
				last: o,
				turnStart: o.state === "busy" ? o.at : null,
				timer: undefined,
			});
			// a session that began a moment ago and already waits (its first event was the prompt) is not "found on start"
			if (o.live && o.state === "waiting")
				this.#arm(key, this.#records.get(key) as Entry, o.claudeSession);
			return;
		}
		const prev = rec.last;
		// a prompt that stands keeps its one timer; anything else ends it
		if (!(o.state === "waiting" && prev.state === "waiting")) this.#cancel(rec);
		if (o.state === "busy") {
			if (prev.state === "idle") rec.turnStart = o.at;
		} else if (o.state === "waiting") {
			if (prev.state !== "waiting") this.#arm(key, rec, o.claudeSession);
		} else if (prev.state === "busy" || prev.state === "waiting") {
			const turnMs = rec.turnStart === null ? null : o.at - rec.turnStart;
			rec.turnStart = null;
			if (o.failed) this.#push("failed", o);
			else if (o.pausedForBackground) {
				// background work goes on: the turn is not over for the owner
			} else if (o.interrupted) {
				// the owner stopped it: they know
			} else if (turnMs !== null && turnMs >= this.#limits.minTurnMs)
				this.#push("finished", o, turnMs);
		}
		rec.last = o;
	}

	#arm(key: string, rec: Entry, claudeSession: string): void {
		rec.timer = this.#timers.setTimeout(() => {
			rec.timer = undefined;
			const stands = () =>
				this.#records.get(key) === rec &&
				rec.claudeSession === claudeSession &&
				rec.last.state === "waiting";
			try {
				if (!stands()) return;
				const confirm = this.#deps.confirmWaiting;
				if (!confirm) {
					this.#push("waiting", rec.last);
					return;
				}
				// the look may find the prompt answered: it then observes the new state, and `stands` is false when it answers
				void confirm(rec.last)
					.catch(() => true)
					.then((still) => {
						try {
							if (still && stands()) this.#push("waiting", rec.last);
						} catch {
							// see observe
						}
					});
			} catch {
				// see observe
			}
		}, this.#limits.waitGraceMs);
	}

	#cancel(rec: Entry): void {
		if (rec.timer !== undefined) this.#timers.clearTimeout(rec.timer);
		rec.timer = undefined;
	}

	#push(kind: Kind, o: Observation, turnMs?: number): void {
		const { notify } = this.#deps;
		// a dialog on a saved server is the "needs you" push also for a session whose dialogs neod does not answer (one that it
		// answers has its own push from the approvals, and is left out below)
		const needsYou =
			kind === "waiting" &&
			isServerTarget(o.target) &&
			notify.eventOn("claude.approval");
		const event = needsYou ? "claude.approval" : (`claude.${kind}` as const);
		if (!notify.eventOn(event) || notify.deviceCount() <= 0) return;
		if (this.#deps.watched(o.target, o.terminalId)) return;
		if (
			kind === "waiting" &&
			this.#deps.approvalPending?.(o.target, o.claudeSession)
		)
			return;
		const now = this.#clock();
		const cooldownKey = `${ClaudeNotifier.key(o.target, o.terminalId)}\u0000${kind}`;
		const before = this.#pushed.get(cooldownKey);
		if (before !== undefined && now - before < this.#limits.cooldownMs) return;
		// one VM cannot use up the hour of the others (a hostile VM can make up sessions that wait, finish and fail); the host is the
		// owner's own machine and has no share of its own, only the overall limit
		this.#sent = this.#sent.filter((s) => now - s.at < HOUR);
		if (this.#sent.length >= this.#limits.perHour) return;
		if (
			o.target !== "host" &&
			this.#sent.filter((s) => s.target === o.target).length >=
				this.#limits.perMachineHour
		)
			return;
		this.#sent.push({ at: now, target: o.target });
		this.#pushed.set(cooldownKey, now);
		if (this.#pushed.size > 500)
			for (const [k, at] of this.#pushed)
				if (now - at >= this.#limits.cooldownMs) this.#pushed.delete(k);
		const text = pushText(kind, o, turnMs, this.#deps.serverName?.(o.target));
		// a saved server has no chat view: the push opens the session's terminal
		const view = isServerTarget(o.target) ? "" : "?view=chat";
		try {
			void notify
				.send(
					{
						// (by its key it stays in the budget of the other Claude pushes, never in the approvals' one)
						key: `claude.${kind}:${o.terminalId}`,
						kind: event,
						title: needsYou ? "Claude Code needs you" : text.title,
						body: text.body,
						href: `/terminal/${o.terminalId}${view}`,
					},
					{ only: "push" },
				)
				.catch(() => undefined);
		} catch {
			// a send that throws at once is as lost as one that rejects
		}
	}

	/** Claude left the pane or the session ended: forget it. */
	gone(target: string, terminalId: string): void {
		const key = ClaudeNotifier.key(target, terminalId);
		const rec = this.#records.get(key);
		if (rec) this.#cancel(rec);
		this.#records.delete(key);
	}

	stop(): void {
		for (const rec of this.#records.values()) this.#cancel(rec);
		this.#records.clear();
		this.#pushed.clear();
		this.#sent = [];
	}
}
