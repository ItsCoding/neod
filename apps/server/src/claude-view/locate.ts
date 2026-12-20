import { join } from "node:path";

// Which terminal pane runs which Claude Code session, and where its files are. Pure functions over text that the caller read
// (from the host, or over ssh from a VM): the registry files, `ps` output and `claude agents --json`.
//
// Routes, best first:
//   1. `~/.claude/sessions/<pid>.json`: one file per live `claude` process (pid, sessionId, cwd, startedAt, version, kind,
//      status busy|idle|waiting, waitingFor). Present in 2.1.348/349 here. NOT a documented interface (the documented one is
//      route 2); the same fields appear in `claude agents --json`, which supports the choice.
//   2. `claude agents --json`: documented as "the supported way to read session state from outside Claude Code".
//   3. Hooks: any hook receives `session_id` and `transcript_path`; a SessionStart hook (source startup|resume|clear|compact|fork)
//      could write them next to `$TMUX_PANE`. Documented; needs a hook in the owner's settings (applied live, no restart).
//   4. Fallback: the newest `*.jsonl` of the project folder of the pane's cwd. A heuristic: two sessions in one cwd are ambiguous.

export interface LiveSession {
	pid: number;
	sessionId: string;
	cwd: string;
	startedAt: number;
	version?: string;
	kind?: string;
	entrypoint?: string;
	/** Claude Code's own view: busy (a turn is running), idle, waiting (a dialog is open: see waitingFor). */
	status: "busy" | "idle" | "waiting" | "unknown";
	waitingFor?: string;
	name?: string;
	updatedAt?: number;
	/** When `status` last changed (Claude Code 2.1.353 and later; `updatedAt` also moves for a name or a peer change). */
	statusUpdatedAt?: number;
	/** `session:window.pane` of the tmux pane Claude runs in (2.1.353 and later), e.g. `neo-abcdefghij:@0.%0`. */
	tmux?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

function normalizeStatus(v: unknown): LiveSession["status"] {
	return v === "busy" || v === "idle" || v === "waiting" ? v : "unknown";
}

/** One entry of `~/.claude/sessions/<pid>.json` or of `claude agents --json`. Null when it does not name a live process and session. */
export function parseLiveSession(raw: unknown): LiveSession | null {
	if (!isObject(raw)) return null;
	const pid = raw.pid;
	const sessionId = raw.sessionId;
	const cwd = raw.cwd;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
		return null;
	if (
		typeof sessionId !== "string" ||
		!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)
	)
		return null;
	if (typeof cwd !== "string" || !cwd.startsWith("/")) return null;
	const session: LiveSession = {
		pid,
		sessionId,
		cwd,
		startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
		status: normalizeStatus(raw.status),
	};
	if (typeof raw.version === "string") session.version = raw.version;
	if (typeof raw.kind === "string") session.kind = raw.kind;
	if (typeof raw.entrypoint === "string") session.entrypoint = raw.entrypoint;
	if (typeof raw.waitingFor === "string") session.waitingFor = raw.waitingFor;
	if (typeof raw.name === "string") session.name = raw.name;
	if (typeof raw.updatedAt === "number") session.updatedAt = raw.updatedAt;
	if (typeof raw.statusUpdatedAt === "number")
		session.statusUpdatedAt = raw.statusUpdatedAt;
	if (
		typeof raw.tmux === "string" &&
		/^[\w.-]{1,64}:@\d{1,6}\.%\d{1,6}$/.test(raw.tmux)
	)
		session.tmux = raw.tmux;
	return session;
}

/** The output of `claude agents --json` (a JSON array); entries that are not live interactive sessions with a pid are dropped. */
export function parseAgentsJson(text: string): LiveSession[] {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return [];
	}
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((entry) => {
		const session = parseLiveSession(entry);
		return session ? [session] : [];
	});
}

export interface PsRow {
	pid: number;
	ppid: number;
	args: string;
}

/** `ps -eo pid=,ppid=,args=` (works on Linux and macOS); a row may stop after the ppid (`ps -eo pid=,ppid=`). */
export function parsePs(text: string): PsRow[] {
	const rows: PsRow[] = [];
	for (const line of text.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
		if (m)
			rows.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] ?? "" });
	}
	return rows;
}

/** The pane's process and everything below it. */
export function descendantPids(
	rows: readonly PsRow[],
	rootPid: number,
): Set<number> {
	const children = new Map<number, number[]>();
	for (const row of rows) {
		const list = children.get(row.ppid) ?? [];
		list.push(row.pid);
		children.set(row.ppid, list);
	}
	const found = new Set<number>([rootPid]);
	const queue = [rootPid];
	while (queue.length > 0) {
		const pid = queue.pop() as number;
		for (const child of children.get(pid) ?? []) {
			if (!found.has(child)) {
				found.add(child);
				queue.push(child);
			}
		}
	}
	return found;
}

export type PaneSession =
	| { ok: true; session: LiveSession; ambiguous: boolean }
	| { ok: false; reason: "no-claude-in-pane" | "pane-process-gone" };

/**
 * The Claude Code session of a tmux pane: the live registry entry whose pid is the pane's process or one of its descendants.
 * The pane process is a shell and `claude` its child (or the pane's own command); the registry file is keyed by claude's pid, so
 * no process name matching is needed. A registry file of a dead process (the files are not always removed) is ignored by
 * requiring the pid to be in the process list. Several matches (claude started claude, a nested session): the newest one is
 * returned and `ambiguous` says so.
 */
export function resolvePaneSession(input: {
	panePid: number;
	ps: readonly PsRow[];
	registry: readonly LiveSession[];
}): PaneSession {
	if (!input.ps.some((row) => row.pid === input.panePid))
		return { ok: false, reason: "pane-process-gone" };
	const below = descendantPids(input.ps, input.panePid);
	const live = new Set(input.ps.map((row) => row.pid));
	const matches = input.registry
		.filter((entry) => below.has(entry.pid) && live.has(entry.pid))
		.sort((a, b) => b.startedAt - a.startedAt);
	const best = matches[0];
	if (!best) return { ok: false, reason: "no-claude-in-pane" };
	return { ok: true, session: best, ambiguous: matches.length > 1 };
}

/** Claude Code names a project folder after the cwd with every character that is not a letter or digit replaced by `-`. */
export function encodeProjectDir(cwd: string): string {
	return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Paths are only built from a validated session id: a hostile value cannot add `..` or a slash. */
export function transcriptPaths(
	claudeHome: string,
	cwd: string,
	sessionId: string,
): { main: string; subagentsDir: string; toolResultsDir: string } | null {
	if (!UUID.test(sessionId)) return null;
	const project = join(claudeHome, "projects", encodeProjectDir(cwd));
	return {
		main: join(project, `${sessionId}.jsonl`),
		subagentsDir: join(project, sessionId, "subagents"),
		toolResultsDir: join(project, sessionId, "tool-results"),
	};
}

/** `agent-<id>.jsonl` (+ `.meta.json`) in a subagents folder: the agent id of a file name, or null. */
export function agentIdOfFile(
	name: string,
): { agentId: string; kind: "transcript" | "meta" } | null {
	const m = /^agent-([A-Za-z0-9]+)\.(jsonl|meta\.json)$/.exec(name);
	if (!m) return null;
	return {
		agentId: m[1] as string,
		kind: m[2] === "jsonl" ? "transcript" : "meta",
	};
}

/** A subagent file's `.meta.json`: what the lane is called and which tool call started it. */
export interface SubagentMeta {
	toolUseId?: string;
	agentType?: string;
	description?: string;
	model?: string;
	finished?: boolean;
	teamName?: string;
	name?: string;
}

export function parseSubagentMeta(text: string): SubagentMeta | null {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isObject(raw)) return null;
	const out: SubagentMeta = {};
	if (typeof raw.toolUseId === "string") out.toolUseId = raw.toolUseId;
	if (typeof raw.agentType === "string") out.agentType = raw.agentType;
	if (typeof raw.description === "string") out.description = raw.description;
	if (typeof raw.model === "string") out.model = raw.model;
	if (typeof raw.finished === "boolean") out.finished = raw.finished;
	if (typeof raw.teamName === "string") out.teamName = raw.teamName;
	if (typeof raw.name === "string") out.name = raw.name;
	return out;
}

/**
 * Fallback when no registry entry exists: the newest transcript of the project folder written at or after the pane's process
 * started. `files` are `<sessionId>.jsonl` names with their mtime. Marked as a guess by the caller.
 */
export function newestTranscript(
	files: readonly { name: string; mtimeMs: number }[],
	notBeforeMs: number,
): string | null {
	const candidates = files
		.filter(
			(f) => /^[0-9a-f-]{36}\.jsonl$/i.test(f.name) && f.mtimeMs >= notBeforeMs,
		)
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return candidates[0] ? candidates[0].name.replace(/\.jsonl$/, "") : null;
}

/**
 * The transcript to follow now. After `/clear` Claude Code starts a NEW session (new id, new file): the caller re-reads the
 * registry entry on a timer (or when the transcript goes quiet) and calls this with the session it was following. Compaction
 * and `/resume` of the same id keep one file (compact_boundary record inside it).
 */
export function followTarget(
	following: string | null,
	live: LiveSession,
): { switchTo: string | null } {
	return { switchTo: following === live.sessionId ? null : live.sessionId };
}
