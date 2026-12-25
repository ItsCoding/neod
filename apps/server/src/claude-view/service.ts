import type { TerminalDriver } from "@neo/host";
import { type ClaudeFullField, isServerTarget, NeoError } from "@neo/shared";
import type { BridgeInbox, InboxKey } from "./bridge/inbox.js";
import { MateCache, scanCrew } from "./crew.js";
import { type DeliveryUpdate, DeliveryWatcher } from "./delivery.js";
import { Follower, type FollowerLimits } from "./follower.js";
import type { FullAnswer, ImagePart } from "./full.js";
import type { LaneFollower, LaneMessage } from "./lanes.js";
import type { LiveSession } from "./locate.js";
import { MOD_VERSION } from "./mod/hooks/register.js";
import type { SpoolEvent } from "./plugin/spool.js";
import { probeSession, TERMINAL_ID } from "./probe.js";
import { Roster, resolveRoster } from "./roster.js";
import type { ChatEvents } from "./routed.js";
import type { PaneRef } from "./tmux-scripts.js";
import {
	type HistoryPage,
	MESSAGE_BYTES,
	type ProbeView,
	type SenderStatus,
	type SendView,
	type ViewMessage,
} from "./wire.js";

// The followers of the chat view, shared by viewers: one per (target, neo terminal session), started by the first viewer,
// polled and probed on timers only while somebody watches, disposed a while after the last one left. The limits are fixed
// numbers, not settings.

export interface ServiceLimits {
	/** Followers on the server. */
	maxFollowers: number;
	/** Viewers of one follower. */
	maxViewers: number;
	/** How long a follower outlives its last viewer (a phone that sleeps and comes back finds it warm). */
	idleMs: number;
	/** Between two reads of the transcript while a view is open. */
	pollMs: number;
	/** Between two looks at which Claude session runs in the pane (/clear starts a new one). */
	probeMs: number;
	/** The longest wait between two tries while the machine does not answer. */
	backoffMaxMs: number;
	/** Messages a slow viewer may have waiting; past that its queue is dropped for a fresh snapshot. */
	maxQueued: number;
	/** The wait before the next transcript read after a hook event of the followed session (instead of the next `pollMs` tick). */
	eventPollMs: number;
	/** Between two looks at whether the mods of the watched sessions still poll (presence goes stale without any event). */
	senderMs: number;
	/** Between two looks at the agents, the team and the tasks of a watched session. */
	scanMs: number;
	/** Agent views open at once in one chat view. */
	maxLanes: number;
	/** Viewers of agent views in one chat view, all lanes together. */
	maxLaneViewers: number;
	/**
	 * A saved server is asked less often than a machine: each question is a command on a computer that may be small or far
	 * away. Its hook events bring the next read forward when something happened.
	 */
	server: {
		pollMs: number;
		/** Between two reads while Claude waits for a prompt. */
		idlePollMs: number;
		probeMs: number;
		scanMs: number;
		eventPollMs: number;
	};
}

export const SERVICE_LIMITS: ServiceLimits = {
	maxFollowers: 6,
	maxViewers: 8,
	idleMs: 30_000,
	pollMs: 750,
	probeMs: 2_000,
	backoffMaxMs: 10_000,
	maxQueued: 200,
	eventPollMs: 100,
	senderMs: 2_000,
	scanMs: 3_000,
	maxLanes: 4,
	maxLaneViewers: 8,
	server: {
		pollMs: 3_000,
		idlePollMs: 10_000,
		probeMs: 10_000,
		scanMs: 15_000,
		eventPollMs: 500,
	},
};

export interface Timers {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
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

export interface ClaudeViewDeps {
	driver: () => Pick<TerminalDriver, "runScript" | "readClaudeTranscript">;
	timers?: Timers;
	limits?: Partial<ServiceLimits>;
	follower?: Partial<FollowerLimits>;
	/** The clock (ms) of the delivery watches; `Date.now` by default. */
	now?: () => number;
	/** One cached look per machine that answers every tab's probe; by default over the same driver. */
	roster?: Roster;
	/** The hook events (the neo plugin): a follower holds its machine's link and gets its events. */
	events?: ChatEvents;
	/** The bridge's inbox: which sessions have a mod, and what the owner sent into them. Absent: no sending. */
	bridge?: Pick<
		BridgeInbox,
		"sends" | "loaded" | "presence" | "onChange" | "supersede"
	>;
}

/** Room in a `sends` message for what is not the sends: the type, the session id, the framing. */
const SENDS_ENVELOPE_BYTES = 1024;

/**
 * The sends of a session as one message that fits a frame. A kept list is at most 20 messages, but a preview is up to 2,000
 * characters and an output 8,000, and JSON may blow control characters up sixfold: so the outputs shrink first, then the
 * previews, then the oldest settled messages go.
 */
export function fitSends(sessionId: string, sends: SendView[]): ViewMessage {
	const limit = MESSAGE_BYTES - SENDS_ENVELOPE_BYTES;
	const size = (list: SendView[]) => Buffer.byteLength(JSON.stringify(list));
	let list = sends;
	for (const keep of [
		{ output: 8_000, preview: 2_000 },
		{ output: 1_000, preview: 2_000 },
		{ output: 0, preview: 500 },
		{ output: 0, preview: 100 },
	]) {
		list = sends.map((send) => {
			const { output, ...rest } = send;
			return {
				...rest,
				preview: send.preview.slice(0, keep.preview),
				...(send.cut || send.preview.length > keep.preview
					? { cut: true as const }
					: {}),
				...(output !== undefined && keep.output > 0
					? { output: output.slice(0, keep.output) }
					: {}),
			};
		});
		if (size(list) <= limit) return { type: "sends", sessionId, sends: list };
	}
	// still too big: the newest messages are the ones the owner waits for
	while (list.length > 1 && size(list) > limit) list = list.slice(1);
	return { type: "sends", sessionId, sends: list };
}

export interface ViewHandle {
	/** What is waiting for this viewer, oldest first; the first message of a handle is the snapshot. */
	drain(): ViewMessage[];
	/** Called when `drain` has something. Returns the way to stop. */
	onChange(callback: () => void): () => void;
	close(): void;
	readonly sessionId: string | null;
}

/** What one viewer of an agent view gets: the lane's snapshot first, then what the lane says; a closed lane says why last. */
export interface LaneHandle {
	drain(): LaneMessage[];
	onChange(callback: () => void): () => void;
	close(): void;
}

interface LaneViewer {
	queue: LaneMessage[];
	overflowed: boolean;
	callbacks: Set<() => void>;
	closed: boolean;
}

interface Viewer {
	queue: ViewMessage[];
	/** The queue ran over: the next drain answers one fresh snapshot instead. */
	overflowed: boolean;
	callbacks: Set<() => void>;
	closed: boolean;
}

interface Entry {
	key: string;
	target: string;
	terminalId: string;
	/** What was typed into the pane and has not shown in the transcript yet. */
	watcher: DeliveryWatcher;
	watches: Map<string, (update: DeliveryUpdate) => void>;
	/** Stops the follower's event and switch listeners. */
	offFollower: () => void;
	follower: Follower;
	started: Promise<void>;
	viewers: Set<Viewer>;
	/** `brought`: the read was pulled forward by an event and is due soon; more events do not move it. */
	poll: { handle: unknown; delay: number; brought?: true } | null;
	probe: { handle: unknown; delay: number } | null;
	scan: { handle: unknown; delay: number } | null;
	/** The viewers of each open agent view, by lane id. */
	laneViewers: Map<string, Set<LaneViewer>>;
	/** Lanes that are being opened: they count against the limit before they are in `laneViewers`. */
	lanesOpening: number;
	dispose: unknown;
	off: () => void;
	/** Gives the machine's event link back and stops listening to it. */
	offEvents: () => void;
	/** A history call is running: a second one waits for the owner's next click instead of queueing on the follower. */
	paging: boolean;
}

const TOO_MANY = "Too many chat views are open. Close one and try again.";

export class ClaudeViewService {
	#deps: ClaudeViewDeps;
	#timers: Timers;
	#limits: ServiceLimits;
	#entries = new Map<string, Entry>();
	#roster: Roster;
	#stopped = false;
	#offBridge: () => void = () => {};
	/** The timer that notices a mod that stopped polling. */
	#senderTimer: unknown = undefined;
	#activity = new Set<(target: string, terminalId: string) => void>();
	/** A tmux route is wired: a session whose mod does not poll is sent to by typing into its pane. */
	#tmuxWired = false;

	constructor(deps: ClaudeViewDeps) {
		this.#deps = deps;
		this.#timers = deps.timers ?? realTimers;
		this.#limits = { ...SERVICE_LIMITS, ...deps.limits };
		this.#roster =
			deps.roster ?? new Roster({ run: () => this.#driver().runScript });
		this.#offBridge =
			deps.bridge?.onChange((key) => this.#onSends(key)) ?? (() => {});
	}

	/** The app wires the tmux route once it exists (the route needs this service). */
	enableTmuxRoute(): void {
		this.#tmuxWired = true;
	}

	/** How a message gets into this Claude session: the mod's presence, else the tmux route when one is wired. */
	#senderOf(target: string, sessionId: string): SenderStatus {
		const bridge = this.#deps.bridge;
		if (!bridge) return { kind: "none" };
		const key: InboxKey = { target, claudeSession: sessionId.toLowerCase() };
		if (!bridge.loaded(key))
			return this.#tmuxWired ? { kind: "tmux" } : { kind: "none" };
		const presence = bridge.presence(key);
		return {
			kind: "mod",
			paused: presence?.paused ?? false,
			...(presence?.modVersion ? { modVersion: presence.modVersion } : {}),
			...(presence?.modVersion !== MOD_VERSION
				? { outdated: true as const }
				: {}),
		};
	}

	/** The `sends` message of a session, or null when it has none. */
	#sendsOf(target: string, sessionId: string | null): ViewMessage | null {
		const bridge = this.#deps.bridge;
		if (!bridge || !sessionId) return null;
		const sends = bridge.sends({
			target,
			claudeSession: sessionId.toLowerCase(),
		});
		return sends.length > 0 ? fitSends(sessionId, sends) : null;
	}

	/** The inbox changed for a session: its viewers get the new status (if it differs) and the sends. */
	#onSends(key: InboxKey): void {
		for (const entry of this.#entries.values()) {
			if (entry.target !== key.target || entry.viewers.size === 0) continue;
			const session = entry.follower.sessionId;
			if (session?.toLowerCase() !== key.claudeSession) continue;
			entry.follower.refreshStatus();
			const message = this.#sendsOf(entry.target, session);
			if (message)
				for (const viewer of entry.viewers) this.#deliver(viewer, message);
		}
	}

	/** A mod that stopped polling raises no event: while somebody watches, the presence is looked at every `senderMs`. */
	#armSender(): void {
		if (this.#senderTimer !== undefined || this.#stopped || !this.#deps.bridge)
			return;
		this.#senderTimer = this.#timers.setTimeout(() => {
			this.#senderTimer = undefined;
			let watched = false;
			for (const entry of this.#entries.values()) {
				if (entry.viewers.size === 0) continue;
				watched = true;
				entry.follower.refreshStatus();
			}
			if (watched) this.#armSender();
		}, this.#limits.senderMs);
	}

	get followers(): number {
		return this.#entries.size;
	}

	/** The driver's target: the host has none. */
	#driverTarget(target: string): string | undefined {
		return target === "host" ? undefined : target;
	}

	#driver() {
		const driver = this.#deps.driver();
		const { runScript, readClaudeTranscript } = driver;
		if (!runScript || !readClaudeTranscript)
			throw new NeoError(
				"UNAVAILABLE",
				"The chat view is not available on this host",
			);
		return {
			runScript: runScript.bind(driver),
			readClaudeTranscript: readClaudeTranscript.bind(driver),
		};
	}

	#create(target: string, terminalId: string, key: string): Entry {
		const driver = this.#driver();
		const machine = this.#driverTarget(target);
		const events = this.#deps.events;
		// what the machine said about teammate files of this view, by size and mtime: unchanged files are not read again
		const mates = new MateCache();
		const follower = new Follower(
			{
				probe: (prefer) =>
					probeSession(driver.runScript, machine, terminalId, prefer),
				scan: (transcript, hint) =>
					scanCrew(driver.runScript, machine, transcript, {
						since: hint.since,
						cache: mates,
					}),
				read: (options) =>
					driver.readClaudeTranscript({
						...(machine !== undefined ? { target: machine } : {}),
						...options,
					}),
				...(events
					? { hook: (id: string) => events.hookState(target, id) }
					: {}),
				...(this.#deps.bridge
					? {
							sender: (id: string) => this.#senderOf(target, id),
							left: (id: string) =>
								this.#deps.bridge?.supersede({
									target,
									claudeSession: id.toLowerCase(),
								}),
						}
					: {}),
			},
			{ maxLanes: this.#limits.maxLanes, ...this.#deps.follower },
		);
		const entry: Entry = {
			key,
			target,
			terminalId,
			watcher: new DeliveryWatcher(this.#deps.now ?? Date.now),
			watches: new Map(),
			offFollower: () => {},
			follower,
			started: follower.start(),
			viewers: new Set(),
			poll: null,
			probe: null,
			scan: null,
			laneViewers: new Map(),
			lanesOpening: 0,
			dispose: undefined,
			off: () => {},
			offEvents: () => {},
			paging: false,
		};
		entry.off = follower.onMessage((message) => {
			for (const viewer of entry.viewers) this.#deliver(viewer, message);
			if (message.type === "status" || message.type === "snapshot")
				this.#activityOf(entry);
		});
		const offTranscript = follower.onEvents((sessionId, events) =>
			this.#settle(entry, entry.watcher.events(sessionId, events)),
		);
		// before the follower tells the sender the old session left: a /clear is confirmed by the switch, not superseded
		const offSwitch = follower.onSwitch((from, to) => {
			if (from !== null) this.#settle(entry, entry.watcher.switched(from, to));
			this.#activityOf(entry);
		});
		entry.offFollower = () => {
			offTranscript();
			offSwitch();
		};
		if (events) {
			// the link of the machine lives as long as a follower of it does, its idle time included
			const release = events.acquire(target);
			const unsubscribe = events.subscribe(target, (event) =>
				this.#onEvent(entry, event),
			);
			entry.offEvents = () => {
				unsubscribe();
				release();
			};
		}
		return entry;
	}

	/** The updates of delivery watches go to whoever asked, once each. */
	#settle(entry: Entry, updates: DeliveryUpdate[]): void {
		for (const update of updates) {
			const callback = entry.watches.get(update.sendId);
			entry.watches.delete(update.sendId);
			try {
				callback?.(update);
			} catch {
				// the watcher's owner never stops the view
			}
		}
	}

	#activityOf(entry: Entry): void {
		for (const listener of [...this.#activity]) {
			try {
				listener(entry.target, entry.terminalId);
			} catch {
				// a listener never stops the view
			}
		}
	}

	/** An event of the machine: the follower folds it in; one of its own session also brings the next transcript read forward. */
	#onEvent(entry: Entry, event: SpoolEvent): void {
		entry.follower.hookEvent(event).catch(() => {
			// a follower reports its failures through its status
		});
		if (event.session === entry.follower.sessionId) this.#readSoon(entry);
	}

	/**
	 * Pull the next read forward, never push it out: a read that is already due soon stays where it is (events closer together
	 * than eventPollMs would otherwise keep postponing it for as long as Claude works), and a failing read keeps its backoff
	 * (an event is no sign that the machine answers).
	 */
	#readSoon(entry: Entry): void {
		if (entry.viewers.size === 0 || this.#stopped || !entry.poll) return;
		if (entry.poll.brought || entry.follower.pollFailing) return;
		this.#timers.clearTimeout(entry.poll.handle);
		const { eventPollMs } = isServerTarget(entry.target)
			? this.#limits.server
			: this.#limits;
		this.#arm(entry, "poll", undefined, eventPollMs);
	}

	#deliver(viewer: Viewer, message: ViewMessage): void {
		if (viewer.closed || viewer.overflowed) return;
		if (viewer.queue.length >= this.#limits.maxQueued) {
			viewer.queue = [];
			viewer.overflowed = true;
		} else viewer.queue.push(message);
		for (const callback of [...viewer.callbacks]) {
			try {
				callback();
			} catch {
				// a listener that throws does not stop the service
			}
		}
	}

	async open(target: string, terminalId: string): Promise<ViewHandle> {
		if (!TERMINAL_ID.test(terminalId))
			throw new NeoError("INVALID", "Not a terminal session id");
		const key = `${target}\u0000${terminalId}`;
		let entry = this.#entries.get(key);
		if (!entry) {
			if (this.#entries.size >= this.#limits.maxFollowers) {
				// a follower in its idle period (nobody watches, it only waits for a quick return) makes room: the oldest goes
				for (const idle of this.#entries.values())
					if (idle.viewers.size === 0) {
						this.#remove(idle);
						break;
					}
			}
			if (this.#entries.size >= this.#limits.maxFollowers)
				throw new NeoError("CONFLICT", TOO_MANY);
			entry = this.#create(target, terminalId, key);
			this.#entries.set(key, entry);
		}
		if (entry.viewers.size >= this.#limits.maxViewers)
			throw new NeoError("CONFLICT", TOO_MANY);
		const joined = entry;
		// a viewer counts from now on, so a second open does not start a second follower and the timers do not stop
		const viewer: Viewer = {
			queue: [],
			overflowed: false,
			callbacks: new Set(),
			closed: false,
		};
		joined.viewers.add(viewer);
		if (joined.dispose !== undefined) {
			this.#timers.clearTimeout(joined.dispose);
			joined.dispose = undefined;
		}
		const handle: ViewHandle = {
			drain: () => {
				if (viewer.closed) return [];
				if (viewer.overflowed) {
					viewer.overflowed = false;
					viewer.queue = [];
					const sends = this.#sendsOf(joined.target, joined.follower.sessionId);
					return [joined.follower.snapshot(), ...(sends ? [sends] : [])];
				}
				return viewer.queue.splice(0);
			},
			onChange: (callback) => {
				viewer.callbacks.add(callback);
				return () => viewer.callbacks.delete(callback);
			},
			close: () => this.#close(joined, viewer),
			get sessionId() {
				return joined.follower.sessionId;
			},
		};
		try {
			await joined.started;
		} catch (error) {
			this.#close(joined, viewer);
			throw error;
		}
		if (viewer.closed || this.#stopped) return handle;
		// the snapshot is the viewer's first message; everything the follower says from here on queues behind it
		const sends = this.#sendsOf(joined.target, joined.follower.sessionId);
		viewer.queue = [joined.follower.snapshot(), ...(sends ? [sends] : [])];
		this.#schedule(joined);
		this.#armSender();
		return handle;
	}

	/**
	 * Follows one agent's transcript for a viewer of the open chat view; the lane ends with its last viewer or with the watch. The
	 * first message of the handle is the lane's snapshot.
	 */
	async openLane(
		target: string,
		terminalId: string,
		sessionId: string,
		agentId: string,
	): Promise<LaneHandle> {
		if (!TERMINAL_ID.test(terminalId))
			throw new NeoError("INVALID", "Not a terminal session id");
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		if (!entry || entry.viewers.size === 0)
			throw new NeoError("NOT_FOUND", "Open the chat view first");
		let count = entry.lanesOpening;
		for (const set of entry.laneViewers.values()) count += set.size;
		if (count >= this.#limits.maxLaneViewers)
			throw new NeoError("CONFLICT", "Too many agent views are open");
		entry.lanesOpening += 1;
		let lane: LaneFollower;
		try {
			lane = await entry.follower.openLane(sessionId, agentId);
		} finally {
			entry.lanesOpening -= 1;
		}
		// the watch may have closed while the lane read its first window
		if (entry.viewers.size === 0 || this.#stopped || lane.closed)
			throw new NeoError("CONFLICT", "The conversation changed");
		const viewer: LaneViewer = {
			queue: [lane.snapshot()],
			overflowed: false,
			callbacks: new Set(),
			closed: false,
		};
		let set = entry.laneViewers.get(agentId);
		if (!set) {
			set = new Set();
			entry.laneViewers.set(agentId, set);
		}
		set.add(viewer);
		const leave = () => {
			const mine = entry.laneViewers.get(agentId);
			if (!mine?.delete(viewer)) return false;
			if (mine.size === 0) entry.laneViewers.delete(agentId);
			return mine.size === 0;
		};
		const stop = lane.onMessage((message) => {
			if (viewer.closed || viewer.overflowed) return;
			if (viewer.queue.length >= this.#limits.maxQueued) {
				viewer.queue = [];
				viewer.overflowed = true;
			} else viewer.queue.push(message);
			if (message.type === "lane-closed") leave();
			for (const callback of [...viewer.callbacks]) {
				try {
					callback();
				} catch {
					// a listener that throws does not stop the service
				}
			}
		});
		return {
			drain: () => {
				if (viewer.closed) return [];
				if (viewer.overflowed) {
					viewer.overflowed = false;
					viewer.queue = [];
					return [this.#laneAnswer(lane)];
				}
				return viewer.queue.splice(0);
			},
			onChange: (callback) => {
				viewer.callbacks.add(callback);
				return () => viewer.callbacks.delete(callback);
			},
			close: () => {
				if (viewer.closed) return;
				viewer.closed = true;
				viewer.callbacks.clear();
				viewer.queue = [];
				stop();
				if (leave()) entry.follower.closeLane(agentId);
			},
		};
	}

	/** A viewer that fell behind gets the lane as it is now: a snapshot, or the end when the lane is closed. */
	#laneAnswer(lane: LaneFollower): LaneMessage {
		return lane.closed
			? {
					type: "lane-closed",
					sessionId: lane.sessionId,
					agentId: lane.agentId,
					reason: lane.closeReason ?? "gone",
				}
			: lane.snapshot();
	}

	#close(entry: Entry, viewer: Viewer): void {
		if (viewer.closed) return;
		viewer.closed = true;
		viewer.callbacks.clear();
		viewer.queue = [];
		entry.viewers.delete(viewer);
		if (entry.viewers.size > 0 || this.#stopped) return;
		// without a watch nobody keeps the agent views fresh: they end with it
		entry.laneViewers.clear();
		entry.follower.closeLanes("watch-closed");
		// nobody reads the transcript any more: what was typed cannot be confirmed
		this.#settle(entry, entry.watcher.clear());
		this.#cancelLoops(entry);
		entry.dispose = this.#timers.setTimeout(() => {
			if (entry.viewers.size === 0) this.#remove(entry);
		}, this.#limits.idleMs);
	}

	#remove(entry: Entry): void {
		this.#cancelLoops(entry);
		if (entry.dispose !== undefined) this.#timers.clearTimeout(entry.dispose);
		entry.dispose = undefined;
		entry.off();
		entry.offFollower();
		entry.offEvents();
		this.#settle(entry, entry.watcher.clear());
		if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
	}

	#cancelLoops(entry: Entry): void {
		if (entry.poll) this.#timers.clearTimeout(entry.poll.handle);
		if (entry.probe) this.#timers.clearTimeout(entry.probe.handle);
		if (entry.scan) this.#timers.clearTimeout(entry.scan.handle);
		entry.poll = null;
		entry.probe = null;
		entry.scan = null;
	}

	/** The next delay of a loop: the base interval, doubled after a failure up to the cap. */
	#delay(previous: number | undefined, base: number, failing: boolean): number {
		if (!failing) return base;
		return Math.min(
			Math.max(previous ?? base, base) * 2,
			Math.max(this.#limits.backoffMaxMs, base),
		);
	}

	#schedule(entry: Entry): void {
		this.#loop(entry, "poll");
		this.#loop(entry, "probe");
		this.#loop(entry, "scan");
	}

	#loop(entry: Entry, kind: "poll" | "probe" | "scan"): void {
		if (entry.viewers.size === 0 || this.#stopped) return;
		if (entry[kind]) return;
		this.#arm(entry, kind, undefined);
	}

	/** The base interval of a loop of this view. */
	#interval(entry: Entry, kind: "poll" | "probe" | "scan"): number {
		if (!isServerTarget(entry.target))
			return {
				poll: this.#limits.pollMs,
				probe: this.#limits.probeMs,
				scan: this.#limits.scanMs,
			}[kind];
		const { pollMs, idlePollMs, probeMs, scanMs } = this.#limits.server;
		if (kind === "probe") return probeMs;
		if (kind === "scan") return scanMs;
		return entry.follower.status.state === "idle" ? idlePollMs : pollMs;
	}

	/** One timer of a loop; `delay` forces a wait (a poll brought forward by an event) instead of the base interval. */
	#arm(
		entry: Entry,
		kind: "poll" | "probe" | "scan",
		previous: number | undefined,
		delay?: number,
	): void {
		if (entry.viewers.size === 0 || this.#stopped) {
			entry[kind] = null;
			return;
		}
		const base = this.#interval(entry, kind);
		const failing = {
			poll: entry.follower.pollFailing,
			probe: entry.follower.probeFailing,
			scan: entry.follower.scanFailing,
		}[kind];
		const wait = delay ?? this.#delay(previous, base, failing);
		const handle = this.#timers.setTimeout(async () => {
			if (entry[kind]?.handle !== handle) return;
			try {
				if (kind === "poll") {
					await entry.follower.pollOnce();
					this.#settle(entry, entry.watcher.tick());
				} else if (kind === "probe") await entry.follower.probeOnce();
				else await entry.follower.scanOnce();
			} catch {
				// a follower reports its failures through its status
			}
			// a poll brought forward while this one ran has its own timer
			if (entry[kind]?.handle !== handle) return;
			this.#arm(entry, kind, wait);
		}, wait);
		entry[kind] =
			kind === "poll" && delay !== undefined
				? { handle, delay: wait, brought: true }
				: { handle, delay: wait };
	}

	/** The roster of the machines: one cached look per machine (the notifier polls with it too). */
	get roster(): Roster {
		return this.#roster;
	}

	/** Whether somebody has the chat view of this terminal session open right now. */
	watched(target: string, terminalId: string): boolean {
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		return entry !== undefined && entry.viewers.size > 0;
	}

	/**
	 * Is Claude Code running in this terminal session, and in what state. A followed session answers from its follower (which
	 * probes anyway, no ssh); otherwise from the machine's roster, one look shared by every tab and cached for 10 s.
	 */
	async probe(target: string, terminalId: string): Promise<ProbeView> {
		if (!TERMINAL_ID.test(terminalId))
			throw new NeoError("INVALID", "Not a terminal session id");
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		if (entry && entry.viewers.size > 0) {
			const { state } = entry.follower.status;
			return {
				present: state !== "none" && state !== "unreachable",
				state,
			};
		}
		try {
			const resolved = resolveRoster(
				await this.#roster.get(target),
				terminalId,
			);
			return resolved.ok
				? { present: true, state: resolved.session.status }
				: { present: false, state: "none" };
		} catch {
			return { present: false, state: "unreachable" };
		}
	}

	/**
	 * The Claude session id that runs in this terminal session, lower case: the open follower's, else one look over ssh. Null when
	 * none runs or the machine does not answer. The sender routes a message by it; it is never taken from a client.
	 */
	async claudeSessionOf(
		target: string,
		terminalId: string,
	): Promise<string | null> {
		if (!TERMINAL_ID.test(terminalId)) return null;
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		if (entry && entry.viewers.size > 0) {
			const open = entry.follower.sessionId;
			return open ? open.toLowerCase() : null;
		}
		try {
			const driver = this.#driver();
			const resolved = await probeSession(
				driver.runScript,
				this.#driverTarget(target),
				terminalId,
			);
			return resolved.ok ? resolved.session.sessionId.toLowerCase() : null;
		} catch {
			return null;
		}
	}

	/** The Claude process of an open view's pane as the last probe saw it; null without an open view or while none runs. */
	live(target: string, terminalId: string): LiveSession | null {
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		return entry && entry.viewers.size > 0 ? entry.follower.live : null;
	}

	/**
	 * The pane (and its tmux server) the followed Claude ran in at the last probe: every key neo types goes to this pane, never to
	 * the session's active one. Null without an open view, while no Claude runs, or when the machine did not name the pane.
	 */
	pane(target: string, terminalId: string): PaneRef | null {
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		return entry && entry.viewers.size > 0 ? entry.follower.pane : null;
	}

	/**
	 * Watches the transcript of the open view for the text that was typed into the pane (the delivery of a tmux message). `onUpdate`
	 * is called once: delivered, or unconfirmed after 15 s, when the view closes or when the session changes. The returned function
	 * takes the watch back without an update (the text was never submitted). Nothing here sends anything.
	 */
	watchDelivery(
		target: string,
		terminalId: string,
		watch: { sendId: string; text: string },
		onUpdate: (update: DeliveryUpdate) => void,
	): () => void {
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		const sessionId = entry?.follower.sessionId;
		if (!entry || entry.viewers.size === 0 || !sessionId)
			throw new NeoError("NOT_FOUND", "Open the chat view first");
		entry.watches.set(watch.sendId, onUpdate);
		this.#settle(entry, entry.watcher.add({ ...watch, sessionId }));
		// a saved server is read rarely: what was just typed there is looked for at once
		if (isServerTarget(target)) this.#readSoon(entry);
		return () => {
			entry.watches.delete(watch.sendId);
			entry.watcher.cancel(watch.sendId);
		};
	}

	/** After a status message or a session switch of any follower (the tmux worker retries a held message on it). */
	onActivity(
		listener: (target: string, terminalId: string) => void,
	): () => void {
		this.#activity.add(listener);
		return () => this.#activity.delete(listener);
	}

	/** A page of older items of the open view's session. */
	history(
		target: string,
		terminalId: string,
		sessionId: string,
		cursor: string,
	): Promise<HistoryPage> {
		if (!TERMINAL_ID.test(terminalId))
			return Promise.reject(
				new NeoError("INVALID", "Not a terminal session id"),
			);
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		if (!entry)
			return Promise.reject(
				new NeoError("NOT_FOUND", "Open the chat view first"),
			);
		if (entry.paging)
			return Promise.reject(
				new NeoError("CONFLICT", "Older messages are already loading"),
			);
		entry.paging = true;
		return entry.follower.history(sessionId, cursor).finally(() => {
			entry.paging = false;
		});
	}

	/** The entry of an open view, for the reads that need its follower. */
	#openEntry(target: string, terminalId: string): Entry {
		if (!TERMINAL_ID.test(terminalId))
			throw new NeoError("INVALID", "Not a terminal session id");
		const entry = this.#entries.get(`${target}\u0000${terminalId}`);
		if (!entry) throw new NeoError("NOT_FOUND", "Open the chat view first");
		return entry;
	}

	/** The whole text, patch or saved output of one item of the open view (see `Follower.full`). */
	async full(
		target: string,
		terminalId: string,
		sessionId: string,
		src: number,
		itemId: string,
		field: ClaudeFullField,
	): Promise<FullAnswer> {
		return this.#openEntry(target, terminalId).follower.full(
			sessionId,
			src,
			itemId,
			field,
		);
	}

	/** One part of one image of an item of the open view (see `Follower.image`). */
	async image(
		target: string,
		terminalId: string,
		sessionId: string,
		src: number,
		itemId: string,
		index: number,
		part: number,
	): Promise<ImagePart> {
		return this.#openEntry(target, terminalId).follower.image(
			sessionId,
			src,
			itemId,
			index,
			part,
		);
	}

	/** Shutdown: every timer and follower goes. */
	stop(): void {
		this.#stopped = true;
		this.#offBridge();
		if (this.#senderTimer !== undefined)
			this.#timers.clearTimeout(this.#senderTimer);
		this.#senderTimer = undefined;
		for (const entry of [...this.#entries.values()]) {
			for (const viewer of entry.viewers) {
				viewer.closed = true;
				viewer.callbacks.clear();
			}
			entry.viewers.clear();
			this.#remove(entry);
		}
	}
}
