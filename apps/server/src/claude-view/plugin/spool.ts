import type { LiveSession } from "../locate.js";
import { sanitizeMessage } from "../pane.js";

// neo's side of the plugin: parse what `hooks/neo-event.sh` appends to the spool, fold it into a per-session live state
// (idle / busy / waiting / ended), and merge that with the registry file's status. Pure; the reading itself is `tail.ts`
// over the same ssh as the transcript. Everything here treats a spool line as untrusted input (the file lives in the
// session user's home, but a corrupt or hostile line must not do anything but be dropped).

export const SPOOL_VERSION = 1;

/** The events the plugin subscribes to (hooks.json) and the reducer understands. */
export const HOOK_EVENTS = [
	"SessionStart",
	"SessionEnd",
	"UserPromptSubmit",
	"PreToolUse",
	"PostToolUse",
	"PostToolUseFailure",
	"PermissionRequest",
	"PermissionDenied",
	"Notification",
	"Stop",
	"StopFailure",
	"Interrupt",
	"SubagentStart",
	"SubagentStop",
	"TaskCreated",
	"TaskCompleted",
	"TeammateIdle",
	"PreCompact",
	"PostCompact",
] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

export interface SpoolEvent {
	event: HookEventName;
	/** Unix seconds on the machine that wrote it. */
	at: number;
	session: string;
	pane?: string;
	tmux?: string;
	cwd?: string;
	transcript?: string;
	source?: string;
	reason?: string;
	trigger?: string;
	/** Set when the event happened inside a subagent / teammate. */
	agent?: string;
	agentType?: string;
	agentTranscript?: string;
	tool?: string;
	toolUse?: string;
	/** Claude Code's permission mode when the event happened (`default`, `acceptEdits`, `plan`, ...). */
	mode?: string;
	durationMs?: number;
	notification?: string;
	/** The API error of a StopFailure (rate_limit, authentication_failed, ...). */
	error?: string;
	background?: number;
	crons?: number;
	/** The teammate a `TeammateIdle` (or an event of a teammate) names; display and matching only, never a path. */
	teammate?: string;
	/** The team of the event. */
	team?: string;
	/** A task's id (never its subject or description). */
	task?: string;
	/** No jq on the machine: only the event name and session id were captured. */
	degraded?: boolean;
}

/** The shapes of the names an event may carry (the same as the crew scan's: a name Claude Code chose is never a path). */
const TEAMMATE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const TEAM_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,32}$/;

const CODE_WORD = /^[a-z_]{1,40}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isEvent = (v: unknown): v is HookEventName =>
	typeof v === "string" && (HOOK_EVENTS as readonly string[]).includes(v);

const text = (v: unknown, max = 300): string | undefined =>
	typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined;
const count = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e9
		? v
		: undefined;

/** One spool line. Null for anything that is not a version-1 record of a known event with a UUID session. */
export function parseSpoolLine(line: string): SpoolEvent | null {
	if (line.length > 8192) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		return null;
	const r = raw as Record<string, unknown>;
	if (r.v !== SPOOL_VERSION) return null;
	if (!isEvent(r.event)) return null;
	if (typeof r.session !== "string" || !UUID.test(r.session)) return null;
	const at =
		typeof r.at === "number" &&
		Number.isInteger(r.at) &&
		r.at >= 0 &&
		r.at < 1e11
			? r.at
			: undefined;
	if (at === undefined) return null;
	const out: SpoolEvent = { event: r.event, at, session: r.session };
	const strings = [
		"pane",
		"tmux",
		"cwd",
		"transcript",
		"agent",
		"agentType",
		"agentTranscript",
		"tool",
		"toolUse",
		"mode",
	] as const;
	for (const key of strings) {
		const v = text(
			r[key],
			key === "transcript" || key === "agentTranscript" || key === "cwd"
				? 1024
				: 200,
		);
		if (v !== undefined) out[key] = v;
	}
	// the words Claude Code defines are code words (the hook sends nothing else); a sentence in one of them is dropped, not shortened
	for (const key of [
		"source",
		"reason",
		"trigger",
		"notification",
		"error",
	] as const) {
		const v = r[key];
		if (typeof v === "string" && CODE_WORD.test(v)) out[key] = v;
	}
	if (typeof r.teammate === "string" && TEAMMATE_NAME.test(r.teammate))
		out.teammate = r.teammate;
	if (typeof r.team === "string" && TEAM_NAME.test(r.team)) out.team = r.team;
	if (typeof r.task === "string" && TASK_ID.test(r.task)) out.task = r.task;
	const durationMs = count(r.durationMs);
	if (durationMs !== undefined) out.durationMs = durationMs;
	const background = count(r.background);
	if (background !== undefined) out.background = background;
	const crons = count(r.crons);
	if (crons !== undefined) out.crons = crons;
	if (r.degraded === true) out.degraded = true;
	return out;
}

/**
 * Whether an event's `tmux` value (`$TMUX` of the hook: `<socket>,<server pid>,<n>`) names neo's own tmux server (the socket is called
 * `neo`) and, when the pid of that server is known, the very server the pane was seen on. Pane ids restart at `%0` in every tmux
 * server, so a pane id alone says nothing about which pane an event is from.
 */
export function inNeoServer(
	tmux: string | undefined,
	serverPid: number | null,
): boolean {
	const [socket = "", pid = ""] = (tmux ?? "").split(",");
	if (!socket.endsWith("/neo")) return false;
	return serverPid === null || pid === String(serverPid);
}

export type HookStatus = "idle" | "busy" | "waiting" | "ended";

export interface HookLiveState {
	session: string;
	status: HookStatus;
	/** What the session waits for when `waiting`: permission prompt, input needed. */
	waitingFor?: string;
	/** Idle, but background tasks or scheduled wakeups are in flight: "paused", not "done" (from the Stop event). */
	pausedForBackground: boolean;
	/** The main turn ended because the owner stopped it (Esc); kept until the next work of the main agent, whatever events come between. */
	interrupted?: true;
	/** Running subagents (agent ids that started and have not stopped). */
	agents: string[];
	pane?: string;
	tmux?: string;
	transcript?: string;
	cwd?: string;
	lastEvent: HookEventName;
	/** Unix seconds of the last event that changed the state of the main conversation. */
	updatedAt: number;
	/** The last tool started and not finished (the one a permission prompt is about, most likely). */
	pendingTool?: { name: string; toolUse?: string };
	/** The stop reason of the last turn when it ended with an API error. */
	failed?: string;
	/** Unix seconds of a PreCompact that no later state change and no PostCompact has ended: the busy state is only the compaction. */
	compactingSince?: number;
}

/**
 * The state machine. Events inside a subagent (`agent` set) never change the main state, only the agents list; a
 * `Stop` is Claude's main turn ending, `SubagentStop` is a subagent's.
 *   SessionStart -> idle;  UserPromptSubmit -> busy;  PreToolUse/PostToolUse(+Failure) -> busy (a tool ran: any prompt got answered);
 *   PermissionRequest or a permission/elicitation Notification -> waiting;  PermissionDenied -> busy;
 *   Stop / StopFailure / Interrupt -> idle;  SessionEnd -> ended.
 */
export function reduceHookState(
	previous: HookLiveState | undefined,
	event: SpoolEvent,
): HookLiveState {
	const base: HookLiveState = previous ?? {
		session: event.session,
		status: "idle",
		pausedForBackground: false,
		agents: [],
		lastEvent: event.event,
		updatedAt: event.at,
	};
	const next: HookLiveState = {
		...base,
		agents: [...base.agents],
		lastEvent: event.event,
	};
	if (event.pane) next.pane = event.pane;
	if (event.tmux) next.tmux = event.tmux;
	if (event.transcript) next.transcript = event.transcript;
	if (event.cwd) next.cwd = event.cwd;

	const set = (status: HookStatus, extra: Partial<HookLiveState> = {}) => {
		next.status = status;
		next.updatedAt = event.at;
		if (status !== "waiting") delete next.waitingFor;
		// the stop is a fact of the turn it ended: any later start of work (a prompt, a tool, a dialog) is another turn
		if (status !== "idle") delete next.interrupted;
		// any state change is news of the turn (an event of its own), not of the compaction
		delete next.compactingSince;
		Object.assign(next, extra);
	};

	if (event.event === "SubagentStart" && event.agent) {
		if (!next.agents.includes(event.agent)) next.agents.push(event.agent);
		return next;
	}
	if (event.event === "SubagentStop" && event.agent) {
		next.agents = next.agents.filter((a) => a !== event.agent);
		return next;
	}
	// a tool call or a prompt inside a subagent says nothing about whether the main conversation waits for the owner
	if (event.agent) return next;

	switch (event.event) {
		case "SessionStart":
			// Claude Code fires SessionStart with source `compact` when a compaction ends, also inside a long turn that goes on after it
			// (the sources are startup, resume, clear and compact): the conversation is the same one and no turn ended, so nothing
			// changes. Only a start of a conversation (any other source, or none) says the session is idle.
			if (event.source === "compact") break;
			set("idle", { pausedForBackground: false, agents: [] });
			delete next.pendingTool;
			delete next.failed;
			break;
		case "SessionEnd":
			set("ended");
			break;
		case "UserPromptSubmit":
			set("busy", { pausedForBackground: false });
			delete next.failed;
			break;
		case "PreToolUse":
			set(
				"busy",
				event.tool
					? {
							pendingTool: {
								name: event.tool,
								...(event.toolUse ? { toolUse: event.toolUse } : {}),
							},
						}
					: {},
			);
			break;
		case "PostToolUse":
		case "PostToolUseFailure":
		case "PermissionDenied":
			if (next.status !== "ended") set("busy");
			delete next.pendingTool;
			break;
		case "PermissionRequest":
			set("waiting", { waitingFor: "permission prompt" });
			break;
		case "Notification":
			if (event.notification === "permission_prompt")
				set("waiting", { waitingFor: "permission prompt" });
			else if (
				event.notification === "elicitation_dialog" ||
				event.notification === "elicitation_url_dialog"
			)
				set("waiting", { waitingFor: "input needed" });
			else if (
				event.notification === "elicitation_response" ||
				event.notification === "elicitation_complete"
			)
				set("busy");
			break;
		case "Stop":
			set("idle", {
				pausedForBackground: (event.background ?? 0) + (event.crons ?? 0) > 0,
			});
			delete next.pendingTool;
			break;
		case "StopFailure":
			set("idle", {
				pausedForBackground: false,
				failed: event.error ?? event.reason ?? "error",
			});
			delete next.pendingTool;
			break;
		case "Interrupt":
			set("idle", { pausedForBackground: false, interrupted: true });
			delete next.pendingTool;
			break;
		case "PreCompact":
			set("busy", { compactingSince: event.at });
			break;
		case "PostCompact":
			delete next.compactingSince;
			// a manual /compact is typed at an idle prompt and is the whole turn: when it ends, the session is idle (SessionStart `compact`
			// does not say so, it also comes inside a turn). An automatic one happens inside a turn that goes on.
			if (event.trigger === "manual") {
				set("idle", { pausedForBackground: false });
				delete next.pendingTool;
			}
			break;
		default:
			// TaskCreated, TaskCompleted, TeammateIdle: no change of the main state
			break;
	}
	return next;
}

/** Folds many events (several sessions at once) into one state per session. */
export function foldHookStates(
	events: Iterable<SpoolEvent>,
	from: Map<string, HookLiveState> = new Map(),
): Map<string, HookLiveState> {
	for (const event of events)
		from.set(event.session, reduceHookState(from.get(event.session), event));
	return from;
}

export interface CombinedStatus {
	status: "idle" | "busy" | "waiting" | "unknown" | "ended";
	waitingFor?: string;
	/** Which signals said what: for the UI's tooltip and for the audit of a refused send. */
	sources: { registry?: LiveSession["status"]; hook?: HookStatus };
	/** The two disagreed; the safer answer (waiting over busy over idle) was taken. */
	conflict: boolean;
	pausedForBackground: boolean;
	/** The turn ended because the owner stopped it (the hook state's last event is an Interrupt and it is the one that decides). */
	interrupted?: true;
	/** The API error that ended the last turn, from a usable hook state. */
	failed?: string;
}

/** A registry update within this many seconds after the hook state still counts as the same moment. */
const REGISTRY_SLACK_SECONDS = 2;

/** A compaction that has not ended after this long is over, whatever the events say (a lost PostCompact). */
const COMPACTION_SECONDS = 600;

const RANK: Record<string, number> = {
	unknown: 0,
	idle: 1,
	busy: 2,
	waiting: 3,
};

/**
 * Registry status (Claude Code's own, polled) and hook state (pushed, newer) merged for the send guard. The rule is
 * conservative on purpose: **idle only when no signal says otherwise**. A hook state older than `hookFreshSeconds` (the
 * plugin may be off, the spool unread, or the session was started before the plugin was loaded) is ignored, so the
 * registry alone decides, exactly as without the plugin. So is a hook state older than the registry's own last update.
 */
export function combineStatus(input: {
	registry: Pick<LiveSession, "status" | "waitingFor" | "updatedAt"> | null;
	hook: HookLiveState | undefined;
	nowSeconds: number;
	hookFreshSeconds?: number;
}): CombinedStatus {
	const fresh = input.hookFreshSeconds ?? 3600;
	const hook =
		input.hook && input.hook.status !== "ended" ? input.hook : undefined;
	// The registry is Claude Code's own record; a hook state older than its last update missed what happened since (a lost
	// event, an Esc that fires no hook), so the registry alone decides. Both times come from the machine's clock.
	const registryAt =
		input.registry?.updatedAt === undefined
			? undefined
			: input.registry.updatedAt > 1e12
				? input.registry.updatedAt / 1000
				: input.registry.updatedAt;
	const hookUsable =
		hook !== undefined &&
		input.nowSeconds - hook.updatedAt <= fresh &&
		// a busy that only PreCompact made is the compaction itself: if PostCompact never came, it does not stand for an hour
		// (events that prove no work, a SubagentStop or a task, do not end it; the next state change does)
		!(
			hook.compactingSince !== undefined &&
			input.nowSeconds - hook.compactingSince > COMPACTION_SECONDS
		) &&
		(registryAt === undefined ||
			registryAt <= hook.updatedAt + REGISTRY_SLACK_SECONDS);
	const out: CombinedStatus = {
		status: "unknown",
		sources: {},
		conflict: false,
		pausedForBackground: hookUsable ? hook.pausedForBackground : false,
		...(hookUsable && hook.failed ? { failed: hook.failed } : {}),
	};
	if (input.registry) out.sources.registry = input.registry.status;
	if (input.hook) out.sources.hook = input.hook.status;
	// SessionEnd (also fired by /clear, whose new session has its own id): the caller combines per session id
	if (input.hook?.status === "ended") return { ...out, status: "ended" };

	const registryStatus = input.registry?.status ?? "unknown";
	const hookStatus = hookUsable ? hook.status : "unknown";
	const a = RANK[registryStatus] ?? 0;
	const b = RANK[hookStatus] ?? 0;
	out.conflict = a > 0 && b > 0 && a !== b;
	const winner = a >= b ? registryStatus : hookStatus;
	out.status = winner as CombinedStatus["status"];
	if (winner === "idle" && hookUsable && hook.interrupted === true)
		out.interrupted = true;
	if (winner === "waiting") {
		const waitingFor =
			(registryStatus === "waiting" ? input.registry?.waitingFor : undefined) ??
			(hookStatus === "waiting" ? hook?.waitingFor : undefined);
		if (waitingFor) out.waitingFor = waitingFor;
	}
	return out;
}

// ---- inbox (neo -> idle session through the asyncRewake waiter) --------------------------------------------------------

/**
 * The file name and content of one inbox message. The waiter delivers the text as a system reminder: it is context for
 * Claude, never a user prompt, never a slash command, and capped at 10,000 characters (the hook output cap). Returns null
 * for text that is empty or not plain.
 */
export function inboxMessage(
	session: string,
	id: string,
	rawText: string,
): { path: string; content: string } | null {
	if (!UUID.test(session) || !/^[A-Za-z0-9-]{1,40}$/.test(id)) return null;
	const clean = sanitizeMessage(rawText);
	if (!clean.ok) return null;
	const body = `Message from the owner through neod (not typed in this terminal):\n${clean.text.slice(0, 9500)}\n`;
	return { path: `inbox/${session}/${id}.msg`, content: body };
}
