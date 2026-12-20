import type { RunScriptOptions, RunScriptResult } from "@neo/host";
import { CLAUDE_TRANSCRIPT_PATH } from "@neo/host";
import { NeoError } from "@neo/shared";
import {
	encodeProjectDir,
	type LiveSession,
	type PsRow,
	parseLiveSession,
	parsePs,
	resolvePaneSession,
} from "./locate.js";

// Which Claude Code session runs in a neo terminal session, found with one fixed program over the terminal's ssh: the pid of
// the tmux pane, the live registry files (`~/.claude/sessions/*.json`, one per running `claude`) and the process table. The
// answer is resolved here, with pure functions (locate.ts). No `claude` command is ever run.

export const TERMINAL_ID = /^[a-z0-9]{10}$/;

/**
 * Claude Code names the project folder of a very deep working directory by the first 200 characters of the encoded path plus a
 * short suffix it makes itself (measured on 2.1.353, see the real-claude test). The suffix is not ours to compute, so the probe
 * lists the folders whose name is longer than 200 characters and the one that starts with the right prefix is the folder.
 */
export const LONG_DIR_PREFIX = 200;
export const LONG_DIR = /^[A-Za-z0-9-]{201,255}$/;
/** At most this many `long` lines are read. */
export const LONG_DIRS_MAX = 64;

/** The `long` section of the probe and of the roster (sh; one `long <name>` line per project folder over 200 characters). */
export const LONG_DIR_SECTION = [
	"m=0",
	'for d in "$HOME"/.claude/projects/*; do',
	"\tn=${d##*/}",
	'\t[ "${#n}" -gt 200 ] || continue',
	'\tm=$((m + 1)); [ "$m" -gt 64 ] && break',
	"\tprintf 'long %s\\n' \"$n\"",
	"done",
].join("\n");

/**
 * `$1` is the neo terminal session id (checked again here, with the letters spelled out: a range like `a-z` also matches capitals in
 * some locales). The sections come in this order, so an output that is cut off loses `ps` rows, never the panes or the registry.
 * `pane` lines: one per pane of the tmux session (`-s`: every window), at most 32, none when there is no session. A teammate of an
 * agent team sits in a split pane of the lead's session, and the active pane is whatever was focused last: so the lead is not
 * "the active pane" but the pane that runs Claude (resolveProbe).
 */
export const PROBE_SCRIPT = String.raw`id=$1
case $id in ''|*[!abcdefghijklmnopqrstuvwxyz0123456789]*) exit 2;; esac
tmux -L neo list-panes -s -t "=neo-$id:" -F 'pane #{pane_pid} #{pane_id} #{pid}' 2>/dev/null | head -n 32
n=0
for f in "$HOME"/.claude/sessions/*.json; do
	[ -f "$f" ] || continue
	n=$((n + 1)); [ "$n" -gt 64 ] && break
	printf 'reg '; head -c 8192 -- "$f" | tr '\n\r\t' '   '; printf '\n'
done
${LONG_DIR_SECTION}
ps -eo pid=,ppid= 2>/dev/null | head -n 4000 | sed 's/^/ps /'
printf 'end\n'
`;

export interface ProbePane {
	/** The tmux pane id (`%3`); null for a line without one (an old `pane <pid>` line). */
	id: string | null;
	pid: number;
	/** The pid of the tmux server of that pane (the third field): pane ids restart at `%0` with every server. */
	serverPid: number | null;
}

export interface ProbeOutput {
	panes: ProbePane[];
	ps: PsRow[];
	registry: LiveSession[];
	/** Project folders whose name is over 200 characters (see LONG_DIR_PREFIX). */
	long: string[];
	/** The `end` line arrived: nothing was cut off. */
	complete: boolean;
}

/** The sections the probe and the roster have in common: what `reg`, `ps`, `long` and `end` lines add to an output. */
export interface ProbeSections {
	ps: PsRow[];
	registry: LiveSession[];
	long: string[];
	complete: boolean;
}

/** Reads one `reg`, `ps`, `long` or `end` line into `out`; false for any other line. */
export function readSection(out: ProbeSections, line: string): boolean {
	if (line === "end") out.complete = true;
	else if (line.startsWith("long ")) {
		const name = line.slice(5);
		if (LONG_DIR.test(name) && out.long.length < LONG_DIRS_MAX)
			out.long.push(name);
	} else if (line.startsWith("reg ")) {
		try {
			const session = parseLiveSession(JSON.parse(line.slice(4)));
			if (session) out.registry.push(session);
		} catch {
			// a file that was being written, or cut at 8 KiB: not a session
		}
	} else if (line.startsWith("ps ")) out.ps.push(...parsePs(line.slice(3)));
	else return false;
	return true;
}

export function parseProbe(stdout: string): ProbeOutput {
	const out: ProbeOutput = {
		panes: [],
		ps: [],
		registry: [],
		long: [],
		complete: false,
	};
	for (const line of stdout.split("\n")) {
		if (readSection(out, line) || !line.startsWith("pane ")) continue;
		const [pid = "", id = "", server = "", ...more] = line
			.slice(5)
			.trim()
			.split(/\s+/);
		if (!/^\d+$/.test(pid) || Number(pid) <= 0 || more.length > 0) continue;
		// a pane id that is there must be one (`%\d`); a line that has none is the old form
		if (id !== "" && !/^%\d{1,6}$/.test(id)) continue;
		if (out.panes.length >= 32) continue;
		out.panes.push({
			id: id === "" ? null : id,
			pid: Number(pid),
			serverPid:
				id !== "" && /^\d{1,10}$/.test(server) && Number(server) > 0
					? Number(server)
					: null,
		});
	}
	return out;
}

/** The newest Claude session below another pane of the tmux session (a teammate's pane, a second Claude of the owner). */
export interface OtherPane {
	pane: string;
	session: LiveSession;
}

export type Resolved =
	| {
			ok: true;
			session: LiveSession;
			ambiguous: boolean;
			/** The tmux pane id of the pane the session runs in, when the machine said it. */
			paneId: string | null;
			/** The pid of that pane's tmux server, when the machine said it. */
			serverPid: number | null;
			/** Relative to the login user's home; matches CLAUDE_TRANSCRIPT_PATH. */
			transcript: string;
			/** The sessions below the other panes of the tmux session that have a registry entry. */
			others: OtherPane[];
	  }
	| {
			ok: false;
			reason:
				| "no-pane"
				| "pane-process-gone"
				| "no-claude-in-pane"
				| "bad-session";
	  };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The transcript path (relative to the login user's home) of a session in a folder, built only from a UUID and a cwd; null
 * unless it matches CLAUDE_TRANSCRIPT_PATH. A cwd whose encoded name is over LONG_DIR_PREFIX characters has a folder Claude Code
 * named itself: it is the one entry of `long` that starts with the first 200 characters (none or several: null).
 */
export function transcriptOf(
	cwd: string,
	sessionId: string,
	long: readonly string[] = [],
): string | null {
	if (!UUID.test(sessionId)) return null;
	const encoded = encodeProjectDir(cwd);
	let folder = encoded;
	if (encoded.length > LONG_DIR_PREFIX) {
		const prefix = encoded.slice(0, LONG_DIR_PREFIX);
		const found = long.filter((name) => name.startsWith(prefix));
		if (found.length !== 1) return null;
		folder = found[0] as string;
	}
	const path = `.claude/projects/${folder}/${sessionId}.jsonl`;
	return CLAUDE_TRANSCRIPT_PATH.test(path) ? path : null;
}

/**
 * The transcript of another session in the folder of one already followed (`known`, a transcript path): a switch by event looks
 * for the new file where the old one is, but only when the cwd is a deep one, whose folder name cannot be built from the cwd.
 */
export function siblingTranscript(
	known: string,
	cwd: string,
	sessionId: string,
): string | null {
	if (!UUID.test(sessionId)) return null;
	const encoded = encodeProjectDir(cwd);
	if (encoded.length <= LONG_DIR_PREFIX) return null;
	const folder = known.split("/")[2] ?? "";
	if (
		!LONG_DIR.test(folder) ||
		!folder.startsWith(encoded.slice(0, LONG_DIR_PREFIX))
	)
		return null;
	const path = `.claude/projects/${folder}/${sessionId}.jsonl`;
	return CLAUDE_TRANSCRIPT_PATH.test(path) ? path : null;
}

const paneNumber = (pane: ProbePane): number =>
	pane.id === null ? Number.MAX_SAFE_INTEGER : Number(pane.id.slice(1));

/**
 * The pane the chat follows: `prefer` (the pane followed so far) when Claude still runs in it, else the lowest pane id with a live
 * registry entry below it (the lead is started first; teammates come after it). `others`: the newest session below every
 * other pane.
 */
export function resolveProbe(out: ProbeOutput, prefer?: string): Resolved {
	if (out.panes.length === 0) return { ok: false, reason: "no-pane" };
	const ordered = [...out.panes].sort((a, b) => {
		const first = (x: ProbePane) =>
			prefer !== undefined && x.id === prefer ? 0 : 1;
		return first(a) - first(b) || paneNumber(a) - paneNumber(b);
	});
	const found = ordered.map((pane) => ({
		pane,
		result: resolvePaneSession({
			panePid: pane.pid,
			ps: out.ps,
			registry: out.registry,
		}),
	}));
	const chosen = found.find((f) => f.result.ok);
	if (!chosen || !chosen.result.ok) {
		return {
			ok: false,
			reason: found.some(
				(f) => f.result.ok === false && f.result.reason === "no-claude-in-pane",
			)
				? "no-claude-in-pane"
				: "pane-process-gone",
		};
	}
	const { session, ambiguous } = chosen.result;
	const transcript = transcriptOf(session.cwd, session.sessionId, out.long);
	if (transcript === null) return { ok: false, reason: "bad-session" };
	const others: OtherPane[] = [];
	for (const f of found) {
		if (f === chosen || !f.pane.id || !f.result.ok) continue;
		others.push({ pane: f.pane.id, session: f.result.session });
	}
	return {
		ok: true,
		session,
		ambiguous,
		paneId: chosen.pane.id,
		serverPid: chosen.pane.serverPid,
		transcript,
		others,
	};
}

export type RunScript = (options: RunScriptOptions) => Promise<RunScriptResult>;

/** Throws `NeoError` when the machine cannot be reached (the caller shows "machine not reachable"). */
export async function probeSession(
	run: RunScript,
	target: string | undefined,
	terminalId: string,
	/** A pane id, checked here and never sent to the machine. */
	prefer?: string,
): Promise<Resolved> {
	if (!TERMINAL_ID.test(terminalId))
		throw new NeoError("INVALID", "Not a terminal session id");
	if (prefer !== undefined && !/^%\d{1,6}$/.test(prefer))
		throw new NeoError("INVALID", "Not a tmux pane id");
	const result = await run({
		...(target !== undefined ? { target } : {}),
		script: PROBE_SCRIPT,
		args: [terminalId],
		timeoutMs: 10_000,
	});
	const parsed = parseProbe(result.stdout);
	// an answer without its `end` line was cut off: what is missing may be the very pane or registry file that mattered
	if (!parsed.complete)
		throw new NeoError("UNAVAILABLE", "The machine's answer was cut");
	return resolveProbe(parsed, prefer);
}
