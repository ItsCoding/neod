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
	| "number"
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

/** True where something else than a waiting shell runs in the pane. */
export const hasProgram = (paneCommand: string | null): boolean =>
	!!paneCommand && !SHELLS.has(paneCommand.replace(/^-/, ""));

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

/** "base", or "base n" from the second on: the first such name from `from` on that is not in `taken`. */
function numbered(base: string, from: number, taken: ReadonlySet<string>) {
	let n = from;
	let name = n > 1 ? `${base} ${n}` : base;
	while (taken.has(name)) name = `${base} ${++n}`;
	return name;
}

/**
 * The titles of `sessions` (all of them: whether a program's title needs its number is a question about the others). A name
 * the owner gave stays; else a running program names the session, else its machine. A number is the session's own
 * (`TerminalSession.number`) and never changes while it runs; whether a title says it, or has to step over another one,
 * depends on the other sessions. `ids`: the sessions that stand side by side (the open tabs); only among those is the machine
 * added to a title that is not the only one.
 */
export function sessionTitles(
	sessions: readonly TitledSession[],
	labelOf: (target: string) => string | undefined,
	ids?: Iterable<string>,
): Map<string, SessionTitle> {
	// by age, not by state: of two alike titles the older keeps the plain one, ended or not
	const ordered = [...sessions].sort(
		(a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
	);
	const entries = ordered.map((session) => {
		const label = labelOf(session.target);
		const owned = session.named ?? !isAutomatic(session, label);
		const program = owned ? undefined : running(session);
		return { session, label, owned, program };
	});
	const owners = new Set(
		entries.filter((e) => e.owned).map((e) => e.session.name),
	);
	// the same program in the same folder on the same machine
	const programs = new Map<string, number>();
	const keyOf = (target: string, program: string) => `${target}\n${program}`;
	for (const { session, program } of entries)
		if (program) {
			const key = keyOf(session.target, program);
			programs.set(key, (programs.get(key) ?? 0) + 1);
		}
	const plain = (base: string, n: number) => (n > 1 ? `${base} ${n}` : base);
	/** The numbers the waiting shells of a label hold. */
	const held = new Map<string, number[]>();
	for (const { session, label, owned, program } of entries)
		if (!owned && !program && label !== undefined)
			held.set(label, [...(held.get(label) ?? []), session.number ?? 1]);
	const named = entries.map(({ session, label, owned, program }) => {
		const base = owned ? undefined : (program ?? label);
		if (base === undefined)
			return { session, label, owned, name: session.name };
		// a waiting shell always says its number, a program only beside another one like it
		const own =
			!program || (programs.get(keyOf(session.target, program)) ?? 0) > 1
				? (session.number ?? 1)
				: 1;
		// a shell that steps over the owner's name does not land on another shell's number
		const others = program
			? []
			: (held.get(base) ?? []).filter((n) => n !== own);
		return {
			session,
			label,
			owned,
			// what the owner called a session is not taken by an automatic name
			name: numbered(
				base,
				own,
				new Set([...owners, ...others.map((n) => plain(base, n))]),
			),
			...(program && label ? { subtitle: label } : {}),
			...(program ? {} : { shell: base }),
		};
	});

	const side = ids === undefined ? undefined : new Set(ids);
	const beside = named.filter((e) => !side || side.has(e.session.id));
	const alike = new Map<string, number>();
	for (const { name } of beside) alike.set(name, (alike.get(name) ?? 0) + 1);
	const isAlike = (e: { name: string }) => (alike.get(e.name) ?? 0) > 1;
	const taken = new Set(beside.filter((e) => !isAlike(e)).map((e) => e.name));
	const full = new Map<string, string>();
	// the owner's names come first: they keep the plain form
	for (const e of beside
		.filter(isAlike)
		.sort((a, b) => Number(b.owned) - Number(a.owned))) {
		// a shell's title is the machine already; another number tells it apart
		const long =
			e.shell || !e.label || e.name === e.label
				? (e.shell ?? e.name)
				: `${e.name} · ${e.label}`;
		const from = e.shell ? (e.session.number ?? 1) : 1;
		const title = numbered(long, from, taken);
		taken.add(title);
		full.set(e.session.id, title);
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
