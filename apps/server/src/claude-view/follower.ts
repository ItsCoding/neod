import {
	CLAUDE_SUBAGENT_PATH,
	CLAUDE_TOOL_RESULT_PATH,
	CLAUDE_TRANSCRIPT_PATH,
	type ClaudeReadResult,
} from "@neo/host";
import { CLAUDE_AGENT_ID, type ClaudeFullField, NeoError } from "@neo/shared";
import { type CrewScan, scopeCrew } from "./crew.js";
import { CrewTracker, EMPTY_CREW } from "./crew-state.js";
import {
	extractFull,
	extractImage,
	extractSaved,
	FULL_TEXT_BYTES,
	type FullAnswer,
	fitAnswer,
	type ImagePart,
} from "./full.js";
import { type LaneCloseReason, LaneFollower } from "./lanes.js";
import type { LiveSession } from "./locate.js";
import {
	MODEL_LIMITS,
	type ModelLimits,
	type Patch,
	SessionModel,
	sizeOf,
	type ThreadItem,
} from "./model.js";
import { MAX_LINE, parseLine, stripAnsi } from "./parse.js";
import {
	combineStatus,
	type HookLiveState,
	inNeoServer,
	type SpoolEvent,
} from "./plugin/spool.js";
import { type Resolved, siblingTranscript, transcriptOf } from "./probe.js";
import { createOffsetSplitter, dropPartialFirstLine } from "./tail.js";
import type { PaneRef } from "./tmux-scripts.js";
import { splitPatches, TranscriptTail } from "./transcript-tail.js";
import type { ViewEvent } from "./types.js";
import { newerThanTested } from "./versions.js";
import {
	type HistoryPage,
	type LiveStatus,
	MESSAGE_BYTES,
	type SenderStatus,
	type SnapshotMessage,
	type ViewMessage,
} from "./wire.js";

// One follower per watched (target, terminal session): it knows which Claude session runs in the pane, keeps the newest
// window of that session's transcript folded into a SessionModel, polls what was appended and hands out a snapshot, patches
// and older history pages. All its I/O goes through FollowerIo (a probe and a byte-range read), so it is tested without a
// machine; the service (service.ts) owns the timers.

export interface FollowerIo {
	/** Which Claude session runs in the pane (`prefer`: the pane followed so far); throws when the machine cannot be reached. */
	probe(prefer?: string): Promise<Resolved>;
	/** The agents, team and tasks of the followed session (the crew script); absent: no crew view. Throws when the machine cannot be reached. */
	scan?(transcript: string, hint: { since: number }): Promise<CrewScan>;
	/** A byte range of the transcript (home-relative path); null when the file does not exist yet. */
	read(options: {
		path: string;
		from: number;
		maxBytes: number;
		fromEnd?: boolean;
	}): Promise<ClaudeReadResult | null>;
	/** What the plugin's hook events say about a Claude session (the event hub's state); absent without the plugin. */
	hook?(sessionId: string): HookLiveState | undefined;
	/** Whether a mod sends into a Claude session; absent without the bridge. */
	sender?(sessionId: string): SenderStatus;
	/** The follower moved on from this Claude session (`/clear`, a resume): what waited for it can no longer be delivered. */
	left?(sessionId: string): void;
	/** The clock in milliseconds; `Date.now` by default. */
	now?(): number;
}

export interface FollowerLimits {
	/** The first read of a transcript: only its last this many bytes. */
	initialWindowBytes: number;
	/** The most bytes of one poll read (a poll repeats while a read came back full). */
	readChunkBytes: number;
	/** The bytes of one page read back from the file. */
	historyWindowBytes: number;
	/** The most items of a snapshot. */
	snapshotItems: number;
	/** The most items of a history page. */
	pageItems: number;
	/** The most JSON bytes of one message. */
	messageBytes: number;
	/** Agent views open at once in one follower. */
	maxLanes: number;
	model: ModelLimits;
}

export const FOLLOWER_LIMITS: FollowerLimits = {
	initialWindowBytes: 4 * 1024 * 1024,
	readChunkBytes: 1024 * 1024,
	historyWindowBytes: 1024 * 1024,
	snapshotItems: 200,
	pageItems: 200,
	messageBytes: MESSAGE_BYTES,
	maxLanes: 4,
	model: MODEL_LIMITS,
};

/** Room in a message for what is not items: the envelope, the status, the cursor. */
const ENVELOPE_BYTES = 4096;
interface Session {
	id: string;
	path: string;
	tail: TranscriptTail;
}

/**
 * The path of an agent's transcript, built from the followed transcript and an id the last scan listed: a subagent's own file
 * below the session folder, or a teammate's own session file in the project folder. Null unless the reader would accept it.
 */
function lanePath(
	main: string,
	sessionId: string,
	scan: CrewScan,
	laneId: string,
): string | null {
	const [, , project = ""] = main.split("/");
	if (scan.agents.some((a) => a.agentId === laneId)) {
		const path = `.claude/projects/${project}/${sessionId}/subagents/agent-${laneId}.jsonl`;
		return CLAUDE_SUBAGENT_PATH.test(path) ? path : null;
	}
	if (scan.mates.some((m) => m.sessionId === laneId)) {
		const path = `.claude/projects/${project}/${laneId}.jsonl`;
		return CLAUDE_TRANSCRIPT_PATH.test(path) ? path : null;
	}
	return null;
}

interface RegistryFacts {
	state: Exclude<LiveStatus["state"], "unreachable">;
	waitingFor?: string;
	version?: string;
	/** The registry entry's cwd and last update: the folder a switch by event looks for the new transcript in. */
	cwd?: string;
	updatedAt?: number;
	/** When this Claude process started (ms, or seconds): an event from before it is not about it. */
	startedAt?: number;
	ambiguous: boolean;
}

/** The registry writes milliseconds (above 1e12) or seconds; the events carry seconds. */
const toSeconds = (value: number) => (value > 1e12 ? value / 1000 : value);

/** Session ids a hook event ended (by `/clear`, or by a switch): a probe never moves the view back to one of them. */
const MAX_ENDED = 16;
/** The least time between two switches that events make (ms). */
const SWITCH_MIN_MS = 1_000;
/** A registry update this long after a switch counts as written after it. */
const REGISTRY_SWITCH_SLACK_MS = 5_000;

export class Follower {
	#io: FollowerIo;
	#limits: FollowerLimits;
	#listeners = new Set<(message: ViewMessage) => void>();
	#chain: Promise<unknown> = Promise.resolve();
	#session: Session | null = null;
	#following = false;
	#registry: RegistryFacts = {
		state: "unknown",
		ambiguous: false,
	};
	#probeFailing = false;
	#pollFailing = false;
	#scanFailing = false;
	#sentStatus = "";
	/** The unread-line count the viewers last heard (a snapshot or a status message). */
	#sentSkipped = 0;
	/** Folds the crew scan, the probe's other panes and the hook events of the followed session; replaced with the session. */
	#tracker: CrewTracker | null = null;
	#lastScan: CrewScan | null = null;
	#sentCrew = "";
	#lanes = new Map<string, LaneFollower>();
	#paneId: string | null = null;
	#serverPid: number | null = null;
	/** Ids a hook event ended, with the time (ms) and how: a `/clear`, or a switch to another session. */
	#ended = new Map<string, { at: number; by: "clear" | "switch" }>();
	/** The `at` (seconds) of the newest SessionStart this follower switched on. */
	#switchedAt = 0;
	/** When (neo's clock, ms) an event last switched this follower: a person starts one session a second at most, a flood of made-up ids is one switch (the next probe follows the registry anyway). */
	#switchedAtMs = Number.NEGATIVE_INFINITY;
	/** A probe for a `/clear` is queued: more of them while it waits add nothing. */
	#clearProbeQueued = false;
	#eventListeners = new Set<(sessionId: string, events: ViewEvent[]) => void>();
	#switchListeners = new Set<(from: string | null, to: string) => void>();
	/** The session of the last probe that found Claude in the pane; null while none runs. */
	#live: LiveSession | null = null;

	constructor(io: FollowerIo, limits: Partial<FollowerLimits> = {}) {
		this.#io = io;
		this.#limits = { ...FOLLOWER_LIMITS, ...limits };
	}

	get sessionId(): string | null {
		return this.#session?.id ?? null;
	}

	get failing(): boolean {
		return this.#probeFailing || this.#pollFailing;
	}

	get probeFailing(): boolean {
		return this.#probeFailing;
	}

	get pollFailing(): boolean {
		return this.#pollFailing;
	}

	/** The last crew scan could not reach the machine. It never makes the status `unreachable` (the transcript still reads). */
	get scanFailing(): boolean {
		return this.#scanFailing;
	}

	/**
	 * The Claude process of the pane as the last probe saw it, with the session id the thread follows now (a `/clear` or a resume
	 * keeps the process and changes the session). Null while no Claude runs in the pane or before the first probe.
	 */
	get live(): LiveSession | null {
		if (this.#live === null) return null;
		const id = this.#session?.id;
		return id !== undefined && id !== this.#live.sessionId
			? { ...this.#live, sessionId: id }
			: this.#live;
	}

	/** The events of the lines appended to the followed transcript, after each read (not the first window, not history pages). */
	onEvents(
		listener: (sessionId: string, events: ViewEvent[]) => void,
	): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	/** The followed Claude session changed (`from` is null for the first one). Called before the sender is told the old one left. */
	onSwitch(listener: (from: string | null, to: string) => void): () => void {
		this.#switchListeners.add(listener);
		return () => this.#switchListeners.delete(listener);
	}

	/** The tmux pane id of the pane this follower watches, once a probe has seen it. */
	get paneId(): string | null {
		return this.#paneId;
	}

	/** The pane of the followed Claude with its tmux server, as the last probe saw them; null when the machine did not say both. */
	get pane(): PaneRef | null {
		return this.#live !== null &&
			this.#paneId !== null &&
			this.#serverPid !== null
			? { paneId: this.#paneId, serverPid: this.#serverPid }
			: null;
	}

	get status(): LiveStatus {
		const status = this.#statusRaw();
		// nothing can be typed into a pane where no Claude runs or that cannot be reached
		if (
			status.sender.kind === "tmux" &&
			(status.state === "none" || status.state === "unreachable")
		)
			return { ...status, sender: { kind: "none" } };
		return status;
	}

	#statusRaw(): LiveStatus {
		const version = this.#registry.version ?? this.#session?.tail.latestVersion;
		const sessionId = this.#session?.id;
		const base = {
			...(version ? { version } : {}),
			newerThanTested: newerThanTested(version),
			ambiguous: this.#registry.ambiguous,
			sender: (sessionId ? this.#io.sender?.(sessionId) : undefined) ?? {
				kind: "none" as const,
			},
		};
		// unreachable beats none, which beats the merge of the registry's status and the hook events'
		if (this.failing) return { state: "unreachable", ...base };
		if (this.#registry.state === "none") return { state: "none", ...base };
		const merged = combineStatus({
			registry: {
				status: this.#registry.state,
				...(this.#registry.waitingFor
					? { waitingFor: this.#registry.waitingFor }
					: {}),
				...(this.#registry.updatedAt !== undefined
					? { updatedAt: this.#registry.updatedAt }
					: {}),
			},
			hook: sessionId ? this.#io.hook?.(sessionId) : undefined,
			nowSeconds: (this.#io.now ?? Date.now)() / 1000,
		});
		if (merged.status === "ended") return { state: "none", ...base };
		return {
			state: merged.status,
			...(merged.status === "waiting" && merged.waitingFor
				? { waitingFor: merged.waitingFor }
				: {}),
			...(merged.status === "idle" && merged.pausedForBackground
				? { pausedForBackground: true as const }
				: {}),
			...(merged.status === "idle" && merged.failed
				? { failed: merged.failed }
				: {}),
			...base,
		};
	}

	onMessage(listener: (message: ViewMessage) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Calls on one follower never overlap. */
	#run<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#chain.then(work);
		this.#chain = result.catch(() => {});
		return result;
	}

	#emit(message: ViewMessage): void {
		for (const listener of [...this.#listeners]) {
			try {
				listener(message);
			} catch {
				// a listener that throws does not stop the follower
			}
		}
	}

	/** The status again, sent when it differs from the last one sent (the sender's presence changed). */
	refreshStatus(): void {
		this.#publishStatus();
	}

	#publishStatus(): void {
		const status = this.status;
		const json = JSON.stringify(status);
		const skipped = this.#session?.tail.skipped ?? 0;
		const skippedChanged = skipped !== this.#sentSkipped;
		if (json === this.#sentStatus && !skippedChanged) return;
		this.#sentStatus = json;
		this.#sentSkipped = skipped;
		this.#emit({
			type: "status",
			status,
			...(skippedChanged ? { skipped } : {}),
		});
	}

	/** Probes and opens the initial window of the session it names. */
	start(): Promise<void> {
		return this.probeOnce();
	}

	/** A status message on change; a new session id switches (new model, initial window, new snapshot). */
	probeOnce(): Promise<void> {
		return this.#run(() => this.#probe());
	}

	async #probe(): Promise<void> {
		let resolved: Resolved;
		try {
			resolved = await this.#io.probe(this.#paneId ?? undefined);
			this.#probeFailing = false;
		} catch {
			this.#probeFailing = true;
			this.#publishStatus();
			return;
		}
		if (!resolved.ok) {
			// the thread stays, reading stops
			this.#following = false;
			this.#live = null;
			this.#registry = { state: "none", ambiguous: false };
			this.#publishStatus();
			return;
		}
		const live = resolved.session;
		this.#paneId = resolved.paneId;
		this.#serverPid = resolved.serverPid ?? null;
		// a hook event said this session ended (`/clear`), and the registry may still name it: its facts are not the new
		// session's, and the view does not go back. Except when the end was a switch on an event and the registry wrote
		// after it and still names this session: the switch was wrong (an old SessionStart), and the registry is Claude's own.
		const ended = this.#ended.get(live.sessionId);
		if (
			ended &&
			ended.by === "switch" &&
			live.updatedAt !== undefined &&
			toSeconds(live.updatedAt) * 1000 > ended.at + REGISTRY_SWITCH_SLACK_MS
		)
			this.#ended.delete(live.sessionId);
		if (
			this.#ended.has(live.sessionId) &&
			this.#session?.id !== live.sessionId
		) {
			this.#following = this.#session !== null;
			this.#publishStatus();
			return;
		}
		this.#live = live;
		this.#registry = {
			state: live.status,
			ambiguous: resolved.ambiguous,
			cwd: live.cwd,
			// the time the STATUS last changed when the registry says it; its `updatedAt` also moves for a name or a peer change
			...(live.statusUpdatedAt !== undefined || live.updatedAt !== undefined
				? { updatedAt: live.statusUpdatedAt ?? live.updatedAt }
				: {}),
			startedAt: live.startedAt,
			...(live.waitingFor ? { waitingFor: live.waitingFor } : {}),
			...(live.version ? { version: live.version } : {}),
		};
		this.#following = true;
		if (this.#session?.id !== live.sessionId) {
			await this.#open(live.sessionId, resolved.transcript);
			this.#tracker?.probe(live, resolved.others);
			this.#emitSnapshot();
			return;
		}
		this.#tracker?.probe(live, resolved.others);
		this.#publishStatus();
		this.#publishCrew();
	}

	/** `atMs` is the machine's time of the event that ended the session (ms): it is compared with the registry's, never with neo's clock. */
	#markEnded(id: string, by: "clear" | "switch", atMs: number): void {
		this.#ended.delete(id);
		this.#ended.set(id, { at: atMs, by });
		while (this.#ended.size > MAX_ENDED) {
			const oldest = this.#ended.keys().next().value;
			if (oldest === undefined) break;
			this.#ended.delete(oldest);
		}
	}

	/**
	 * A hook event the event hub accepted (its state is already updated). An event of the followed session publishes the
	 * status; `SessionEnd` by `/clear` probes at once; a `SessionStart` of another session in this pane of neo's tmux
	 * switches the thread without waiting for a probe. Anything else is none of this follower's business.
	 */
	hookEvent(event: SpoolEvent): Promise<void> {
		const clears =
			event.event === "SessionEnd" &&
			event.reason === "clear" &&
			!event.agent &&
			event.session === this.#session?.id;
		// one probe for a burst of them: a process of the login user can write as many as it likes
		if (clears && this.#clearProbeQueued) return this.#chain.then(() => {});
		if (clears) this.#clearProbeQueued = true;
		return this.#run(async () => {
			if (clears) this.#clearProbeQueued = false;
			const current = this.#session?.id ?? null;
			this.#crewHook(event);
			if (event.agent) return;
			if (event.session === current) {
				if (event.event === "SessionEnd" && event.reason === "clear") {
					this.#markEnded(event.session, "clear", event.at * 1000);
					await this.#probe();
					return;
				}
				this.#publishStatus();
				return;
			}
			if (event.event !== "SessionStart" || !this.#inThisPane(event)) return;
			// A SessionStart is a switch only when it is newer than this Claude process and than the last switch: the hub
			// drains a backlog when its link starts, and an old line must not move the view.
			if (
				this.#registry.startedAt !== undefined &&
				event.at < Math.floor(toSeconds(this.#registry.startedAt))
			)
				return;
			if (event.at < this.#switchedAt) return;
			const nowMs = (this.#io.now ?? Date.now)();
			if (nowMs - this.#switchedAtMs < SWITCH_MIN_MS) return;
			// the new transcript is looked for where the registry says this pane works; the id is the event's, a UUID
			const cwd = this.#registry.cwd ?? event.cwd ?? "";
			const path =
				transcriptOf(cwd, event.session) ??
				(this.#session
					? siblingTranscript(this.#session.path, cwd, event.session)
					: null);
			if (path === null) return;
			if (current !== null) this.#markEnded(current, "switch", event.at * 1000);
			this.#ended.delete(event.session);
			this.#switchedAt = event.at;
			this.#switchedAtMs = nowMs;
			this.#following = true;
			this.#registry = {
				state: "unknown",
				ambiguous: false,
				...(this.#registry.startedAt !== undefined
					? { startedAt: this.#registry.startedAt }
					: {}),
				...(this.#registry.cwd ? { cwd: this.#registry.cwd } : {}),
				...(this.#registry.version ? { version: this.#registry.version } : {}),
			};
			await this.#open(event.session, path);
			this.#emitSnapshot();
		});
	}

	/** The event came from the pane of this follower, in neo's own tmux server (another tmux can have a pane `%3` too). */
	#inThisPane(event: SpoolEvent): boolean {
		if (this.#paneId === null || event.pane !== this.#paneId) return false;
		return inNeoServer(event.tmux, this.#serverPid);
	}

	#fresh(id: string, path: string): Session {
		return {
			id,
			path,
			tail: new TranscriptTail(
				(options) => this.#io.read(options),
				path,
				"main",
				{
					initialWindowBytes: this.#limits.initialWindowBytes,
					readChunkBytes: this.#limits.readChunkBytes,
					model: this.#limits.model,
				},
				(events) => this.#emitEvents(id, events),
			),
		};
	}

	async #open(id: string, path: string): Promise<void> {
		const previous = this.#session?.id;
		const session = this.#fresh(id, path);
		this.#session = session;
		this.#resetCrew(id);
		if (previous !== id) {
			for (const listener of [...this.#switchListeners]) {
				try {
					listener(previous ?? null, id);
				} catch {
					// a listener never stops the view
				}
			}
		}
		if (previous !== undefined && previous !== id) this.#left(previous);
		try {
			await session.tail.load();
			this.#pollFailing = false;
		} catch {
			this.#pollFailing = true;
		}
	}

	#left(id: string): void {
		try {
			this.#io.left?.(id);
		} catch {
			// the sender's bookkeeping never stops the view
		}
	}

	#emitEvents(sessionId: string, events: ViewEvent[]): void {
		for (const listener of [...this.#eventListeners]) {
			try {
				listener(sessionId, events);
			} catch {
				// a listener never stops the view
			}
		}
	}

	/** Reads what was appended (repeats while a read comes back full); a replaced or shrunk file starts over with a snapshot. */
	pollOnce(): Promise<void> {
		return this.#run(async () => {
			await this.#pollMain();
			await this.#pollLanes();
		});
	}

	/** Each open lane reads on its own: a failing one marks itself and nothing else. */
	async #pollLanes(): Promise<void> {
		for (const lane of [...this.#lanes.values()]) await lane.pollOnce();
	}

	async #pollMain(): Promise<void> {
		{
			const session = this.#session;
			if (!session || !this.#following) return;
			try {
				if (!session.tail.opened) {
					// the file did not exist when the view opened: all of it is new
					const loaded = await session.tail.load(true);
					this.#pollFailing = false;
					if (loaded === null) return this.#publishStatus();
					// a window that starts in the middle of the file has older items the patches cannot say
					if (session.tail.windowStart > 0) this.#emitSnapshot();
					else this.#emitPatches(session, loaded);
					return this.#publishStatus();
				}
				const polled = await session.tail.poll();
				if (polled.replaced) {
					const again = this.#fresh(session.id, session.path);
					this.#session = again;
					this.#resetCrew(session.id);
					await again.tail.load();
					this.#pollFailing = false;
					this.#emitSnapshot();
					return;
				}
				this.#pollFailing = false;
				this.#emitPatches(session, polled.patches);
			} catch {
				this.#pollFailing = true;
			}
			this.#publishStatus();
		}
	}

	/** A new conversation (or a replaced file): the lanes close, the crew starts empty. */
	#resetCrew(id: string): void {
		this.#closeLanes("session-changed");
		this.#tracker = new CrewTracker(id, () => (this.#io.now ?? Date.now)());
		this.#lastScan = null;
		this.#sentCrew = JSON.stringify(EMPTY_CREW);
	}

	#crewHook(event: SpoolEvent): void {
		const tracker = this.#tracker;
		if (!tracker) return;
		const current = this.#session?.id;
		const mate = this.#lastScan?.mates.find(
			(m) => m.sessionId === event.session,
		);
		if (event.session !== current && !mate) return;
		// the hub drains a backlog when its link starts: an event from before this Claude process started is not about it
		if (
			this.#registry.startedAt !== undefined &&
			event.at < Math.floor(toSeconds(this.#registry.startedAt))
		)
			return;
		// a teammate is its own process: its events carry its own session, and not always its name
		tracker.hook(
			mate && !event.teammate ? { ...event, teammate: mate.name } : event,
		);
		this.#publishCrew();
	}

	/** The crew again, sent when it differs from the last one sent. */
	#publishCrew(): void {
		const session = this.#session;
		const tracker = this.#tracker;
		if (!session || !tracker) return;
		const crew = tracker.state();
		const json = JSON.stringify(crew);
		if (json === this.#sentCrew) return;
		this.#sentCrew = json;
		this.#emit({ type: "crew", sessionId: session.id, crew });
	}

	/**
	 * Looks at the agents, team and tasks of the followed session; links the Agent cards to their transcripts (in the thread and
	 * in the open lanes that started them); sends the crew when it changed. A scan that changed nothing sends nothing.
	 */
	scanOnce(): Promise<void> {
		return this.#run(() => this.#scanNow());
	}

	/** The scan itself, for code that already runs in the chain. */
	async #scanNow(): Promise<void> {
		const session = this.#session;
		const tracker = this.#tracker;
		const scan = this.#io.scan;
		if (!session || !tracker || !scan || !this.#following) return;
		let found: CrewScan;
		try {
			// teammate transcripts older than the lead's process are not looked at (a day back when the registry names no start)
			const started = this.#registry.startedAt;
			const since = Math.floor(
				started !== undefined
					? toSeconds(started)
					: (this.#io.now ?? Date.now)() / 1000 - 86_400,
			);
			found = scopeCrew(
				await scan.call(this.#io, session.path, { since }),
				session.id,
			);
			this.#scanFailing = false;
		} catch {
			this.#scanFailing = true;
			return;
		}
		// the conversation changed while the machine answered
		if (this.#session !== session || this.#tracker !== tracker) return;
		if (!found.complete) return;
		tracker.scan(found);
		this.#lastScan = found;
		for (const agent of found.agents) {
			if (!agent.meta) continue;
			this.#emitPatches(
				session,
				session.tail.model.linkSubagent(agent.agentId, agent.meta),
			);
			const parent = agent.meta.parentAgentId;
			if (parent) this.#lanes.get(parent)?.link(agent.agentId, agent.meta);
		}
		this.#publishCrew();
	}

	/**
	 * The lane of an agent the last scan listed: its transcript is followed from here on (the same lane object for a second
	 * open). The path is built here, never taken from the caller.
	 */
	openLane(sessionId: string, agentId: string): Promise<LaneFollower> {
		return this.#run(async () => {
			const session = this.#session;
			if (!session || session.id !== sessionId)
				throw new NeoError("CONFLICT", "The conversation changed");
			if (!CLAUDE_AGENT_ID.test(agentId))
				throw new NeoError("INVALID", "Not an agent id");
			const open = this.#lanes.get(agentId);
			if (open) return open;
			// a follower that is new (the view came back after a long sleep) has not looked yet: look now, not in 3 s
			if (!this.#lastScan) await this.#scanNow();
			if (this.#session !== session)
				throw new NeoError("CONFLICT", "The conversation changed");
			const scan = this.#lastScan;
			const path = scan
				? lanePath(session.path, session.id, scan, agentId)
				: null;
			if (!scan || path === null)
				throw new NeoError("NOT_FOUND", "No such agent");
			if (this.#lanes.size >= this.#limits.maxLanes)
				throw new NeoError("CONFLICT", "Too many agent views are open");
			const lane = new LaneFollower(
				(options) => this.#io.read(options),
				session.id,
				agentId,
				path,
			);
			await lane.open();
			// what the scan knows about agents this lane started is in its model before anybody takes a snapshot
			for (const agent of scan.agents)
				if (agent.meta?.parentAgentId === agentId)
					lane.link(agent.agentId, agent.meta);
			if (this.#session !== session)
				throw new NeoError("CONFLICT", "The conversation changed");
			lane.onMessage((message) => {
				if (message.type === "lane-closed" && this.#lanes.get(agentId) === lane)
					this.#lanes.delete(agentId);
			});
			this.#lanes.set(agentId, lane);
			return lane;
		});
	}

	/** The last viewer of this lane left. */
	closeLane(agentId: string): void {
		this.#lanes.get(agentId)?.close("watch-closed");
		this.#lanes.delete(agentId);
	}

	/** Every lane closes with this reason (the last watch viewer left, the conversation changed). */
	closeLanes(reason: LaneCloseReason): void {
		this.#closeLanes(reason);
	}

	#closeLanes(reason: LaneCloseReason): void {
		const lanes = [...this.#lanes.values()];
		this.#lanes.clear();
		for (const lane of lanes) lane.close(reason);
	}

	#emitPatches(session: Session, patches: Patch[]): void {
		if (patches.length === 0) return;
		const limit = this.#limits.messageBytes - ENVELOPE_BYTES;
		const { batches, dropped } = splitPatches(patches, limit);
		for (const batch of batches)
			this.#emit({ type: "patches", sessionId: session.id, patches: batch });
		// never drop a patch silently: the viewers get the whole state instead
		if (dropped) this.#emitSnapshot();
	}

	#emitSnapshot(): void {
		const snapshot = this.snapshot();
		this.#sentStatus = JSON.stringify(snapshot.status);
		this.#sentSkipped = snapshot.skipped;
		this.#sentCrew = JSON.stringify(snapshot.crew);
		this.#emit(snapshot);
	}

	/** The byte offset up to which the thread in memory is complete: older lines are only in the file. */
	#boundary(session: Session): number {
		const model = session.tail.model;
		const evicted = model.evicted > 0;
		return (evicted ? model.keptFrom : null) ?? session.tail.windowStart;
	}

	#fileCursor(session: Session): string | null {
		const boundary = this.#boundary(session);
		return boundary > 0 ? `f:${boundary}` : null;
	}

	snapshot(): SnapshotMessage {
		const status = this.status;
		const session = this.#session;
		if (!session)
			return {
				type: "snapshot",
				sessionId: null,
				status,
				summary: new SessionModel().summary,
				items: [],
				olderCursor: null,
				skipped: 0,
				crew: EMPTY_CREW,
			};
		const summary = session.tail.model.summary;
		const crew = this.#tracker?.state() ?? EMPTY_CREW;
		const budget =
			this.#limits.messageBytes -
			ENVELOPE_BYTES -
			sizeOf(summary) -
			sizeOf(crew);
		const page = session.tail.model.newest(
			"main",
			this.#limits.snapshotItems,
			Math.max(1, budget),
		);
		const oldest = page.items[0];
		return {
			type: "snapshot",
			sessionId: session.id,
			status,
			summary,
			items: page.items,
			olderCursor:
				page.more && oldest ? `m:${oldest.id}` : this.#fileCursor(session),
			skipped: session.tail.skipped,
			crew,
		};
	}

	/** A read that cannot reach the machine says so in words; the driver's own refusals pass through. */
	async #readOrFail(
		options: Parameters<FollowerIo["read"]>[0],
	): Promise<ClaudeReadResult | null> {
		try {
			return await this.#io.read(options);
		} catch (error) {
			if (error instanceof NeoError) throw error;
			throw new NeoError("UNAVAILABLE", "The machine did not answer");
		}
	}

	/**
	 * The complete transcript line that starts at byte `src` of the followed session's file. `src` is the client's number, so it
	 * is checked: a whole number inside the file, the first byte of a line (the byte before it is a newline), a line that ends
	 * within `MAX_LINE` bytes, in the file the view follows.
	 */
	async #lineAt(session: Session, src: number): Promise<string> {
		if (!Number.isSafeInteger(src) || src < 0)
			throw new NeoError("INVALID", "Not a place in the conversation");
		const gone = () =>
			new NeoError("NOT_FOUND", "That part of the conversation is gone");
		const from = src > 0 ? src - 1 : 0;
		const read = await this.#readOrFail({
			path: session.path,
			from,
			maxBytes: MAX_LINE + 2,
		});
		if (!read) throw gone();
		if (session.tail.ino !== undefined && read.ino !== session.tail.ino)
			throw new NeoError("CONFLICT", "The conversation changed");
		if (src >= read.size)
			throw new NeoError("INVALID", "Not a place in the conversation");
		let bytes = read.bytes;
		if (src > 0) {
			// the byte before must end a line, or `src` is the middle of one
			if (read.start !== from || bytes[0] !== 0x0a) throw gone();
			bytes = bytes.subarray(1);
		}
		const end = bytes.subarray(0, MAX_LINE + 1).indexOf(0x0a);
		if (end < 0) throw gone();
		return bytes.subarray(0, end).toString("utf8");
	}

	/**
	 * The whole text, patch or saved output of one item, read again from its line. The item is named by the byte offset of the
	 * line it came from; everything is checked against the current file (see `#lineAt`).
	 */
	full(
		sessionId: string,
		src: number,
		itemId: string,
		field: ClaudeFullField,
	): Promise<FullAnswer> {
		return this.#run(async () => {
			const session = this.#session;
			if (!session || session.id !== sessionId)
				throw new NeoError("CONFLICT", "The conversation changed");
			const line = await this.#lineAt(session, src);
			const gone = () =>
				new NeoError("NOT_FOUND", "That part of the conversation is gone");
			if (field === "saved") {
				const saved = extractSaved(line, itemId);
				const [, , folder = ""] = session.path.split("/");
				// the folder and the session id of the file are the followed session's own, never the text's
				if (
					!saved ||
					saved.folder !== folder ||
					saved.sessionId.toLowerCase() !== session.id.toLowerCase()
				)
					throw gone();
				const path = `.claude/projects/${folder}/${session.id}/tool-results/${saved.name}`;
				if (!CLAUDE_TOOL_RESULT_PATH.test(path)) throw gone();
				const read = await this.#readOrFail({
					path,
					from: 0,
					maxBytes: FULL_TEXT_BYTES + 8,
				});
				if (!read)
					throw new NeoError(
						"NOT_FOUND",
						"The saved output is not there any more",
					);
				const cutOff = read.size > read.bytes.length;
				// a character cut in half by the read ends as U+FFFD: it goes with the rest that is not shown
				const decoded = read.bytes.toString("utf8");
				const clean = stripAnsi(
					cutOff ? decoded.replace(/\uFFFD$/, "") : decoded,
				);
				return fitAnswer({
					kind: "text",
					text: clean,
					cut: cutOff,
					bytes: read.size,
				});
			}
			const answer = extractFull(line, itemId, field);
			if (!answer) throw gone();
			return fitAnswer(answer);
		});
	}

	/** One part of one image of an item, read again from its line (see `full`). */
	image(
		sessionId: string,
		src: number,
		itemId: string,
		index: number,
		part: number,
	): Promise<ImagePart> {
		return this.#run(async () => {
			const session = this.#session;
			if (!session || session.id !== sessionId)
				throw new NeoError("CONFLICT", "The conversation changed");
			const line = await this.#lineAt(session, src);
			const found = extractImage(line, itemId, index, part);
			if (!found)
				throw new NeoError("NOT_FOUND", "That image is not available");
			return found;
		});
	}

	/** The page of items older than `cursor` (see SnapshotMessage.olderCursor). */
	history(sessionId: string, cursor: string): Promise<HistoryPage> {
		return this.#run(async () => {
			const session = this.#session;
			if (!session || session.id !== sessionId)
				throw new NeoError("CONFLICT", "The conversation changed");
			const memory = /^m:(.+)$/.exec(cursor);
			const file = /^f:(\d{1,15})(?::(\d{1,6}))?$/.exec(cursor);
			if (!memory && !file)
				throw new NeoError("INVALID", "Not a history cursor");
			const budget = this.#limits.messageBytes - ENVELOPE_BYTES;
			if (memory) {
				const page = session.tail.model.before(
					"main",
					memory[1] as string,
					this.#limits.pageItems,
					budget,
				);
				if (page && page.items.length > 0) {
					const oldest = page.items[0] as ThreadItem;
					return {
						sessionId,
						items: page.items,
						cursor: page.more ? `m:${oldest.id}` : this.#fileCursor(session),
						omitted: page.omitted,
					};
				}
				// evicted from memory (or nothing fits): go on in the file
				return this.#filePage(
					session,
					session.tail.model.oldestOffset("main") ?? session.tail.windowStart,
				);
			}
			const [, offset, skip] = file as RegExpExecArray;
			return this.#filePage(session, Number(offset), Number(skip ?? 0));
		});
	}

	/**
	 * The items of the lines before `end` (a line start), newest first within the page budget. `skip` > 0: the line at `end` has
	 * its first `skip` items still unsent (an earlier page could not fit all of that line), and they come first.
	 */
	async #filePage(
		session: Session,
		end: number,
		skip = 0,
	): Promise<HistoryPage> {
		const empty = (cursor: string | null): HistoryPage => ({
			sessionId: session.id,
			items: [],
			cursor,
			omitted: 0,
		});
		if (end <= 0 && skip === 0) return empty(null);
		const checkFile = (ino: string | number | bigint) => {
			if (session.tail.ino !== undefined && ino !== session.tail.ino)
				throw new NeoError("CONFLICT", "The conversation changed");
		};
		let tail: ThreadItem[] = [];
		if (skip > 0) {
			const read = await this.#io.read({
				path: session.path,
				from: end,
				maxBytes: MAX_LINE + 2,
			});
			if (!read) return empty(null);
			checkFile(read.ino);
			const newline = read.bytes.indexOf(10);
			const line = newline < 0 ? read.bytes : read.bytes.subarray(0, newline);
			const lineModel = new SessionModel();
			for (const event of parseLine(line.toString("utf8")).events)
				lineModel.apply(event, end);
			tail = lineModel
				.newest("main", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
				.items.slice(0, skip);
		}
		const maxWindow = MAX_LINE + this.#limits.historyWindowBytes;
		let window = this.#limits.historyWindowBytes;
		let bytes: Buffer = Buffer.alloc(0);
		let first = 0;
		if (end > 0)
			for (;;) {
				const from = Math.max(0, end - window);
				const read = await this.#io.read({
					path: session.path,
					from,
					maxBytes: end - from,
				});
				if (!read) return empty(null);
				checkFile(read.ino);
				const region = read.bytes.subarray(0, end - from);
				if (from === 0) {
					bytes = region;
					first = 0;
					break;
				}
				const dropped = dropPartialFirstLine(region);
				if (dropped.rest.length > 0) {
					bytes = dropped.rest;
					first = from + dropped.dropped;
					break;
				}
				// not a single complete line in the window: it is one very long line, widen the window
				if (window >= maxWindow) return empty(`f:${from}`);
				window = Math.min(window * 2, maxWindow);
			}
		const model = new SessionModel();
		const splitter = createOffsetSplitter(first);
		for (const line of splitter.push(bytes).lines) {
			for (const event of parseLine(line.text).events)
				model.apply(event, line.offset);
		}
		for (const item of tail) model.adopt(item, end);
		const budget = this.#limits.messageBytes - ENVELOPE_BYTES;
		const page = model.newest("main", this.#limits.pageItems, budget);
		let items = page.items;
		if (page.more && items[0]) {
			// never cut inside one line: the next page starts at a line, so the items of the cut line all go there
			const edge = model.offsetOf(items[0].id);
			const kept = items.filter((item) => model.offsetOf(item.id) !== edge);
			if (kept.length === 0 && edge !== undefined) {
				// one line holds the whole page: send its newest items; the cursor says how many older ones of it are left
				const all = model
					.newest("main", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
					.items.filter((item) => model.offsetOf(item.id) === edge);
				const older = all.findIndex(
					(item) => item.id === (items[0] as ThreadItem).id,
				);
				return {
					sessionId: session.id,
					items,
					cursor: older > 0 ? `f:${edge}:${older}` : `f:${edge}`,
					omitted: page.omitted,
				};
			}
			if (kept.length > 0) items = kept;
			const oldest = items[0];
			return {
				sessionId: session.id,
				items,
				cursor: `f:${oldest ? (model.offsetOf(oldest.id) ?? first) : first}`,
				omitted: page.omitted,
			};
		}
		return {
			sessionId: session.id,
			items,
			cursor: first > 0 ? `f:${first}` : null,
			omitted: page.omitted,
		};
	}
}
