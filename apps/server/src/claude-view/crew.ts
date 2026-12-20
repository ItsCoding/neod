import type { RunScriptResult } from "@neo/host";
import { CLAUDE_TRANSCRIPT_PATH } from "@neo/host";
import {
	type AgentColor,
	agentColor,
	CLAUDE_AGENT_ID,
	NeoError,
} from "@neo/shared";
import type { RunScript } from "./probe.js";

// What a Claude Code session's crew looks like on the machine, read with ONE fixed program over the terminal's ssh every few
// seconds while the chat is open: the lead's `subagents/` folder with each `.meta.json`, the teammates' own session files (a tmux
// teammate of 2.1.353 writes a session transcript of its own into the project folder: no `subagents/` entry, no registry file),
// the team's `config.json` and the task files. Everything that becomes part of a path is checked here AND in the script, with the
// characters spelled out (a range like `a-z` also matches capitals in some locales). Names come from files Claude Code wrote,
// whose content a model chose: they are display text, never Markdown, never a class name, never an audit field.

/** A team name as Claude Code writes it (2.1.353: `session-<8 hex>`); widened only by what real runs show, never `/`, never a leading `.`. */
export const TEAM_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PANE = /^%\d{1,6}$/;
const NAME_CHARS = /^[A-Za-z0-9_-]{1,64}$/;

export const CREW_LIMITS = {
	agents: 64,
	metaBytes: 1536,
	teamBytes: 16_384,
	tasks: 64,
	taskBytes: 1536,
	mates: 16,
	mateHeadBytes: 8192,
	knownBytes: 2048,
} as const;

/**
 * `$1` project folder, `$2` Claude session id (the lead's), `$3` the second (epoch, digits) the lead's process started, or empty,
 * `$4` the teammate files the server already knows, as `<session id>:<size>:<mtime>` separated by spaces, or empty.
 *
 * The script finds the team itself: the newest `teams/<name>/config.json` whose `leadSessionId` is this session (the key, not any
 * mention of the id). Teammate transcripts are read only when such a team exists, only of files not older than `$3` (an empty or
 * zero `$3` fails closed: no teammate file is looked at), at most 16 of them, and never again while their size and mtime
 * are in `$4`; of such a file only its first 8 KiB is looked at and only `agentName` and `teamName` leave the machine.
 *
 * Lines: `team <config json>`, `agent <id> <inode> <size>`, `meta <id> <json>`,
 * `mate <session id> <inode> <size> <mtime> <agentName or -> <teamName or ->`, `same <session id> <inode> <size> <mtime>` (known,
 * not read again), `tasks <list>`, `task <json>`, and `end`. A symlink is never read.
 */
export const CREW_SCRIPT = `LC_ALL=C; export LC_ALL
p=$1; s=$2; since=$3; k=$4
case $p in ''|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-]*) exit 2;; esac
case $s in ''|*[!0123456789abcdefABCDEF-]*) exit 2;; esac
[ \${#s} -eq 36 ] || exit 2
case $since in '') since=0;; *[!0123456789]*) exit 2;; esac
[ \${#since} -le 12 ] || exit 2
case $(printf '%s' "$k" | tr -d ' ') in *[!0123456789abcdefABCDEF:-]*) exit 2;; esac
[ \${#k} -le 2048 ] || exit 2
t0="session-\${s%%-*}"
td="$HOME/.claude/teams"
tm=
if [ -d "$td" ] && [ ! -L "$td" ]; then
	tm=$(ls -t "$td" 2>/dev/null | head -n 40 | while IFS= read -r x; do
		case $x in (''|[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789]*|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]*) continue;; esac
		[ \${#x} -le 64 ] || continue
		c="$td/$x/config.json"
		[ ! -L "$td/$x" ] && [ -f "$c" ] && [ ! -L "$c" ] || continue
		head -c 16384 -- "$c" | grep -q -i -E -- '"leadSessionId"[ ]*:[ ]*"'"$s"'"' || continue
		printf '%s\\n' "$x"; break
	done)
fi
if [ -n "$tm" ]; then printf 'team '; head -c 16384 -- "$td/$tm/config.json" | tr '\\n\\r\\t' '   '; printf '\\n'; fi
pd="$HOME/.claude/projects/$p"
d="$pd/$s/subagents"
[ -L "$HOME/.claude/projects" ] || [ -L "$pd" ] || [ -L "$pd/$s" ] || [ -L "$d" ] && d=/nonexistent
n=0
for f in "$d"/agent-*.jsonl; do
	[ -f "$f" ] && [ ! -L "$f" ] || continue
	a=\${f##*/agent-}; a=\${a%.jsonl}
	case $a in ''|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]*) continue;; esac
	[ \${#a} -le 128 ] || continue
	n=$((n + 1)); [ "$n" -gt 64 ] && break
	st=$(stat -c '%i %s' -- "$f" 2>/dev/null || stat -f '%i %z' -- "$f" 2>/dev/null) || continue
	printf 'agent %s %s\\n' "$a" "$st"
	m="$d/agent-$a.meta.json"
	if [ -f "$m" ] && [ ! -L "$m" ]; then printf 'meta %s ' "$a"; head -c 1536 -- "$m" | tr '\\n\\r\\t' '   '; printf '\\n'; fi
done
if [ -n "$tm" ] && [ "$since" -gt 0 ] && [ ! -L "$HOME/.claude/projects" ] && [ ! -L "$pd" ]; then
	ls -t "$pd" 2>/dev/null | head -n 40 | {
		n=0
		while IFS= read -r b; do
			case $b in *.jsonl) b=\${b%.jsonl};; *) continue;; esac
			[ \${#b} -eq 36 ] || continue
			case $b in *[!0123456789abcdefABCDEF-]*) continue;; esac
			[ "$b" = "$s" ] && continue
			f="$pd/$b.jsonl"
			[ -f "$f" ] && [ ! -L "$f" ] || continue
			mt=$(stat -c '%Y' -- "$f" 2>/dev/null || stat -f '%m' -- "$f" 2>/dev/null) || continue
			[ "$mt" -ge "$since" ] || break
			n=$((n + 1)); [ "$n" -gt 16 ] && break
			st=$(stat -c '%i %s' -- "$f" 2>/dev/null || stat -f '%i %z' -- "$f" 2>/dev/null) || continue
			ino=\${st% *}; sz=\${st#* }
			case " $k " in *" $b:$sz:$mt "*) printf 'same %s %s %s %s\\n' "$b" "$ino" "$sz" "$mt"; continue;; esac
			h=$(head -c 8192 -- "$f" | tr '\\n\\r\\t' '   ')
			an=$(printf '%s' "$h" | sed -n 's/.*"agentName":"\\([ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]*\\)".*/\\1/p' | head -n 1)
			tn=$(printf '%s' "$h" | sed -n 's/.*"teamName":"\\([ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]*\\)".*/\\1/p' | head -n 1)
			if [ -n "$an" ] && [ -n "$tn" ] && [ \${#an} -le 64 ] && [ \${#tn} -le 64 ]; then :; else an=-; tn=-; fi
			printf 'mate %s %s %s %s %s %s\\n' "$b" "$ino" "$sz" "$mt" "$an" "$tn"
		done
	}
fi
tc=0
seen=
for l in "$tm" "$t0" "$s"; do
	[ -n "$l" ] || continue
	case " $seen " in *" $l "*) continue;; esac
	seen="$seen $l"
	tk="$HOME/.claude/tasks/$l"
	[ -d "$tk" ] && [ ! -L "$tk" ] || continue
	printf 'tasks %s\\n' "$l"
	for f in "$tk"/*.json; do
		[ -f "$f" ] && [ ! -L "$f" ] || continue
		tc=$((tc + 1)); [ "$tc" -gt 64 ] && break
		printf 'task '; head -c 1536 -- "$f" | tr '\\n\\r\\t' '   '; printf '\\n'
	done
done
printf 'end\\n'
`;

export interface AgentMeta {
	toolUseId?: string;
	agentType?: string;
	description?: string;
	model?: string;
	finished?: boolean;
	spawnDepth?: number;
	parentAgentId?: string;
	isFork?: boolean;
	name?: string;
	teamName?: string;
	color?: AgentColor;
}
export interface AgentFile {
	agentId: string;
	ino: string;
	size: number;
	meta: AgentMeta | null;
}
/** A teammate's own session transcript in the project folder (tmux teammates, Claude Code 2.1.353). */
export interface MateFile {
	/** The teammate's own Claude session id. */
	sessionId: string;
	ino: string;
	size: number;
	/** Seconds on the machine's clock: the last write to the transcript. */
	mtime: number;
	name: string;
	teamName: string;
}

interface Seen {
	size: number;
	mtime: number;
	/** Null: the file was read and names no teammate (yet). */
	mate: { name: string; teamName: string } | null;
}

/**
 * What the server learned about teammate files, by session id, size and mtime: a file whose size and mtime are unchanged is not
 * read again (the script is told which ones, and answers `same`). Kept per followed session, pruned to the files of the last scan.
 */
export class MateCache {
	#seen = new Map<string, Seen>();

	/** The tokens for the script's `$4`. */
	known(): string {
		const out: string[] = [];
		let bytes = 0;
		for (const [id, v] of this.#seen) {
			const token = `${id}:${v.size}:${v.mtime}`;
			if (
				out.length >= CREW_LIMITS.mates ||
				bytes + token.length + 1 > CREW_LIMITS.knownBytes
			)
				break;
			out.push(token);
			bytes += token.length + 1;
		}
		return out.join(" ");
	}
	get(id: string, size: number, mtime: number): Seen | undefined {
		const v = this.#seen.get(id);
		return v && v.size === size && v.mtime === mtime ? v : undefined;
	}
	set(id: string, v: Seen): void {
		this.#seen.set(id, v);
	}
	/** Forgets every file the last complete scan did not list. */
	keep(ids: Set<string>): void {
		for (const id of [...this.#seen.keys()])
			if (!ids.has(id)) this.#seen.delete(id);
	}
}
export interface TeamMember {
	name: string;
	agentId?: string;
	agentType?: string;
	color?: AgentColor;
	pane?: string;
	/** `tmux` for a teammate in its own pane, `in-process` for the lead (and teammates that run inside it). */
	backend?: "tmux" | "in-process";
	/** The config's `isActive`: a teammate that works right now. */
	active?: boolean;
	/** This member is the team's lead. */
	lead?: true;
}
export interface TeamConfig {
	name: string;
	leadSessionId?: string;
	leadAgentId?: string;
	members: TeamMember[];
}
export interface TaskItem {
	id: string;
	subject: string;
	status: "pending" | "in_progress" | "completed" | "unknown";
	activeForm?: string;
	owner?: string;
	blockedBy: string[];
}
export interface CrewScan {
	agents: AgentFile[];
	mates: MateFile[];
	team: TeamConfig | null;
	tasks: { list: string; items: TaskItem[] }[];
	/** The `end` line arrived: an incomplete scan keeps the previous crew. */
	complete: boolean;
}

const isRec = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string | undefined =>
	typeof v === "string" && v !== "" ? v.slice(0, max) : undefined;

export function parseAgentMeta(raw: unknown): AgentMeta | null {
	if (!isRec(raw)) return null;
	const out: AgentMeta = {};
	const toolUseId = text(raw.toolUseId, 128);
	if (toolUseId && /^[A-Za-z0-9_-]{1,128}$/.test(toolUseId))
		out.toolUseId = toolUseId;
	const agentType = text(raw.agentType, 64);
	if (agentType) out.agentType = agentType;
	const description = text(raw.description, 500);
	if (description) out.description = description;
	const model = text(raw.model, 64);
	if (model) out.model = model;
	if (typeof raw.finished === "boolean") out.finished = raw.finished;
	if (
		typeof raw.spawnDepth === "number" &&
		Number.isInteger(raw.spawnDepth) &&
		raw.spawnDepth >= 0 &&
		raw.spawnDepth <= 32
	)
		out.spawnDepth = raw.spawnDepth;
	if (
		typeof raw.parentAgentId === "string" &&
		CLAUDE_AGENT_ID.test(raw.parentAgentId)
	)
		out.parentAgentId = raw.parentAgentId;
	if (typeof raw.isFork === "boolean") out.isFork = raw.isFork;
	const name = text(raw.name, 64);
	if (name) out.name = name;
	if (typeof raw.teamName === "string" && TEAM_NAME.test(raw.teamName))
		out.teamName = raw.teamName;
	const color = agentColor(raw.color);
	if (color) out.color = color;
	return out;
}

export function parseTeamConfig(raw: unknown): TeamConfig | null {
	if (!isRec(raw)) return null;
	if (typeof raw.name !== "string" || !TEAM_NAME.test(raw.name)) return null;
	const team: TeamConfig = { name: raw.name, members: [] };
	if (typeof raw.leadSessionId === "string" && UUID.test(raw.leadSessionId))
		team.leadSessionId = raw.leadSessionId.toLowerCase();
	const leadAgentId = text(raw.leadAgentId, 128);
	if (leadAgentId) team.leadAgentId = leadAgentId;
	if (Array.isArray(raw.members))
		for (const m of raw.members.slice(0, 64)) {
			if (!isRec(m)) continue;
			const name = text(m.name, 64);
			if (!name) continue;
			const member: TeamMember = { name };
			const agentId = text(m.agentId, 128);
			if (agentId) member.agentId = agentId;
			const agentType = text(m.agentType, 64);
			if (agentType) member.agentType = agentType;
			const color = agentColor(m.color);
			if (color) member.color = color;
			if (typeof m.tmuxPaneId === "string" && PANE.test(m.tmuxPaneId))
				member.pane = m.tmuxPaneId;
			if (m.backendType === "tmux" || m.backendType === "in-process")
				member.backend = m.backendType;
			if (typeof m.isActive === "boolean") member.active = m.isActive;
			if (agentId && agentId === leadAgentId) member.lead = true;
			team.members.push(member);
		}
	return team;
}

export function parseTaskFile(raw: unknown): TaskItem | null {
	if (!isRec(raw)) return null;
	const id = typeof raw.id === "string" ? raw.id : String(raw.id ?? "");
	if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) return null;
	const subject = text(raw.subject, 200);
	if (!subject) return null;
	const status =
		raw.status === "pending" ||
		raw.status === "in_progress" ||
		raw.status === "completed"
			? raw.status
			: "unknown";
	const item: TaskItem = {
		id,
		subject,
		status,
		blockedBy: Array.isArray(raw.blockedBy)
			? raw.blockedBy
					.map(String)
					.filter((b) => /^[A-Za-z0-9_-]{1,32}$/.test(b))
					.slice(0, 20)
			: [],
	};
	const activeForm = text(raw.activeForm, 200);
	if (activeForm) item.activeForm = activeForm;
	const owner = text(raw.owner, 64);
	if (owner) item.owner = owner;
	return item;
}

const json = (line: string): unknown => {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
};

/** The script's output as data. Never throws: a broken line, an unlisted agent and any unknown line are dropped. */
export function parseCrew(stdout: string, cache?: MateCache): CrewScan {
	const scan: CrewScan = {
		agents: [],
		mates: [],
		team: null,
		tasks: [],
		complete: false,
	};
	const metas = new Map<string, AgentMeta>();
	const listed = new Set<string>();
	let list: { list: string; items: TaskItem[] } | null = null;
	for (const line of stdout.split("\n")) {
		if (line === "end") scan.complete = true;
		else if (line.startsWith("team ")) {
			scan.team = parseTeamConfig(json(line.slice(5)));
		} else if (line.startsWith("agent ")) {
			const [id = "", ino = "", size = ""] = line.slice(6).split(" ");
			if (
				!CLAUDE_AGENT_ID.test(id) ||
				!/^\d{1,20}$/.test(ino) ||
				!/^\d{1,15}$/.test(size) ||
				scan.agents.length >= CREW_LIMITS.agents
			)
				continue;
			scan.agents.push({ agentId: id, ino, size: Number(size), meta: null });
		} else if (line.startsWith("meta ")) {
			const rest = line.slice(5);
			const space = rest.indexOf(" ");
			if (space < 0) continue;
			const id = rest.slice(0, space);
			if (!CLAUDE_AGENT_ID.test(id)) continue;
			const meta = parseAgentMeta(json(rest.slice(space + 1)));
			if (meta) metas.set(id, meta);
		} else if (line.startsWith("mate ") || line.startsWith("same ")) {
			const same = line.startsWith("same ");
			const [
				sessionId = "",
				ino = "",
				size = "",
				mtime = "",
				name = "",
				team = "",
			] = line.slice(5).split(" ");
			if (
				!UUID.test(sessionId) ||
				!/^\d{1,20}$/.test(ino) ||
				!/^\d{1,15}$/.test(size) ||
				!/^\d{1,12}$/.test(mtime)
			)
				continue;
			const id = sessionId.toLowerCase();
			let mate: { name: string; teamName: string } | null;
			if (same) {
				const known = cache?.get(id, Number(size), Number(mtime));
				if (!known) continue;
				listed.add(id);
				mate = known.mate;
			} else {
				mate =
					NAME_CHARS.test(name) && TEAM_NAME.test(team)
						? { name, teamName: team }
						: null;
				listed.add(id);
				cache?.set(id, { size: Number(size), mtime: Number(mtime), mate });
			}
			if (mate && scan.mates.length < CREW_LIMITS.mates)
				scan.mates.push({
					sessionId,
					ino,
					size: Number(size),
					mtime: Number(mtime),
					name: mate.name,
					teamName: mate.teamName,
				});
		} else if (line.startsWith("tasks ")) {
			const name = line.slice(6);
			list = /^[A-Za-z0-9_-]{1,64}$/.test(name)
				? { list: name, items: [] }
				: null;
			if (list) scan.tasks.push(list);
		} else if (line.startsWith("task ")) {
			const item = parseTaskFile(json(line.slice(5)));
			if (item && list && list.items.length < CREW_LIMITS.tasks)
				list.items.push(item);
		}
	}
	for (const agent of scan.agents)
		agent.meta = metas.get(agent.agentId) ?? null;
	if (scan.complete) cache?.keep(listed);
	return scan;
}

/** What the crew script is told besides the transcript: when the lead started and which teammate files are known. */
export interface CrewHint {
	/** Seconds (epoch) the lead's process started: older teammate transcripts are not looked at. */
	since?: number;
	cache?: MateCache;
}

/** `[project folder, session id, since, known]`; refuses a transcript path the reader would refuse. */
export function crewArgs(transcript: string, hint: CrewHint = {}): string[] {
	if (!CLAUDE_TRANSCRIPT_PATH.test(transcript))
		throw new NeoError("INVALID", "Not a Claude Code transcript path");
	const [, , project = "", file = ""] = transcript.split("/");
	const since = Number.isFinite(hint.since)
		? Math.max(0, Math.floor(hint.since as number))
		: 0;
	return [
		project,
		file.replace(/\.jsonl$/, ""),
		since > 0 ? String(since) : "",
		hint.cache?.known() ?? "",
	];
}

/**
 * Only what belongs to the session's own team: a team config that names this lead, and the teammates of that team. Anything else
 * the machine listed (an older team of the same folder) is ignored.
 */
export function scopeCrew(scan: CrewScan, sessionId: string): CrewScan {
	const mine =
		scan.team !== null && scan.team.leadSessionId === sessionId.toLowerCase();
	const team = mine ? scan.team : null;
	return {
		...scan,
		team,
		mates: team ? scan.mates.filter((m) => m.teamName === team.name) : [],
	};
}

export async function scanCrew(
	run: RunScript,
	target: string | undefined,
	transcript: string,
	hint: CrewHint = {},
): Promise<CrewScan> {
	const args = crewArgs(transcript, hint);
	const result: RunScriptResult = await run({
		...(target !== undefined ? { target } : {}),
		script: CREW_SCRIPT,
		args,
		timeoutMs: 10_000,
	});
	return parseCrew(result.stdout, hint.cache);
}
