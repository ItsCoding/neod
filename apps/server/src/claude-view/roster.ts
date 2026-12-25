import { NeoError } from "@neo/shared";
import {
	LONG_DIR_SECTION,
	type ProbeOutput,
	type ProbePane,
	type ProbeSections,
	type Resolved,
	type RunScript,
	readSection,
	resolveProbe,
	TERMINAL_ID,
} from "./probe.js";

// One look per machine instead of one per terminal tab: a fixed program lists every neo tmux pane, the live registry and the
// process table at once (one ssh), and the answer is cached for a few seconds. Each terminal session's probe is then resolved
// from that one answer with the same pure functions as a single probe (probe.ts). No `claude` command is ever run.

export const ROSTER_TTL_MS = 10_000;
/** The most panes of the whole machine that are read. */
export const ROSTER_PANES_MAX = 256;

/**
 * No arguments. The sections come in this order, so an output that is cut off loses `ps` rows first. `tpane` lines: every pane of
 * neo's tmux server with the name of its session (`neo-<id>`), the pane's process, its id and the server's pid.
 */
export const ROSTER_SCRIPT = String.raw`tmux -L neo list-panes -a -F 'tpane #{session_name} #{pane_pid} #{pane_id} #{pid}' 2>/dev/null | head -n 256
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

export interface RosterOutput extends ProbeSections {
	/** The panes of each neo terminal session id (a team's teammates sit in split panes of the lead's session). */
	panes: Map<string, ProbePane[]>;
}

export function parseRoster(stdout: string): RosterOutput {
	const out: RosterOutput = {
		panes: new Map(),
		ps: [],
		registry: [],
		long: [],
		complete: false,
	};
	let count = 0;
	for (const line of stdout.split("\n")) {
		if (readSection(out, line) || !line.startsWith("tpane ")) continue;
		const [name = "", pid = "", id = "", server = "", ...more] = line
			.slice(6)
			.trim()
			.split(/\s+/);
		const terminalId = name.startsWith("neo-") ? name.slice(4) : "";
		if (!TERMINAL_ID.test(terminalId) || more.length > 0) continue;
		if (!/^\d+$/.test(pid) || Number(pid) <= 0) continue;
		if (!/^%\d{1,6}$/.test(id)) continue;
		if (count >= ROSTER_PANES_MAX) continue;
		count += 1;
		const list = out.panes.get(terminalId) ?? [];
		list.push({
			id,
			pid: Number(pid),
			serverPid:
				/^\d{1,10}$/.test(server) && Number(server) > 0 ? Number(server) : null,
		});
		out.panes.set(terminalId, list);
	}
	return out;
}

/** What a probe of this terminal session would have answered, from the roster's one look. */
export function resolveRoster(
	roster: RosterOutput,
	terminalId: string,
	prefer?: string,
): Resolved {
	const probe: ProbeOutput = {
		panes: roster.panes.get(terminalId) ?? [],
		ps: roster.ps,
		registry: roster.registry,
		long: roster.long,
		complete: roster.complete,
	};
	return resolveProbe(probe, prefer);
}

export interface RosterDeps {
	run: () => RunScript;
	clock?: () => number;
	ttlMs?: number;
}

interface Held {
	at: number;
	value: Promise<RosterOutput>;
}

/** One cached look per machine. `target` is the neo target name; "host" is the driver's own machine. */
export class Roster {
	#deps: RosterDeps;
	#held = new Map<string, Held>();

	constructor(deps: RosterDeps) {
		this.#deps = deps;
	}

	/**
	 * The roster of a machine: the cached one while it is younger than the ttl, else one ssh (concurrent callers share it). A
	 * failure (the machine does not answer, or its answer was cut off) is thrown and not cached.
	 */
	get(
		target: string,
		options: { fresh?: boolean } = {},
	): Promise<RosterOutput> {
		const now = (this.#deps.clock ?? Date.now)();
		const held = this.#held.get(target);
		// `fresh`: a look that starts now, whatever is cached (the push loop after an event: a cached look may predate it)
		if (
			!options.fresh &&
			held &&
			now - held.at < (this.#deps.ttlMs ?? ROSTER_TTL_MS)
		)
			return held.value;
		const value = this.#look(target);
		const entry: Held = { at: now, value };
		this.#held.set(target, entry);
		// a look that failed is not kept for the next caller
		value.catch(() => {
			if (this.#held.get(target) === entry) this.#held.delete(target);
		});
		return value;
	}

	/** Drops the kept look at a machine: the next caller looks again. */
	forget(target: string): void {
		this.#held.delete(target);
	}

	async #look(target: string): Promise<RosterOutput> {
		const result = await this.#deps.run()({
			...(target !== "host" ? { target } : {}),
			script: ROSTER_SCRIPT,
			timeoutMs: 10_000,
		});
		const parsed = parseRoster(result.stdout);
		if (!parsed.complete)
			throw new NeoError("UNAVAILABLE", "The machine's answer was cut");
		return parsed;
	}
}
