import { randomInt } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	SOCKET_PATH,
	SOCKET_PATH_MAX,
	type TerminalDriver,
	type Tunnel,
} from "@neo/host";
import {
	CHECK_SCRIPT,
	type EventSocket,
	listenEvents,
	PREP_APPROVE_SCRIPT,
	PREP_BRIDGE_SCRIPT,
	PREP_SCRIPT,
	parseLinkLine,
	parsePrep,
	SPOOL_SCRIPT,
	spoolLines,
} from "./events-socket.js";
import { judgePlugin, parsePluginStatus, STATUS_SCRIPT } from "./install.js";
import { BUNDLE } from "./plugin/bundle.gen.js";
import {
	type HookLiveState,
	parseSpoolLine,
	reduceHookState,
	type SpoolEvent,
} from "./plugin/spool.js";
import { STATE_DIR } from "./remote-paths.js";
import type { Timers } from "./service.js";

// What the machines' Claude Code hooks tell neo: one link per watched machine, open only while somebody holds it. The link
// is a unix socket that neo listens on plus an `ssh -N -R` forward that makes the machine's `events.sock` lead to it; the
// hook script already prefers that socket and falls back to the spool file, which the hub drains over the same ssh. Events
// fold into a hook state per Claude session (spool.ts). Nothing here throws out of a timer: a failing script keeps the
// spool as the transport and tries again on the next tick.

export type EventTransport = "socket" | "spool" | "off";

export interface EventLimits {
	/** Between two spool drains without a confirmed socket. */
	spoolMs: number;
	/** Between two spool drains while the socket is confirmed (what a hook wrote while the forward was down). */
	spoolSocketMs: number;
	/** Between two spool drains while only a background hold (the push loop) keeps the link: nobody is looking at a chat. */
	spoolBackgroundMs: number;
	/** After a nack (an event above the rate: the hook spools it) the spool is drained this soon, whatever the transport. */
	nackDrainMs: number;
	/** The waits before each ping check of a new link. */
	checkMs: readonly number[];
	/** The waits before the next try after a forward ended or could not open; the last one repeats. */
	reconnectMs: readonly number[];
	/** Hook states per machine. */
	maxSessions: number;
	/** Claude session ids heard from, per machine. */
	maxSeen: number;
	/** Between two ping checks once the first ones are done (a link that said socket must keep proving it). */
	recheckMs: number;
	/** Events taken from a socket per second and link; the rest are dropped (a spool backlog is not limited). */
	eventsPerSecond: number;
	/** Between two ping checks on a machine that has no perl for the hook's socket path (the spool carries its events). */
	missingToolMs: number;
	/** Between two looks at whether the plugin on the machine is still neo's installed one. */
	verifyMs: number;
	/** Events held until the first look has answered. */
	maxPending: number;
}

export const EVENT_LIMITS: EventLimits = {
	spoolMs: 2_000,
	spoolSocketMs: 30_000,
	spoolBackgroundMs: 15_000,
	nackDrainMs: 1_500,
	checkMs: [500, 1_500, 3_000],
	reconnectMs: [1_000, 2_000, 5_000, 10_000, 30_000],
	maxSessions: 256,
	maxSeen: 1_024,
	recheckMs: 30_000,
	missingToolMs: 30 * 60_000,
	eventsPerSecond: 50,
	verifyMs: 60_000,
	maxPending: 256,
};

/**
 * A second socket that the link of a machine forwards next to the events socket: the machine's `<name>.sock` leads to
 * `localSocket` on neo: the mod's bridge and the decision hook's approve socket.
 */
export interface ExtraForward {
	name: "bridge" | "approve";
	localSocket: string;
}

export interface EventHubDeps {
	driver: () => Pick<TerminalDriver, "runScript" | "openReverseTunnel">;
	/** A private folder for neo's sockets; made (mode 0700) under /tmp with mkdtemp on the first link when missing. */
	socketDir?: string;
	timers?: Timers;
	limits?: Partial<EventLimits>;
	/** The ping nonce, 16 of [a-z0-9]; default crypto. */
	random?: () => string;
	/** Milliseconds, for the event rate; default Date.now. */
	now?: () => number;
	/**
	 * The extra sockets to forward for a target, asked each time its link opens (after the events forward is up). A failing
	 * extra forward never changes the link's transport, which stays the events forward's.
	 */
	forwards?: (target: string) => Promise<ExtraForward[]>;
	/**
	 * Whether the plugin on this target is neo's installed one (its files are checked before its events are
	 * trusted). Default: the status script over the driver, judged against the bundle. A throw means "could not tell".
	 */
	verify?: (target: string) => Promise<boolean>;
	/**
	 * For targets that take no forward (saved ssh servers, `server-listener.ts`): a program on the target that owns the events
	 * socket there and passes its lines over its own ssh. It takes the forward's place; `onLine`'s answer is what the hook is
	 * told. It resolves once it listens and rejects when it may not or cannot run.
	 */
	listen?: (
		target: string,
		onLine: (line: string) => boolean,
	) => Promise<Tunnel>;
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

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const randomNonce = () =>
	Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(
		"",
	);

interface Held {
	state: HookLiveState;
	/** The newest event time applied for the session (unix seconds on the machine). */
	at: number;
}

interface ExtraState {
	tunnel: Tunnel | null;
	/** Failed opens or exits in a row: the wait before the next try grows with it. */
	failures: number;
	timer: unknown;
}

interface Link {
	target: string;
	refs: number;
	/** How many of the holds are for a chat that somebody watches (the rest are background holds: the push loop). */
	watchers: number;
	/** Grows whenever a try's forward and listener are torn down: what an extra forward's open or timer finds out. */
	round: number;
	extras: Map<string, ExtraState>;
	/** Grows whenever the link is closed: what an old open or timer finds out after an await. */
	gen: number;
	transport: EventTransport;
	tunnel: Tunnel | null;
	socket: EventSocket | null;
	nonces: Set<string>;
	/** Ping checks in a row that did not come through while the link said `socket`. */
	misses: number;
	failures: number;
	timers: {
		check: unknown;
		reopen: unknown;
		spool: unknown;
		verify: unknown;
		nack: unknown;
	};
	spooling: boolean;
	/** Whether the plugin on the machine is neo's installed one: null until the first look has answered. */
	trusted: boolean | null;
	/** Events that came before the first look answered, oldest first. */
	pending: SpoolEvent[];
	/** The generation of the look in flight, or null. */
	verifying: number | null;
	/** A look was asked for while one was in flight. */
	reverify: boolean;
	/** The rate of socket events: tokens left and when they were counted. */
	bucket: { tokens: number; at: number };
	held: Map<string, Held>;
	seen: Set<string>;
	listeners: Set<(event: SpoolEvent) => void>;
}

export class EventHub {
	#deps: EventHubDeps;
	#timers: Timers;
	#limits: EventLimits;
	#random: () => string;
	#links = new Map<string, Link>();
	#socketDir: Promise<string> | undefined;
	#madeSocketDir = false;
	#counter = 0;
	#stopped = false;

	constructor(deps: EventHubDeps) {
		this.#deps = deps;
		this.#timers = deps.timers ?? realTimers;
		this.#limits = { ...EVENT_LIMITS, ...deps.limits };
		this.#random = deps.random ?? randomNonce;
	}

	#link(target: string): Link {
		let link = this.#links.get(target);
		if (!link) {
			link = {
				target,
				refs: 0,
				watchers: 0,
				round: 0,
				extras: new Map(),
				gen: 0,
				transport: "off",
				tunnel: null,
				socket: null,
				nonces: new Set(),
				misses: 0,
				failures: 0,
				timers: {
					check: null,
					reopen: null,
					spool: null,
					verify: null,
					nack: null,
				},
				spooling: false,
				trusted: null,
				pending: [],
				verifying: null,
				reverify: false,
				bucket: { tokens: -1, at: 0 },
				held: new Map(),
				seen: new Set(),
				listeners: new Set(),
			};
			this.#links.set(target, link);
		}
		return link;
	}

	/**
	 * Holds the link of a target ("host" or a machine name) open; the last release closes it. A `background` hold (the push loop)
	 * keeps the link for events nobody is waiting for: while only such holds exist, a machine whose events go by file is read every
	 * `spoolBackgroundMs`, not every `spoolMs`; a hold for a chat that is open brings the fast drain back at once.
	 */
	acquire(target: string, options: { background?: boolean } = {}): () => void {
		const link = this.#link(target);
		const watching = options.background !== true;
		link.refs += 1;
		if (watching) link.watchers += 1;
		if (link.refs === 1 && !this.#stopped) this.#start(link);
		else if (watching && link.watchers === 1 && !this.#stopped)
			this.#armSpool(link, link.gen);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			link.refs -= 1;
			if (watching) link.watchers -= 1;
			if (link.refs === 0) this.#close(link);
		};
	}

	/** Called for every accepted event of the target, after the hub's state was updated. */
	subscribe(target: string, listener: (event: SpoolEvent) => void): () => void {
		const link = this.#link(target);
		link.listeners.add(listener);
		return () => {
			link.listeners.delete(listener);
		};
	}

	hookState(target: string, sessionId: string): HookLiveState | undefined {
		return this.#links.get(target)?.held.get(sessionId)?.state;
	}

	/** Claude sessions this hub heard from since it started (for "not loaded"). */
	seen(target: string): ReadonlySet<string> {
		return this.#links.get(target)?.seen ?? new Set();
	}

	/**
	 * The target is another computer now (a saved server reached another way): nothing it told counts any more, and a link
	 * that is held starts over.
	 */
	forget(target: string): void {
		const link = this.#links.get(target);
		if (!link) return;
		link.held.clear();
		link.seen.clear();
		link.trusted = null;
		link.pending = [];
		if (link.refs === 0 || this.#stopped) return;
		this.#close(link);
		this.#start(link);
	}

	/** The plugin on this target was installed, removed or changed: look again at once. */
	invalidate(target: string): void {
		const link = this.#links.get(target);
		if (!link || link.refs === 0 || this.#stopped) return;
		void this.#verify(link, link.gen);
	}

	/** Whether the plugin on the machine is neo's installed one (what the decision hook needs); null until the first look. */
	pluginTrusted(target: string): boolean | null {
		return this.#links.get(target)?.trusted ?? null;
	}

	transport(target: string): EventTransport {
		return this.#links.get(target)?.transport ?? "off";
	}

	/**
	 * A link that waits for its next try makes it now, with the short waits again (switched on, or a session began).
	 * `keepPauses`: the one try only, the waits stay as long as they were. False when no try was waiting.
	 */
	retry(target: string, { keepPauses = false } = {}): boolean {
		const link = this.#links.get(target);
		if (!link || link.refs === 0 || this.#stopped) return false;
		if (link.timers.reopen === null) return false;
		this.#timers.clearTimeout(link.timers.reopen);
		link.timers.reopen = null;
		if (!keepPauses) link.failures = 0;
		void this.#open(link, link.gen);
		return true;
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		for (const link of this.#links.values()) {
			link.refs = 0;
			link.watchers = 0;
			this.#close(link);
		}
		const made = this.#madeSocketDir ? this.#socketDir : undefined;
		this.#socketDir = undefined;
		const dir = await made?.catch(() => undefined);
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}

	// ---- the link ------------------------------------------------------------------------------------------------------

	#machine(link: Link): string | undefined {
		return link.target === "host" ? undefined : link.target;
	}

	#setTransport(link: Link, transport: EventTransport): void {
		if (link.transport === transport) return;
		link.transport = transport;
		// the next drain is due by the new transport's interval
		if (link.timers.spool !== null && transport !== "off")
			this.#armSpool(link, link.gen);
	}

	#start(link: Link): void {
		const gen = link.gen;
		this.#setTransport(link, "spool");
		link.trusted = null;
		link.pending = [];
		void this.#verify(link, gen);
		void this.#spoolTick(link, gen);
		void this.#open(link, gen);
	}

	#close(link: Link): void {
		link.gen += 1;
		this.#teardown(link);
		for (const key of ["check", "reopen", "spool", "verify", "nack"] as const) {
			if (link.timers[key] !== null)
				this.#timers.clearTimeout(link.timers[key]);
			link.timers[key] = null;
		}
		link.failures = 0;
		link.transport = "off";
		link.pending = [];
	}

	/** Closes the forward and the listener of the current try; timers are the caller's. */
	#teardown(link: Link): void {
		link.round += 1;
		for (const extra of link.extras.values()) {
			if (extra.timer !== null) this.#timers.clearTimeout(extra.timer);
			try {
				extra.tunnel?.close();
			} catch {
				// ending a forward that is gone
			}
		}
		link.extras.clear();
		const { tunnel, socket } = link;
		link.tunnel = null;
		link.socket = null;
		link.nonces.clear();
		link.misses = 0;
		if (link.timers.check !== null)
			this.#timers.clearTimeout(link.timers.check);
		link.timers.check = null;
		try {
			tunnel?.close();
		} catch {
			// ending a forward that is gone
		}
		void socket?.close().catch(() => {});
	}

	/** One folder for all links, made once (two links opening together must not make two). */
	#ensureSocketDir(): Promise<string> {
		if (!this.#socketDir) {
			const given = this.#deps.socketDir;
			this.#madeSocketDir = given === undefined;
			this.#socketDir =
				given !== undefined
					? mkdir(given, { recursive: true, mode: 0o700 }).then(() => given)
					: mkdtemp("/tmp/cv-");
			// a failure is not remembered: the next link tries again
			this.#socketDir.catch(() => {
				this.#socketDir = undefined;
			});
		}
		return this.#socketDir;
	}

	/** The link of a target with a listener of its own: no forward, no other socket, no bridge and no approvals. */
	async #openListener(
		link: Link,
		gen: number,
		listen: NonNullable<EventHubDeps["listen"]>,
	): Promise<void> {
		let tunnel: Tunnel;
		try {
			tunnel = await listen(link.target, (line) =>
				this.#onLine(link, gen, line),
			);
		} catch {
			return this.#fail(link, gen);
		}
		if (link.gen !== gen || link.refs === 0 || this.#stopped) {
			tunnel.close();
			return;
		}
		link.tunnel = tunnel;
		tunnel.onExit(() => {
			if (link.gen === gen && link.tunnel === tunnel) this.#fail(link, gen);
		});
		this.#armCheck(link, gen, 0);
		// what the hooks spooled while nothing listened, and whether the plugin there is still neod's
		this.#drainSoon(link, gen);
		void this.#verify(link, gen);
	}

	async #open(link: Link, gen: number): Promise<void> {
		const live = () => link.gen === gen && link.refs > 0 && !this.#stopped;
		const retry = () => this.#fail(link, gen);
		if (this.#deps.listen)
			return this.#openListener(link, gen, this.#deps.listen);
		let driver: ReturnType<EventHubDeps["driver"]>;
		try {
			driver = this.#deps.driver();
		} catch {
			return;
		}
		// no forwarding in this driver: the spool is the only transport and nothing is listening
		if (!driver.openReverseTunnel) return;
		let home: string;
		try {
			const prep = await driver.runScript?.({
				...this.#driverTarget(link),
				script: PREP_SCRIPT,
				timeoutMs: 10_000,
			});
			const parsed = parsePrep(prep?.stdout ?? "");
			if (!live()) return;
			if (!parsed) return retry();
			home = parsed.home;
		} catch {
			return retry();
		}
		const remoteSocket = `${home}/${STATE_DIR}/events.sock`;
		if (
			!SOCKET_PATH.test(remoteSocket) ||
			remoteSocket.length > SOCKET_PATH_MAX
		)
			return; // a home that cannot be a socket path never will be: the spool carries the events
		let socket: EventSocket;
		try {
			const dir = await this.#ensureSocketDir();
			if (!live()) return;
			const path = join(dir, `${++this.#counter}.sock`);
			socket = await listenEvents(path, (line) =>
				this.#onLine(link, gen, line),
			);
		} catch {
			return retry();
		}
		if (!live()) {
			void socket.close().catch(() => {});
			return;
		}
		link.socket = socket;
		let tunnel: Tunnel;
		try {
			tunnel = await driver.openReverseTunnel({
				target: link.target,
				remoteSocket,
				localSocket: socket.path,
			});
		} catch {
			return retry();
		}
		if (!live()) {
			tunnel.close();
			return;
		}
		link.tunnel = tunnel;
		tunnel.onExit(() => {
			if (link.gen !== gen || link.tunnel !== tunnel) return;
			retry();
		});
		this.#armCheck(link, gen, 0);
		void this.#openExtras(link, gen, link.round, home, driver);
	}

	/** The extra sockets of the machine, forwarded beside the events socket. Nothing in here changes the link's transport. */
	async #openExtras(
		link: Link,
		gen: number,
		round: number,
		home: string,
		driver: ReturnType<EventHubDeps["driver"]>,
	): Promise<void> {
		if (!this.#deps.forwards) return;
		const live = () =>
			link.gen === gen &&
			link.round === round &&
			link.refs > 0 &&
			!this.#stopped;
		let list: ExtraForward[];
		try {
			list = await this.#deps.forwards(link.target);
		} catch {
			return;
		}
		if (!live()) return;
		for (const forward of list) {
			link.extras.set(forward.name, {
				tunnel: null,
				failures: 0,
				timer: null,
			});
			void this.#openExtra(link, gen, round, home, driver, forward);
		}
	}

	async #openExtra(
		link: Link,
		gen: number,
		round: number,
		home: string,
		driver: ReturnType<EventHubDeps["driver"]>,
		forward: ExtraForward,
	): Promise<void> {
		const live = () =>
			link.gen === gen &&
			link.round === round &&
			link.refs > 0 &&
			!this.#stopped;
		const state = link.extras.get(forward.name);
		if (!state || !driver.openReverseTunnel) return;
		const remoteSocket = `${home}/${STATE_DIR}/${forward.name}.sock`;
		if (
			!SOCKET_PATH.test(remoteSocket) ||
			remoteSocket.length > SOCKET_PATH_MAX
		)
			return;
		let tunnel: Tunnel;
		try {
			tunnel = await driver.openReverseTunnel({
				target: link.target,
				remoteSocket,
				localSocket: forward.localSocket,
			});
		} catch {
			if (live()) this.#reopenExtra(link, gen, round, home, driver, forward);
			return;
		}
		if (!live() || link.extras.get(forward.name) !== state) {
			tunnel.close();
			return;
		}
		state.tunnel = tunnel;
		tunnel.onExit(() => {
			if (!live() || state.tunnel !== tunnel) return;
			state.tunnel = null;
			this.#reopenExtra(link, gen, round, home, driver, forward);
		});
	}

	/** After the wait, a prep that clears a stale socket of this forward only (the events socket may be live), then the open. */
	#reopenExtra(
		link: Link,
		gen: number,
		round: number,
		home: string,
		driver: ReturnType<EventHubDeps["driver"]>,
		forward: ExtraForward,
	): void {
		const state = link.extras.get(forward.name);
		if (!state) return;
		const list = this.#limits.reconnectMs;
		const delay = list[Math.min(state.failures, list.length - 1)] ?? 30_000;
		state.failures += 1;
		if (state.timer !== null) this.#timers.clearTimeout(state.timer);
		state.timer = this.#timers.setTimeout(async () => {
			state.timer = null;
			const live = () =>
				link.gen === gen &&
				link.round === round &&
				link.refs > 0 &&
				!this.#stopped &&
				link.extras.get(forward.name) === state;
			if (!live()) return;
			try {
				await driver.runScript?.({
					...this.#driverTarget(link),
					script:
						forward.name === "approve"
							? PREP_APPROVE_SCRIPT
							: PREP_BRIDGE_SCRIPT,
					timeoutMs: 10_000,
				});
			} catch {
				// the open below fails the same way and is tried again
			}
			if (!live()) return;
			void this.#openExtra(link, gen, round, home, driver, forward);
		}, delay);
	}

	#driverTarget(link: Link): { target?: string } {
		const machine = this.#machine(link);
		return machine !== undefined ? { target: machine } : {};
	}

	#armReopen(link: Link, gen: number): void {
		const list = this.#limits.reconnectMs;
		const delay = list[Math.min(link.failures, list.length - 1)] ?? 30_000;
		link.failures += 1;
		if (link.timers.reopen !== null)
			this.#timers.clearTimeout(link.timers.reopen);
		link.timers.reopen = this.#timers.setTimeout(() => {
			link.timers.reopen = null;
			if (link.gen !== gen || link.refs === 0 || this.#stopped) return;
			void this.#open(link, gen);
		}, delay);
	}

	/** A forward that ended, could not open, or stopped carrying: spool meanwhile, reopen with a growing wait. */
	#fail(link: Link, gen: number): void {
		if (link.gen !== gen || link.refs === 0 || this.#stopped) return;
		this.#teardown(link);
		this.#setTransport(link, "spool");
		this.#armReopen(link, gen);
	}

	/**
	 * The ping checks: the machine itself writes a ping into its `events.sock` and neo must answer `ok` to it, so a ping that
	 * came through proves the whole path. The first checks come soon after the forward opened; after them one every
	 * `recheckMs`, for as long as the link lives: a link that said `socket` and then stops answering (a half-open connection,
	 * neo's listener gone) falls back to the spool and reopens, and a link that said `spool` because the forward came up late
	 * says `socket` as soon as a ping comes through.
	 */
	#armCheck(link: Link, gen: number, index: number, after?: number): void {
		// The checks belong to the forward they were armed for: when it is torn down, the chain ends with it, even a check
		// that is still out on the ssh (the next forward arms its own).
		const tunnel = link.tunnel;
		const delay =
			after ?? this.#limits.checkMs[index] ?? this.#limits.recheckMs;
		if (link.timers.check !== null)
			this.#timers.clearTimeout(link.timers.check);
		link.timers.check = this.#timers.setTimeout(async () => {
			link.timers.check = null;
			if (link.gen !== gen || link.refs === 0 || link.tunnel !== tunnel) return;
			const nonce = this.#random();
			link.nonces.add(nonce);
			let code: number | null = null;
			try {
				const result = await this.#deps.driver().runScript?.({
					...this.#driverTarget(link),
					script: CHECK_SCRIPT,
					args: [nonce],
					timeoutMs: 10_000,
				});
				code = result?.code ?? null;
			} catch {
				// a check that fails is the same as a ping that never comes
			}
			if (link.gen !== gen || link.tunnel !== tunnel) return;
			const answered = !link.nonces.has(nonce);
			link.nonces.delete(nonce);
			if (answered) {
				link.misses = 0;
				// a ping that came through ends the quick checks; the slow ones go on
				this.#armCheck(
					link,
					gen,
					Math.max(index + 1, this.#limits.checkMs.length),
				);
				return;
			}
			// no perl for the hook's socket path: the spool carries this machine's events, so look again only rarely
			if (code === 4) {
				this.#armCheck(link, gen, index + 1, this.#limits.missingToolMs);
				return;
			}
			if (link.transport === "socket") {
				// one miss is one ssh that failed; two in a row are a link that stopped carrying
				link.misses += 1;
				if (link.misses >= 2) {
					this.#fail(link, gen);
					return;
				}
				this.#armCheck(link, gen, 1);
				return;
			}
			this.#armCheck(link, gen, index + 1);
		}, delay);
	}

	#armSpool(link: Link, gen: number): void {
		if (link.timers.spool !== null)
			this.#timers.clearTimeout(link.timers.spool);
		const wait =
			link.transport === "socket"
				? this.#limits.spoolSocketMs
				: link.watchers > 0
					? this.#limits.spoolMs
					: this.#limits.spoolBackgroundMs;
		link.timers.spool = this.#timers.setTimeout(async () => {
			link.timers.spool = null;
			void this.#spoolTick(link, gen);
		}, wait);
	}

	/** One drain, then the next one is armed by the transport of that moment. */
	async #spoolTick(link: Link, gen: number): Promise<void> {
		if (link.gen !== gen || link.refs === 0 || this.#stopped) return;
		await this.#drain(link, gen);
		if (link.gen !== gen || link.refs === 0 || this.#stopped) return;
		if (link.timers.spool === null) this.#armSpool(link, gen);
	}

	async #drain(link: Link, gen: number): Promise<void> {
		if (link.spooling) return;
		link.spooling = true;
		try {
			const result = await this.#deps.driver().runScript?.({
				...this.#driverTarget(link),
				script: SPOOL_SCRIPT,
				timeoutMs: 20_000,
			});
			if (link.gen !== gen) return;
			for (const line of spoolLines(result?.stdout ?? "")) {
				const event = parseSpoolLine(line);
				if (event) this.#apply(link, event);
			}
		} catch {
			// the next tick tries again
		} finally {
			link.spooling = false;
		}
	}

	/**
	 * What the listener answers: `true` is `ok` (taken), `false` is `no` and the hook spools the line. A line above the rate
	 * is not taken, so a burst is delayed, not lost. Lines that are garbage, or of a machine whose plugin is not neo's
	 * installed one (dropped in #apply, the spool would only carry them to the same drop), are acknowledged.
	 */
	#onLine(link: Link, gen: number, line: string): boolean {
		if (link.gen !== gen) return false;
		const parsed = parseLinkLine(line);
		if (!parsed) return true;
		if (parsed.kind === "ping") {
			if (!link.nonces.has(parsed.nonce)) return true;
			link.nonces.delete(parsed.nonce);
			link.failures = 0;
			link.misses = 0;
			this.#setTransport(link, "socket");
			return true;
		}
		if (!this.#takeToken(link)) {
			this.#drainSoon(link, gen);
			return false;
		}
		this.#apply(link, parsed.event);
		return true;
	}

	/**
	 * A nacked event is in the machine's spool a moment later, and the regular drain of a socket link is 30 s away: one drain
	 * soon after the first nack of a burst. A burst gets one drain, not one per event.
	 */
	#drainSoon(link: Link, gen: number): void {
		if (link.timers.nack !== null) return;
		link.timers.nack = this.#timers.setTimeout(() => {
			link.timers.nack = null;
			if (link.gen !== gen || link.refs === 0 || this.#stopped) return;
			// a drain is running and may have read the spool before the hook wrote the nacked line: look again after it
			if (link.spooling) return this.#drainSoon(link, gen);
			void this.#drain(link, gen);
		}, this.#limits.nackDrainMs);
	}

	/** At most `eventsPerSecond` events a second from the socket: a burst from a process of the login user cannot run away with the hub. */
	#takeToken(link: Link): boolean {
		const now = (this.#deps.now ?? Date.now)();
		const cap = this.#limits.eventsPerSecond;
		const bucket = link.bucket;
		if (bucket.tokens < 0) {
			bucket.tokens = cap;
			bucket.at = now;
		}
		bucket.tokens = Math.min(
			cap,
			bucket.tokens + ((now - bucket.at) / 1_000) * cap,
		);
		bucket.at = now;
		if (bucket.tokens < 1) return false;
		bucket.tokens -= 1;
		return true;
	}

	// ---- trust ---------------------------------------------------------------------------------------------------------

	async #verify(link: Link, gen: number): Promise<void> {
		if (link.verifying === gen) {
			link.reverify = true;
			return;
		}
		link.verifying = gen;
		let answer: boolean | null = null;
		try {
			answer = await (this.#deps.verify ?? this.#verifyDefault.bind(this))(
				link.target,
			);
		} catch {
			// could not tell: the last answer stands, and a link that never had one keeps holding
		} finally {
			if (link.verifying === gen) link.verifying = null;
		}
		if (link.gen !== gen || link.refs === 0 || this.#stopped) return;
		if (answer !== null) this.#trust(link, answer);
		if (link.reverify) {
			link.reverify = false;
			await this.#verify(link, gen);
			return;
		}
		if (link.timers.verify !== null)
			this.#timers.clearTimeout(link.timers.verify);
		link.timers.verify = this.#timers.setTimeout(() => {
			link.timers.verify = null;
			void this.#verify(link, gen);
		}, this.#limits.verifyMs);
	}

	async #verifyDefault(target: string): Promise<boolean> {
		const result = await this.#deps.driver().runScript?.({
			...(target === "host" ? {} : { target }),
			script: STATUS_SCRIPT,
			timeoutMs: 20_000,
		});
		if (!result) return false;
		return (
			judgePlugin(parsePluginStatus(result.stdout), BUNDLE, new Set()).state ===
			"installed"
		);
	}

	#trust(link: Link, trusted: boolean): void {
		link.trusted = trusted;
		const pending = link.pending.splice(0);
		if (!trusted) {
			// what a modified or removed plugin told must not steer the view any more
			link.held.clear();
			link.seen.clear();
			return;
		}
		for (const event of pending) this.#applyTrusted(link, event);
	}

	/** Events count only while the plugin on the machine is neo's installed one; before the first look they wait. */
	#apply(link: Link, event: SpoolEvent): void {
		if (link.trusted === true) {
			this.#applyTrusted(link, event);
			return;
		}
		if (link.trusted === false) return;
		link.pending.push(event);
		while (link.pending.length > this.#limits.maxPending) link.pending.shift();
	}

	#applyTrusted(link: Link, event: SpoolEvent): void {
		link.seen.delete(event.session);
		link.seen.add(event.session);
		while (link.seen.size > this.#limits.maxSeen) {
			const oldest = link.seen.values().next().value;
			if (oldest === undefined) break;
			link.seen.delete(oldest);
		}
		const previous = link.held.get(event.session);
		// a drain can deliver lines written while the socket was down after newer ones came by the socket
		if (previous && event.at < previous.at) return;
		const state = reduceHookState(previous?.state, event);
		link.held.delete(event.session);
		link.held.set(event.session, { state, at: event.at });
		while (link.held.size > this.#limits.maxSessions) {
			const oldest = link.held.keys().next().value;
			if (oldest === undefined) break;
			link.held.delete(oldest);
		}
		for (const listener of [...link.listeners]) {
			try {
				listener(event);
			} catch {
				// a listener that throws does not stop the hub
			}
		}
	}
}
