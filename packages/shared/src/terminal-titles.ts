// What a terminal session is called everywhere: tabs, sidebar, sessions list, window title and push texts.
import { defaultSessionName, type TerminalSession } from "./terminal.js";

export type TitledSession = Pick<
	TerminalSession,
	| "id"
	| "name"
	| "target"
	| "cwd"
	| "paneCommand"
	| "createdAt"
	| "state"
	| "named"
	| "repo"
>;

export interface SessionTitle {
	/** The title where the machine is said beside it (sidebar, sessions list). */
	name: string;
	/** The machine's label, when the title is a program. */
	subtitle?: string;
	/** The title where it stands alone (a tab, the window, a push): with the machine when two shown would be alike. */
	full: string;
}

/** A pane that runs one of these has nothing running: a shell waits. */
const SHELLS = new Set(
	"sh bash zsh fish dash ash ksh mksh hush yash tcsh csh nu pwsh elvish xonsh".split(
		" ",
	),
);
const PROGRAM_MAX = 32;
const PLACE_MAX = 40;

/** Another computer's words: no control characters or direction marks, and no longer than a title bears. */
const shown = (text: string, max: number): string =>
	text
		.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, "")
		.slice(0, max);

/** "program · repo" (without a repo, the folder); undefined: a shell waits, or neod cannot see into the session. */
function running(session: TitledSession): string | undefined {
	// no folder: a shell neod keeps itself (a container, a server without tmux), whose program it cannot see
	if (!session.cwd) return;
	const program = shown(session.paneCommand ?? "", PROGRAM_MAX);
	if (!program || SHELLS.has(program.replace(/^-/, ""))) return;
	const folder = session.cwd.split("/").filter(Boolean).at(-1) ?? "/";
	return `${program} · ${shown(session.repo || folder, PLACE_MAX)}`;
}

/** A name neod made up: "Session abcd", or the machine's label, alone or numbered. */
function isAutomatic(session: TitledSession, label: string | undefined) {
	if (session.name === defaultSessionName(session.id)) return true;
	if (label === undefined) return false;
	const base = label.slice(0, 60);
	return (
		session.name === base ||
		(session.name.startsWith(`${base} `) &&
			/^\d+$/.test(session.name.slice(base.length + 1)))
	);
}

/**
 * The titles of `sessions` (all of them, so a number stays with its session wherever it is shown). A name the owner gave
 * stays; else a running program names the session, else its machine. `ids`: the sessions that stand side by side (the open
 * tabs); only among those is the machine added to a title that is not the only one.
 */
export function sessionTitles(
	sessions: readonly TitledSession[],
	labelOf: (target: string) => string | undefined,
	ids?: Iterable<string>,
): Map<string, SessionTitle> {
	// running ones take the low numbers, then by age
	const ordered = [...sessions].sort(
		(a, b) =>
			Number(a.state === "ended") - Number(b.state === "ended") ||
			a.createdAt - b.createdAt ||
			a.id.localeCompare(b.id),
	);
	const entries = ordered.map((session) => {
		const label = labelOf(session.target);
		const owned = session.named ?? !isAutomatic(session, label);
		const program = owned ? undefined : running(session);
		return { session, label, owned, program };
	});
	const taken = new Set(
		entries.filter((e) => e.owned).map((e) => e.session.name),
	);
	const counts = new Map<string, number>();
	const named = entries.map(({ session, label, owned, program }) => {
		const base = owned ? undefined : (program ?? label);
		if (base === undefined) return { session, label, name: session.name };
		// shells are alike by what they are called; the same program in the same folder only on the same machine
		const key = program ? `${session.target}\n${base}` : base;
		let n = counts.get(key) ?? 0;
		let name: string;
		do {
			n += 1;
			name = n === 1 ? base : `${base} ${n}`;
		} while (taken.has(name));
		counts.set(key, n);
		return {
			session,
			label,
			name,
			...(program && label ? { subtitle: label } : {}),
		};
	});

	const side = ids === undefined ? undefined : new Set(ids);
	const beside = named.filter((e) => !side || side.has(e.session.id));
	const alike = new Map<string, number>();
	for (const { name } of beside) alike.set(name, (alike.get(name) ?? 0) + 1);
	const used = new Map<string, number>();
	const full = new Map<string, string>();
	for (const { session, label, name } of beside) {
		if ((alike.get(name) ?? 0) < 2 || !label) continue;
		const long = `${name} · ${label}`;
		const n = (used.get(long) ?? 0) + 1;
		used.set(long, n);
		full.set(session.id, n === 1 ? long : `${long} ${n}`);
	}
	return new Map(
		named.map(({ session, name, subtitle }) => [
			session.id,
			{
				name,
				...(subtitle ? { subtitle } : {}),
				full: full.get(session.id) ?? name,
			},
		]),
	);
}
