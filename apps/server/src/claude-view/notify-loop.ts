import type { ClaudeReadOptions, ClaudeReadResult } from "@neo/host";
import type { EventHub } from "./events.js";
import type { LiveSession } from "./locate.js";
import type { ClaudeNotifier, Observation } from "./notifier.js";
import {
	combineStatus,
	type HookLiveState,
	inNeoServer,
	type SpoolEvent,
} from "./plugin/spool.js";
import { type Roster, resolveRoster } from "./roster.js";
import type { Timers } from "./service.js";

// Feeds the notifier. One look per machine that has running terminal sessions (the roster: one ssh for every pane, every 30 s, or
// every 2 minutes while the machine's plugin events come by socket), plus the plugin's hook events as they arrive. It does
// nothing at all while push is not set up. Nothing here reads a prompt or a reply: a turn that ended on an API error is told
// by the one flag of the transcript's last assistant record, in a tail of 64 KiB.

export interface LoopLimits {
	/** Between two roster looks at a machine. */
	pollMs: number;
	/** The same while the machine's hook events come by socket (they carry the changes, the look only catches up). */
	pollWithEventsMs: number;
	/** A machine that did not answer is left alone this long. */
	unreachableMs: number;
	/** The end of the transcript that is read to tell an API error. */
	tailBytes: number;
	/** Between two looks that events asked for, at one machine: a burst of events is one look. */
	refreshGapMs: number;
	/** When a look that followed an event found the registry and the hook state apart: the wait before the next one. */
	settleMs: number;
	/** How many such looks in a row. */
	settleTries: number;
}
export const LOOP_LIMITS: LoopLimits = {
	pollMs: 30_000,
	pollWithEventsMs: 120_000,
	unreachableMs: 300_000,
	tailBytes: 64 * 1024,
	refreshGapMs: 2_000,
	settleMs: 2_000,
	settleTries: 3,
};

export interface NotifyLoopDeps {
	notifier: Pick<ClaudeNotifier, "observe" | "gone" | "stop">;
	roster: Pick<Roster, "get">;
	events?: Pick<
		EventHub,
		| "acquire"
		| "subscribe"
		| "hookState"
		| "transport"
		| "pluginTrusted"
		| "seen"
	>;
	/** The terminal registry's sessions. */
	sessions(): Array<{
		id: string;
		name: string | null;
		target: string;
		state: string;
	}>;
	/** A machine (vm target); containers and unknown targets are not. */
	isMachine(target: string): Promise<boolean>;
	/**
	 * A saved server: `on` is looked at like a machine, `away` (asleep, or not listened to yet) is skipped and keeps what is
	 * known, `off` (its switch) is forgotten. Undefined for every other target.
	 */
	server?(target: string): "on" | "away" | "off" | undefined;
	/** Push is set up and a Claude switch is on: without it nothing is looked at. */
	enabled(): boolean;
	read: (options: ClaudeReadOptions) => Promise<ClaudeReadResult | null>;
	timers?: Timers;
	clock?: () => number;
	limits?: Partial<LoopLimits>;
}

/**
 * The API error the last turn ended on, from the end of a transcript: the newest assistant record, when it is marked
 * `isApiErrorMessage`, gives its `error` code (a short word) or "error"; any other newest assistant record, or none, gives null.
 * `whole`: the bytes start at the start of the file; otherwise the first line is cut and is not read.
 */
export function apiErrorOfTail(bytes: Buffer, whole = false): string | null {
	const lines = bytes.toString("utf8").split("\n");
	if (!whole) lines.shift();
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim();
		if (!line) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof record !== "object" || record === null) continue;
		const rec = record as Record<string, unknown>;
		if (rec.type !== "assistant") continue;
		if (rec.isApiErrorMessage !== true) return null;
		return typeof rec.error === "string" && /^[a-z_]{1,40}$/.test(rec.error)
			? rec.error
			: "error";
	}
	return null;
}

const realTimers: Timers = {
	setTimeout(fn, ms) {
		const handle = globalThis.setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout(handle) {
		globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
};

/** What the last roster look found for one neo terminal session. */
interface Mapped {
	terminalId: string;
	name: string | null;
	claudeSession: string;
	paneId: string | null;
	/** The tmux server the pane was seen on: pane ids restart at `%0` in every tmux server. */
	serverPid: number | null;
	transcript: string;
	/**
	 * Unix seconds on the machine's own clock: an event from before this is a backlog (the hub drains the spool when its link opens),
	 * not news. The start of the Claude process, or the registry's last update less the slack the status merge uses, whichever is later.
	 */
	staleBefore: number;
	/** The registry's own status of the last look, and when that look was made (the loop's clock, ms). */
	registry: LiveSession["status"];
	lookedAt: number;
	/** An earlier look of the machine did not have this terminal: its session is new, not found on start. */
	live: boolean;
}

/**
 * What the events of Claude sessions that no look has mapped may cost one machine. Whatever the events say, a machine has this one
 * record: a token budget for looks, at most `wantedMax` session ids to look for, and one timer.
 */
interface Unknown {
	tokens: number;
	at: number;
	timer: unknown;
	wanted: Set<string>;
	tries: number;
}
const UNKNOWN = {
	burst: 3,
	refillMs: 10_000,
	wantedMax: 8,
	/** The waits before the repeated looks for a session that was not found. */
	retryMs: [2_000, 4_000],
};

interface Last {
	state: Observation["state"];
	claudeSession: string;
	target: string;
	terminalId: string;
}

type Hold = {
	release: () => void;
	unsubscribe: () => void;
};

/** Registry and hook state within this many seconds are one moment (the same slack `combineStatus` uses). */
const SLACK_SECONDS = 2;
const toSeconds = (value: number) => (value > 1e12 ? value / 1000 : value);

export class NotifyLoop {
	readonly #deps: NotifyLoopDeps;
	readonly #limits: LoopLimits;
	readonly #timers: Timers;
	readonly #clock: () => number;
	/** The earliest time of the next look at a machine. */
	readonly #nextLook = new Map<string, number>();
	/** Per machine: the sessions the last look mapped, by terminal session id. */
	readonly #mapped = new Map<string, Map<string, Mapped>>();
	readonly #last = new Map<string, Last>();
	readonly #holds = new Map<string, Hold>();
	/** Per machine: the looks wait for each other, so an older answer never lands after a newer one. */
	readonly #chains = new Map<string, Promise<unknown>>();
	/** Per machine: the event-driven look that waits its turn (one at most; a second request joins it). */
	readonly #queued = new Map<string, Promise<void>>();
	/** Per machine: when the last event-driven look began, and the timer of the one that waits for the minimum gap. */
	readonly #lastFresh = new Map<string, number>();
	readonly #refreshTimers = new Map<string, unknown>();
	/** Per machine: looks in a row that found the registry and the hook state disagreeing, and the timer of the next one. */
	readonly #settles = new Map<string, { tries: number; timer: unknown }>();
	/** Per machine: what events of Claude sessions that no look has mapped yet may cost (see `Unknown`). One record per machine. */
	readonly #unknown = new Map<string, Unknown>();
	#timer: unknown;
	#started = false;
	#stopped = false;
	#ticking: Promise<void> | null = null;

	constructor(deps: NotifyLoopDeps) {
		this.#deps = deps;
		this.#limits = { ...LOOP_LIMITS, ...deps.limits };
		this.#timers = deps.timers ?? realTimers;
		this.#clock = deps.clock ?? Date.now;
	}

	start(): void {
		if (this.#started || this.#stopped) return;
		this.#started = true;
		this.#schedule(0);
	}

	#schedule(ms: number): void {
		if (this.#stopped) return;
		this.#timer = this.#timers.setTimeout(() => {
			this.#timer = undefined;
			void this.tick().finally(() => this.#schedule(this.#limits.pollMs));
		}, ms);
	}

	stop(): void {
		this.#stopped = true;
		if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#releaseAll();
		this.#deps.notifier.stop();
	}

	/** Push is off or the loop stops: every hold goes, and the notifier is told that the sessions are gone (an old turn start must not survive). */
	#releaseAll(): void {
		for (const target of [...this.#holds.keys()]) this.#release(target);
		for (const last of this.#last.values())
			this.#deps.notifier.gone(last.target, last.terminalId);
		for (const handle of this.#refreshTimers.values())
			this.#timers.clearTimeout(handle);
		for (const settle of this.#settles.values())
			if (settle.timer !== undefined) this.#timers.clearTimeout(settle.timer);
		this.#refreshTimers.clear();
		this.#settles.clear();
		for (const u of this.#unknown.values())
			if (u.timer !== undefined) this.#timers.clearTimeout(u.timer);
		this.#unknown.clear();
		this.#mapped.clear();
		this.#last.clear();
		this.#nextLook.clear();
		this.#lastFresh.clear();
	}

	#release(target: string): void {
		const hold = this.#holds.get(target);
		if (!hold) return;
		this.#holds.delete(target);
		hold.unsubscribe();
		hold.release();
	}

	/** One round: looks at every machine that is due. Rounds never overlap. Never throws. */
	tick(): Promise<void> {
		if (this.#ticking) return this.#ticking;
		const run = this.#tick()
			.catch(() => undefined)
			.finally(() => {
				this.#ticking = null;
			});
		this.#ticking = run;
		return run;
	}

	async #tick(): Promise<void> {
		if (!this.#deps.enabled()) {
			if (this.#holds.size > 0 || this.#mapped.size > 0 || this.#last.size > 0)
				this.#releaseAll();
			return;
		}
		const running = this.#deps.sessions().filter((s) => s.state === "running");
		const byTarget = new Map<string, typeof running>();
		for (const session of running) {
			const list = byTarget.get(session.target) ?? [];
			list.push(session);
			byTarget.set(session.target, list);
		}
		// a machine that has no running session any more is let go
		for (const target of [...this.#mapped.keys()])
			if (!byTarget.has(target)) this.#leave(target);
		for (const target of [...this.#holds.keys()])
			if (!byTarget.has(target)) this.#release(target);
		for (const target of byTarget.keys()) {
			if (this.#stopped) return;
			const server = this.#deps.server?.(target);
			if (server === "off") {
				this.#leave(target);
				this.#release(target);
				continue;
			}
			if (server === "away") continue;
			if (
				server === undefined &&
				target !== "host" &&
				!(await this.#deps.isMachine(target))
			)
				continue;
			if (this.#stopped) return;
			const now = this.#clock();
			if (now < (this.#nextLook.get(target) ?? 0)) continue;
			// the list is read when the look begins, not when the round did: a slow machine before this one lets terminals come and go
			await this.#serial(target, async () => {
				const current = this.#deps
					.sessions()
					.filter((s) => s.state === "running" && s.target === target);
				if (current.length === 0) return this.#leave(target);
				await this.#lookMachine(target, current, false);
			});
		}
	}

	/** Runs `fn` after every look of this machine that was asked for before it. */
	#serial<T>(target: string, fn: () => Promise<T>): Promise<T> {
		const before = this.#chains.get(target) ?? Promise.resolve();
		const run = before.then(fn, fn);
		const tail = run.catch(() => undefined);
		this.#chains.set(target, tail);
		void tail.then(() => {
			if (this.#chains.get(target) === tail) this.#chains.delete(target);
		});
		return run;
	}

	/**
	 * One roster look at one machine and one observation of each running session on it: the registry's word, with the plugin's state
	 * where it is fresh. `fresh`: the look starts now (an event said something changed), whatever the roster has cached. Never throws.
	 */
	async #lookMachine(
		target: string,
		sessions: ReadonlyArray<{ id: string; name: string | null }>,
		fresh: boolean,
	): Promise<void> {
		if (this.#stopped) return;
		const now = this.#clock();
		let roster: Awaited<ReturnType<Roster["get"]>>;
		try {
			roster = await this.#deps.roster.get(target, fresh ? { fresh } : {});
		} catch {
			if (!fresh) this.#nextLook.set(target, now + this.#limits.unreachableMs);
			return;
		}
		if (this.#stopped) return;
		const mapped = new Map<string, Mapped>();
		// the terminals an earlier look of this machine mapped: one that is not among them has just begun (the first look of a machine
		// finds what was there before neo looked, and does not announce it)
		const earlier = this.#mapped.get(target);
		const knownBefore = earlier ? new Set(earlier.keys()) : null;
		let disagree = false;
		for (const session of sessions) {
			const resolved = resolveRoster(roster, session.id);
			if (!resolved.ok) {
				this.#forget(target, session.id);
				continue;
			}
			const registryAt = resolved.session.updatedAt;
			const entry: Mapped = {
				terminalId: session.id,
				name: session.name,
				claudeSession: resolved.session.sessionId,
				paneId: resolved.paneId,
				serverPid: resolved.serverPid,
				transcript: resolved.transcript,
				registry: resolved.session.status,
				lookedAt: now,
				live: knownBefore !== null && !knownBefore.has(session.id),
				staleBefore: Math.max(
					Math.floor(toSeconds(resolved.session.startedAt)),
					registryAt === undefined
						? 0
						: Math.floor(toSeconds(registryAt)) - SLACK_SECONDS,
				),
			};
			mapped.set(session.id, entry);
			if (await this.#lookAt(target, entry, resolved.session)) disagree = true;
			if (this.#stopped) return;
		}
		if (this.#stopped) return;
		// a terminal that left the list (closed, ended) while another one of the machine still runs: its prompt must not be pushed later
		const listed = new Set(sessions.map((s) => s.id));
		for (const id of [...(this.#mapped.get(target)?.keys() ?? [])])
			if (!listed.has(id)) this.#forget(target, id);
		this.#mapped.set(target, mapped);
		this.#afterLook(target, mapped);
		this.#hold(target, mapped.size > 0);
		if (!fresh)
			this.#nextLook.set(
				target,
				now +
					(this.#heardFrom(target, mapped)
						? this.#limits.pollWithEventsMs
						: this.#limits.pollMs),
			);
		else this.#settle(target, disagree);
	}

	/**
	 * Whether the plugin's events can be relied on to say what changes on a machine, so that the look only catches up: the events
	 * come by socket, the plugin there is neo's installed one, and every session this look found has been heard from (a Claude that
	 * started before the plugin was loaded sends none). Otherwise the look is the only thing that sees a turn, and it comes every 30 s.
	 */
	#heardFrom(target: string, mapped: Map<string, Mapped>): boolean {
		const events = this.#deps.events;
		if (!events || mapped.size === 0) return false;
		if (events.transport(target) !== "socket") return false;
		if (events.pluginTrusted(target) !== true) return false;
		const seen = events.seen(target);
		for (const entry of mapped.values())
			if (!seen.has(entry.claudeSession)) return false;
		return true;
	}

	/**
	 * A look that follows an event can meet a registry that has not caught up (it still says what it said before the event). It is
	 * asked again a little later, a few times at most, until the registry and the hook state say the same.
	 */
	#settle(target: string, disagree: boolean): void {
		const before = this.#settles.get(target);
		if (!disagree) {
			if (before?.timer !== undefined) this.#timers.clearTimeout(before.timer);
			this.#settles.delete(target);
			return;
		}
		const tries = (before?.tries ?? 0) + 1;
		if (before?.timer !== undefined) this.#timers.clearTimeout(before.timer);
		if (tries > this.#limits.settleTries) {
			this.#settles.delete(target);
			return;
		}
		const timer = this.#timers.setTimeout(() => {
			const now = this.#settles.get(target);
			if (now) now.timer = undefined;
			void this.#refresh(target);
		}, this.#limits.settleMs);
		this.#settles.set(target, { tries, timer });
	}

	/** An event-driven look at a machine, now or in a moment (looks of one machine keep a minimum gap), one at a time. */
	#requestRefresh(target: string): void {
		if (this.#stopped || this.#refreshTimers.has(target)) return;
		const wait = Math.max(
			0,
			(this.#lastFresh.get(target) ?? Number.NEGATIVE_INFINITY) +
				this.#limits.refreshGapMs -
				this.#clock(),
		);
		if (wait === 0) {
			void this.#refresh(target);
			return;
		}
		this.#refreshTimers.set(
			target,
			this.#timers.setTimeout(() => {
				this.#refreshTimers.delete(target);
				void this.#refresh(target);
			}, wait),
		);
	}

	/** A fresh look at one machine; a request while one waits joins it. */
	#refresh(target: string): Promise<void> {
		if (this.#stopped) return Promise.resolve();
		const queued = this.#queued.get(target);
		if (queued) return queued;
		const run = this.#serial(target, async () => {
			this.#queued.delete(target);
			if (this.#stopped || !this.#deps.enabled()) return;
			const sessions = this.#deps
				.sessions()
				.filter((s) => s.state === "running" && s.target === target);
			if (sessions.length === 0) return;
			this.#lastFresh.set(target, this.#clock());
			await this.#lookMachine(target, sessions, true);
		});
		this.#queued.set(target, run);
		return run;
	}

	/**
	 * Called by the notifier when a prompt has stood for the grace time, before it pushes "waits for you": a fresh look says whether
	 * the session still waits. A prompt answered at the terminal while a command runs sends no hook event until the command ends,
	 * so the hook state alone would still say "waiting". A machine that cannot be reached cannot say otherwise: the last word stands.
	 */
	async confirmWaiting(o: {
		target: string;
		terminalId: string;
		claudeSession: string;
	}): Promise<boolean> {
		// switched off for this saved server while the prompt stood: no push any more
		if (this.#deps.server?.(o.target) === "off") return false;
		const asked = this.#clock();
		await this.#refresh(o.target);
		const entry = this.#mapped.get(o.target)?.get(o.terminalId);
		// the registry has caught up after the grace time, and its own word decides: the merge with the hook state lets a hook state of
		// the same moment outrank it (the owner answered after 1.5 s, or another hook allowed the request at once), and a push for a
		// prompt that is already answered is worse than a missed one (the cooldown then swallows the next real prompt)
		if (
			entry !== undefined &&
			entry.lookedAt >= asked &&
			entry.registry !== "unknown"
		)
			return (
				entry.registry === "waiting" && entry.claudeSession === o.claudeSession
			);
		const last = this.#last.get(`${o.target}\u0000${o.terminalId}`);
		return (
			last !== undefined &&
			last.state === "waiting" &&
			last.claudeSession === o.claudeSession
		);
	}

	/** One session of a look: the registry's word, with the plugin's state where it is fresh. True when the two disagree. */
	async #lookAt(
		target: string,
		entry: Mapped,
		session: LiveSession,
	): Promise<boolean> {
		const now = this.#clock();
		const hook = this.#deps.events?.hookState(target, entry.claudeSession);
		const combined = combineStatus({
			registry: session,
			hook,
			nowSeconds: now / 1000,
		});
		if (combined.status === "ended") {
			this.#forget(target, entry.terminalId);
			return false;
		}
		if (combined.status === "unknown") return false;
		const state = combined.status;
		const key = `${target}\u0000${entry.terminalId}`;
		const before = this.#last.get(key);
		let failed = combined.failed;
		// no word from the plugin about how the turn ended: the transcript's last record tells an API error
		if (
			failed === undefined &&
			state === "idle" &&
			before?.claudeSession === entry.claudeSession &&
			(before.state === "busy" || before.state === "waiting") &&
			!this.#fresh(hook, now)
		)
			failed = await this.#tailError(target, entry);
		this.#observe(target, entry, {
			state,
			...(combined.waitingFor ? { waitingFor: combined.waitingFor } : {}),
			...(failed ? { failed } : {}),
			...(combined.pausedForBackground ? { pausedForBackground: true } : {}),
			...(combined.interrupted ? { interrupted: true } : {}),
			...(entry.live ? { live: true } : {}),
		});
		return combined.conflict;
	}

	#fresh(hook: HookLiveState | undefined, now: number): boolean {
		return (
			hook !== undefined &&
			hook.status !== "ended" &&
			now / 1000 - hook.updatedAt <= 3600
		);
	}

	async #tailError(target: string, entry: Mapped): Promise<string | undefined> {
		try {
			const read = await this.#deps.read({
				...(target !== "host" ? { target } : {}),
				path: entry.transcript,
				from: 0,
				maxBytes: this.#limits.tailBytes,
				fromEnd: true,
				timeoutMs: 10_000,
			});
			return read
				? (apiErrorOfTail(read.bytes, read.start === 0) ?? undefined)
				: undefined;
		} catch {
			return undefined;
		}
	}

	#observe(
		target: string,
		entry: Mapped,
		what: Pick<
			Observation,
			| "state"
			| "waitingFor"
			| "failed"
			| "pausedForBackground"
			| "interrupted"
			| "live"
		>,
	): void {
		this.#last.set(`${target}\u0000${entry.terminalId}`, {
			state: what.state,
			claudeSession: entry.claudeSession,
			target,
			terminalId: entry.terminalId,
		});
		this.#deps.notifier.observe({
			target,
			terminalId: entry.terminalId,
			name: entry.name,
			claudeSession: entry.claudeSession,
			at: this.#clock(),
			...what,
		});
	}

	#forget(target: string, terminalId: string): void {
		this.#last.delete(`${target}\u0000${terminalId}`);
		this.#mapped.get(target)?.delete(terminalId);
		this.#deps.notifier.gone(target, terminalId);
	}

	#leave(target: string): void {
		for (const id of [...(this.#mapped.get(target)?.keys() ?? [])])
			this.#forget(target, id);
		this.#mapped.delete(target);
		this.#nextLook.delete(target);
		const u = this.#unknown.get(target);
		if (u?.timer !== undefined) this.#timers.clearTimeout(u.timer);
		this.#unknown.delete(target);
	}

	/** Holds the plugin link of a machine (and listens to its events) while it has a Claude session; lets go when none is left. */
	#hold(target: string, wanted: boolean): void {
		const events = this.#deps.events;
		if (!events) return;
		const held = this.#holds.get(target);
		if (!wanted) {
			if (held) this.#release(target);
			return;
		}
		if (held) return;
		// a background hold: the link is not here for a chat that somebody watches, so a machine whose events go by file is read slowly
		const release = events.acquire(target, { background: true });
		const unsubscribe = events.subscribe(target, (event) => {
			try {
				this.#onEvent(target, event);
			} catch {
				// an event that fails to read changes nothing
			}
		});
		this.#holds.set(target, { release, unsubscribe });
	}

	/**
	 * An event of a Claude session of neo's tmux server that no look has mapped (a session that just started; the next look may be
	 * minutes away). It asks for a look, within the machine's budget: a burst of `UNKNOWN.burst` looks, then one more per `refillMs`, whoever
	 * sends and however many session ids it makes up (the ids kept are few, and the look that follows the budget is one). A look that
	 * does not find the session is repeated after 2 s and 4 s (Claude may write its registry file a moment later), then given up.
	 */
	#onUnknown(target: string, session: string): void {
		const now = this.#clock();
		let u = this.#unknown.get(target);
		if (!u) {
			u = {
				tokens: UNKNOWN.burst,
				at: now,
				timer: undefined,
				wanted: new Set(),
				tries: 0,
			};
			this.#unknown.set(target, u);
		}
		u.wanted.add(session);
		// full: the oldest goes, so made-up ids that came earlier do not keep a session that starts now out
		if (u.wanted.size > UNKNOWN.wantedMax)
			u.wanted.delete(u.wanted.values().next().value as string);
		u.tries = 0;
		this.#unknownLook(target, u);
	}

	#unknownLook(target: string, u: Unknown): void {
		if (this.#stopped || u.timer !== undefined) return;
		const now = this.#clock();
		u.tokens = Math.min(
			UNKNOWN.burst,
			u.tokens + (now - u.at) / UNKNOWN.refillMs,
		);
		u.at = now;
		if (u.tokens >= 1) {
			u.tokens -= 1;
			this.#requestRefresh(target);
			return;
		}
		// the budget is spent: one look when it allows, for all the events that come meanwhile
		u.timer = this.#timers.setTimeout(
			() => {
				u.timer = undefined;
				this.#unknownLook(target, u);
			},
			Math.ceil((1 - u.tokens) * UNKNOWN.refillMs),
		);
	}

	/** After a look: the sessions that events named and the look found are done; for the others the look is repeated, twice at most. */
	#afterLook(target: string, mapped: Map<string, Mapped>): void {
		const u = this.#unknown.get(target);
		if (!u || u.wanted.size === 0) return;
		for (const entry of mapped.values()) u.wanted.delete(entry.claudeSession);
		if (u.wanted.size === 0) return;
		const wait = UNKNOWN.retryMs[u.tries];
		if (wait === undefined) {
			u.wanted.clear();
			return;
		}
		u.tries += 1;
		if (u.timer !== undefined) return;
		u.timer = this.#timers.setTimeout(() => {
			u.timer = undefined;
			this.#unknownLook(target, u);
		}, wait);
	}

	/** Whether the event is from this session: its Claude session id, or its pane on the tmux server the pane was seen on. */
	#isOf(entry: Mapped, event: SpoolEvent): boolean {
		if (entry.claudeSession === event.session) return true;
		// another tmux server has a pane `%0` too: the pane id counts only together with the server
		return (
			event.pane !== undefined &&
			entry.paneId === event.pane &&
			inNeoServer(event.tmux, entry.serverPid)
		);
	}

	/**
	 * A hook event of a machine. It says that something changed, never what the push is about: the raw hook state can be older than
	 * what the registry knows (a prompt answered at the terminal, a parallel tool that ended while another waits), so an event that
	 * moves the state asks for a fresh look, and the look decides from the registry and the hook state together.
	 */
	#onEvent(target: string, event: SpoolEvent): void {
		if (!this.#deps.enabled()) return;
		// an event inside a subagent does not change the main state (the hook state ignores it too): it is no reason for a look
		if (event.agent !== undefined) return;
		const mapped = this.#mapped.get(target);
		if (!mapped) return;
		let entry: Mapped | undefined;
		for (const candidate of mapped.values()) {
			if (this.#isOf(candidate, event)) {
				entry = candidate;
				break;
			}
		}
		if (!entry) {
			// a Claude that neo's tmux server runs and that no look has mapped yet (a session just started: the next look may be 2 minutes
			// away): see #onUnknown for what that may cost.
			const servers = [...mapped.values()].map((m) => m.serverPid);
			const ours =
				servers.length === 0
					? inNeoServer(event.tmux, null)
					: servers.some((pid) => inNeoServer(event.tmux, pid));
			if (ours) this.#onUnknown(target, event.session);
			return;
		}
		// a backlog the hub drained when its link opened (a day-old failure, say) is no news
		if (event.at < entry.staleBefore) return;
		const hook = this.#deps.events?.hookState(target, event.session);
		if (!hook) return;
		// /clear: the same pane now runs another Claude session
		if (entry.claudeSession !== event.session)
			entry.claudeSession = event.session;
		const key = `${target}\u0000${entry.terminalId}`;
		if (hook.status === "ended") {
			// the conversation ended; the pane stays mapped, so the events of the next one (a /clear starts it) find their way here
			this.#last.delete(key);
			this.#deps.notifier.gone(target, entry.terminalId);
			this.#requestRefresh(target);
			return;
		}
		const last = this.#last.get(key);
		if (last?.claudeSession === event.session && last.state === hook.status)
			return;
		this.#requestRefresh(target);
	}
}
