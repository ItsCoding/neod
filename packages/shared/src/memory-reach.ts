// Which places a shell command reaches, for the rule that only a command that stays inside its project is sent with more than its
// program's name. Built the other way round from a search for bad signs: a command counts as understood only when the shell's
// grammar (memory-shell) reads all of it, every program in it is in the table below, and every word is known to be harmless there
// or a path. Everything else is "not understood", and the caller then sends the name of a well-known program and nothing else.
//
// Pure: the disk is asked by the caller, who judges every path named here. This file is copied as it is into the Claude Code mod.

import { readCode } from "./memory-code.js";
import { isSecretFile, namesSecretPath } from "./memory-secrets.js";
import {
	type Chain,
	type Command,
	type Redirect,
	readShell,
	type Word,
} from "./memory-shell.js";

/** One place a command names. */
export interface Reach {
	/** Absolute, `.` and `..` resolved. */
	path: string;
	/**
	 * `sure`: it is a path. The others may be a pattern, an address or a piece of text as well: `quoted` counts when its first
	 * folder is on the computer, `inner` (a slash inside a word) when its first two are.
	 */
	how: "sure" | "quoted" | "inner";
	/** The written word looks like a file's name, so that a secret file's name counts even where no such file is. */
	named: boolean;
	/** Where it is a folder, the program goes through what lies below it. */
	walks?: boolean;
	/** The program goes where links lead. */
	follows?: boolean;
	/** What files hold is read and may be printed. */
	reads?: boolean;
	/** `path` is the fixed beginning of a pattern of file names; this is the rest of it. */
	pattern?: string;
	/** `./internal/...`: packages of source code, whatever their folders are called. */
	packages?: boolean;
	/** The folder the command runs in, gone through because (or where) none of these is there. */
	unless?: string[];
	/** A `..` comes behind it: where it is a link, that is another folder than the words say. */
	up?: boolean;
}

export interface Reading {
	/** The folders the shell may be in when the command is done; empty where it is not understood. */
	ends: string[];
	/** The program's name as it may be shown: one of a fixed list, or `a command`. */
	program: string;
	/** False: nothing but the program's name may be sent. */
	understood: boolean;
	reaches: Reach[];
	/** Files a program looks for upwards from where it runs: found outside the project only, it works on something else. */
	above: { from: string; markers: readonly string[] }[];
	/** It prints variables or a filled-in configuration: its output is not sent. */
	bare: boolean;
}

export interface Where {
	cwd: string;
	/** What `~` and `$HOME` mean; "": not known. */
	home: string;
	/** The project's folder around `cwd`. */
	root: string;
	/** The system's temporary folders. */
	temps?: readonly string[];
}

/** In place of a program that is not on the list. */
export const A_COMMAND = "a command";

const TEMPS = [
	"/tmp",
	"/var/tmp",
	"/private/tmp",
	"/private/var/tmp",
	"/var/folders",
	"/private/var/folders",
	"/dev/shm",
];
const DEVICES = /^\/dev\/(?:null|zero|stdin|stdout|stderr|tty|random|urandom)$/;
/** Where programs lie that are in the table under their own name. */
const PROGRAM_FOLDERS =
	/^(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/s?bin\/([^/]+)$/;
/** Programs a project brings along. */
const OWN_PROGRAMS =
	/(?:^|\/)(?:node_modules\/\.bin|(?:\.?venv|env)\/bin|vendor\/bin)\/([^/]+)$/;

/** A project's own starter of a program, which is told the same words. */
const STARTERS = /(?:^|\/)(?:(gradle|mvn)w|bin\/(rails|rake))$/;

/**
 * Words with which a program shows the environment, its settings with what they hold, or secrets it keeps itself: the command
 * then goes without what it printed.
 */
const SHOWS: Readonly<Record<string, RegExp>> = (() => {
	const scripts = /^(?:env|printenv|set)$/;
	const make = /^-[a-zA-Z]*p|^--print-d(?!ir)/;
	const rails =
		/credential|secret|encrypted|^(?:c|console|r|runner|db|dbconsole)$/;
	return {
		npm: scripts,
		pnpm: scripts,
		yarn: scripts,
		bun: scripts,
		make,
		gmake: make,
		just: /^--(?:evaluate|dump)/,
		tox: /^--show-?config|^config$/,
		gradle: /(?:^|:)properties$|^credentials|^-[a-zA-Z]*d$|^--debug$/,
		mvn: /help:|^-[a-zA-Z]*X|^--debug$/,
		ant: /^-(?:d|debug|diagnostics)$/,
		sbt: /credential|^eval|sys\.(?:env|props)/i,
		dotnet: /^(?:user-secrets|nuget)$/,
		rails,
		rake: rails,
		mix: /^(?:hex\..*|run|phx\.gen\.secret)$/,
		php: /^(?:env|config|db|debug|secrets|about|tinker|key)(?::|$)/,
		cypress: /^info$/,
	};
})();

const REACHES_MAX = 600;
const FOLDERS_MAX = 20;
const STEPS_MAX = 3_000;
const PATH_MAX = 4_096;
const CHOICES_MAX = 64;

class NotUnderstood extends Error {}
const fail: () => never = () => {
	throw new NotUnderstood();
};

/** Stands in a text for what nobody can know. */
const HOLE = "\uFFFC";

/** One word as a program gets it. */
interface Arg {
	text: string;
	/** Where the first sign of a pattern stands that the shell fills in; -1: none. */
	glob: number;
	/** It begins inside quotes. */
	quoted: boolean;
	/** It begins with the home folder or `$PWD`: a path, quoted or not. */
	path: boolean;
	/** Holds what comes from elsewhere on the computer (a list of all processes, say). */
	foreign: boolean;
	/** Holds a variable the command did not set itself. */
	env: boolean;
	/** Holds something unknown outside quotes: the shell may make several words of it. */
	loose: boolean;
}

const arg = (text: string, more: Partial<Arg> = {}): Arg => ({
	text,
	glob: -1,
	quoted: false,
	path: false,
	foreign: false,
	env: false,
	loose: false,
	...more,
});
const holed = (a: Arg) => a.text.includes(HOLE);
/** The rest of a word from `at` on, as a word. */
const from = (a: Arg, at: number): Arg => ({
	...a,
	text: a.text.slice(at),
	glob: a.glob < at ? -1 : a.glob - at,
	path: at === 0 && a.path,
	quoted: at > 0 || a.quoted,
});

interface State {
	/** The folders the next command may run in. */
	folders: string[];
	vars: Map<string, Arg[]>;
}

interface Fed {
	/** What is fed in comes from the program before it, or a file. */
	piped: boolean;
	/** A text written out in the command. */
	text?: string;
}

/** One program with its words. */
interface Run {
	ev: Evaluator;
	args: Arg[];
	state: State;
	fed: Fed;
}
type Rule = (run: Run) => void;

interface Judging {
	walks?: boolean;
	follows?: boolean;
	reads?: boolean;
	/** The program reads patterns itself, also those in quotes. */
	patterns?: boolean;
	/** Only written to: a temporary file may be. */
	writes?: boolean;
	/** What it cannot be told of is let through: the program prints nothing of its words. */
	silent?: boolean;
}

/** What ends or begins a path inside a word. */
const SEPARATOR = /[\s'"`()<>|;,={}:@&#![\]]/;
/** Addresses of the web and of git, whose slashes are no folders. `file:` is none of them. */
const ADDRESS = /^(?:https?|wss?|git|ssh|git\+ssh):\/\//i;
/** A part of a pattern that can stand for `..`. */
const UPWARDS = /^\.(?:$|[.*?[])/;

/** `path` against `folder`; what stands before a `..`, which may be a link, goes to `also`. */
function resolved(path: string, folder: string, also: string[]): string {
	const out: string[] = [];
	const whole = path.startsWith("/") ? path : `${folder}/${path}`;
	let named = false;
	for (const part of whole.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (named) also.push(`/${out.join("/")}`);
			named = false;
			out.pop();
		} else {
			out.push(part);
			named = true;
		}
	}
	return `/${out.join("/")}`;
}

const within = (path: string, folder: string) =>
	path === folder ||
	path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

class Evaluator {
	readonly reaches = new Map<string, Reach>();
	readonly above: Reading["above"] = [];
	bare = false;
	foreign = false;
	/**
	 * Files in a temporary folder that hold what this very command wrote, with the text where that is known. Only while that is
	 * certain: where the writing may not have happened, the file may still hold what another project left there.
	 */
	private wrote = new Map<string, string | null>();
	/** Those of them that are written whether the command that writes succeeds or not (`>` empties its file first). */
	private always = new Set<string>();
	/** Whether nothing can keep the command at hand from being started at all. */
	private starts = true;
	/** The same for a program that writes its files itself. */
	plain = false;
	private readonly temps: readonly string[];
	private steps = 0;

	constructor(readonly where: Where) {
		this.temps = [...TEMPS, ...(where.temps ?? [])];
	}

	// ------------------------------------------------------------------------------------------------------------- commands

	run(chains: Chain[], state: State): void {
		for (const chain of chains) {
			const seen = new Set(state.folders);
			const before = new Set(state.vars.keys());
			const start = new Map(this.wrote);
			let first = start;
			let either = false;
			for (const [index, { commands, then, not }] of chain.entries()) {
				const always = this.always;
				this.always = new Set();
				this.pipe(commands, state);
				// the first one runs for certain, those behind `&&` and `||` do not
				if (index === 0 && !chain.at(-1)?.apart) {
					first = this.kept(start);
					for (const path of this.always) always.add(path);
				}
				this.always = always;
				for (const folder of state.folders) seen.add(folder);
				if (seen.size > FOLDERS_MAX) fail();
				// from the first `||` or `!` on, any of the commands before may have failed or not have run
				either ||= then === "||" || not === true;
				if (either) {
					state.folders = [...seen];
					this.maybe(state, before);
					this.wrote = new Map(first);
				}
			}
			this.wrote = new Map(first);
			// without `&&` a change of folder may have failed, and the next command runs where this one did
			state.folders = [...seen];
			if (chain.length > 1) this.maybe(state, before);
		}
	}

	/** What was written before, and what was since written for certain. */
	private kept(before: ReadonlyMap<string, string | null>) {
		const out = new Map(before);
		for (const path of this.always) out.set(path, this.wrote.get(path) ?? null);
		return out;
	}

	/** Runs something that may not run, or not to its end: what it writes counts within it only. */
	private within(run: () => void): void {
		const { wrote, always } = this;
		this.wrote = new Map(wrote);
		this.always = new Set();
		run();
		this.wrote = wrote;
		this.always = always;
	}

	/** Variables that were perhaps not set hold what they held before the command, which nobody knows. */
	private maybe(state: State, before: ReadonlySet<string>): void {
		for (const [name, values] of state.vars)
			if (!before.has(name) && !values.some(holed))
				state.vars.set(name, [...values, arg(HOLE, { env: true })]);
	}

	private copy = (state: State): State => ({
		folders: [...state.folders],
		vars: new Map(state.vars),
	});

	private pipe(commands: Command[], state: State): void {
		if (commands.length > 1) {
			// they run side by side: none can count on what another one writes
			const before = this.wrote;
			const after = new Map(before);
			for (const i of commands.keys()) {
				this.wrote = new Map(before);
				this.part(commands, i, state);
				for (const path of this.always) after.set(path, null);
			}
			this.wrote = after;
		} else this.part(commands, 0, state);
	}

	private part(commands: Command[], i: number, state: State): void {
		const command = commands[i] as Command;
		const last = i === commands.length - 1;
		// some shells run the last part of a pipe themselves, so what it sets may stay
		const own = last ? state : this.copy(state);
		const folders = [...state.folders];
		this.command(command, own, { piped: i > 0 });
		if (last && commands.length > 1)
			state.folders = [...new Set([...folders, ...state.folders])];
	}

	private command(command: Command, state: State, fed: Fed): void {
		if (++this.steps > STEPS_MAX) fail();
		if (command.is === "simple") {
			this.simple(command, state, fed);
			return;
		}
		this.starts = true;
		this.redirect(command.redirects, state, fed);
		if (command.is === "test") {
			// a pattern to compare with, not one of file names
			for (const word of command.words)
				for (const value of this.expand(word, state))
					if (value.glob < 0) this.judge(value, state, { silent: true });
		} else if (command.is === "group") {
			if (command.sub)
				this.within(() => this.run(command.body, this.copy(state)));
			else this.run(command.body, state);
		} else if (command.is === "either") {
			const before = new Set(state.vars.keys());
			const folders = new Set(state.folders);
			// twice, so that what a loop sets is there when it begins again
			for (let round = 0; round < 2; round++)
				for (const part of command.parts) {
					this.within(() => this.run(part, state));
					for (const folder of state.folders) folders.add(folder);
					state.folders = [...folders];
				}
			this.maybe(state, before);
		} else {
			const before = new Set(state.vars.keys());
			const folders = new Set(state.folders);
			const values = command.words.flatMap((word) => this.expand(word, state));
			for (const value of values) this.named(value, state);
			for (let round = 0; round < 2; round++)
				for (const value of values) {
					state.vars.set(command.name, [value]);
					this.within(() => this.run(command.body, state));
					for (const folder of state.folders) folders.add(folder);
					state.folders = [...folders];
				}
			state.vars.set(command.name, values.length > 0 ? values : [arg(HOLE)]);
			this.maybe(state, before);
		}
	}

	private simple(
		command: Extract<Command, { is: "simple" }>,
		state: State,
		fed: Fed,
	): void {
		// zsh does not start a command whose pattern finds nothing or whose `=name` is no program, no shell one that divides by zero
		this.starts =
			command.words.length > 0 &&
			![...command.words, ...command.sets.map((s) => s.value)].some(
				([first, ...more]) =>
					(first?.is === "text" && !first.quoted && first.text[0] === "=") ||
					[first, ...more].some((p) => p?.is === "glob" || p?.is === "number"),
			);
		const given = this.redirect(command.redirects, state, fed);
		for (const { name, value } of command.sets) {
			if (command.words.length > 0) this.setting(name);
			for (const one of this.expand(value, state)) {
				if (command.words.length > 0) this.judge(one, state, { silent: true });
				else {
					this.named(one, state);
					this.set(state, name, one);
				}
			}
		}
		const choices = command.words.map((word) => this.expand(word, state));
		if (choices.length === 0) return;
		let lines: Arg[][] = [[]];
		for (const choice of choices) {
			// (one choice is the usual case, and a command may have thousands of words)
			if (choice.length === 1)
				for (const line of lines) line.push(choice[0] as Arg);
			else lines = lines.flatMap((line) => choice.map((one) => [...line, one]));
			if (lines.length > CHOICES_MAX) fail();
		}
		this.plain = command.redirects.length === 0 && this.starts;
		for (const line of lines) this.dispatch(line, state, given);
	}

	set(state: State, name: string, value: Arg): void {
		if (REFUSED_SETTINGS.test(name)) fail();
		const have = state.vars.get(name) ?? [];
		if (have.length >= 20) fail();
		if (!have.some((v) => v.text === value.text && v.glob === value.glob))
			state.vars.set(name, [...have, value]);
	}

	/** A variable handed to a program, which may read it as a setting. */
	setting(name: string): void {
		if (REFUSED_SETTINGS.test(name)) fail();
	}

	/** Reads and writes of `<` and `>`; what is fed to the command. */
	private redirect(redirects: Redirect[], state: State, fed: Fed): Fed {
		let given = fed;
		// what is fed in first: `cat > file <<EOF` writes it
		const feeds = (sign: string) => sign.startsWith("<<");
		for (const { sign, word } of [
			...redirects.filter((r) => feeds(r.sign)),
			...redirects.filter((r) => !feeds(r.sign)),
		]) {
			const values = this.expand(word, state);
			if (sign === "<<" || sign === "<<<") {
				const [only] = values;
				given =
					values.length === 1 && only && !holed(only)
						? { piped: false, text: only.text }
						: { piped: true };
				if (values.some((v) => v.foreign)) this.foreign = true;
				continue;
			}
			for (const value of values) {
				if (holed(value) || value.glob >= 0 || value.text === "") fail();
				if (sign === "<") {
					given = { piped: true };
					this.path(value, state, { reads: true });
				} else
					this.write(value, state, {
						text: sign === ">" ? (given.text ?? null) : null,
						adds: sign === ">>",
						always: this.starts,
					});
				// where this one fails, those behind it are not opened
				this.starts = false;
			}
		}
		return given;
	}

	/** Every way a word may read once the shell has filled it in. */
	private expand(word: Word, state: State): Arg[] {
		let out: Arg[] = [arg("")];
		for (const [index, part] of word.entries()) {
			let pieces: Arg[];
			switch (part.is) {
				case "text":
					pieces = [arg(part.text, { quoted: part.quoted })];
					break;
				case "glob":
					pieces = [arg(part.text, { glob: 0 })];
					break;
				case "number":
					pieces = [arg("0")];
					break;
				case "home":
					if (this.where.home === "") fail();
					pieces = [arg(this.where.home, { path: true })];
					break;
				case "here":
					pieces = state.folders.map((folder) => arg(folder, { path: true }));
					break;
				case "variable":
					pieces = (
						state.vars.get(part.name) ?? [arg(HOLE, { env: true })]
					).map((value) => {
						const cut = part.cut ? CUTS[part.cut](value) : value;
						// without quotes it falls apart at its spaces, and patterns in it are filled in
						return !part.quoted && /[\s*?[]/.test(cut.text) && cut.glob < 0
							? { ...cut, text: HOLE, path: false, loose: true }
							: {
									...cut,
									quoted: part.quoted && !cut.path,
									loose: !part.quoted && holed(cut),
								};
					});
					break;
				case "output":
					pieces = [this.output(part.of, part.quoted, state)];
					break;
			}
			out = out.flatMap((left) =>
				pieces.map((right) => ({
					text: left.text + right.text,
					glob:
						left.glob >= 0
							? left.glob
							: right.glob >= 0
								? left.text.length + right.glob
								: -1,
					quoted: index === 0 ? right.quoted : left.quoted,
					path: index === 0 ? right.path : left.path,
					foreign: left.foreign || right.foreign,
					env: left.env || right.env,
					loose: left.loose || right.loose,
				})),
			);
			if (out.length > CHOICES_MAX) fail();
		}
		return out;
	}

	/** `$(…)`: run where the command runs; what it prints is known in two cases only. */
	private output(of: Chain[], quoted: boolean, state: State): Arg {
		const outer = this.foreign;
		this.foreign = false;
		const { starts } = this;
		this.within(() => this.run(of, this.copy(state)));
		this.starts = starts;
		const { foreign } = this;
		this.foreign = outer;
		const pipeline = of.length === 1 && of[0]?.length === 1 ? of[0][0] : null;
		const only =
			pipeline?.commands.length === 1 ? pipeline.commands[0] : undefined;
		if (only?.is === "simple" && only.sets.length === 0) {
			const words = only.words.map((word) =>
				word.length === 1 && word[0]?.is === "text" ? word[0].text : HOLE,
			);
			const [body] = only.redirects;
			// `$(cat <<'EOF' … EOF)`: how a shell tool writes a long message
			if (words.join(" ") === "cat" && only.redirects.length === 1)
				if (body?.sign === "<<" && quoted) {
					const [text, ...more] = this.expand(body.word, state);
					if (text && more.length === 0) return { ...text, quoted: true };
				}
			if (only.redirects.length === 0) {
				if (words.join(" ") === "git rev-parse --show-toplevel")
					return arg(this.where.root, { path: true });
				if (words.join(" ") === "pwd" && state.folders.length === 1)
					return arg(state.folders[0] as string, { path: true });
			}
		}
		return arg(HOLE, { quoted, foreign, loose: !quoted });
	}

	// ------------------------------------------------------------------------------------------------------------- programs

	dispatch(line: Arg[], state: State, fed: Fed): void {
		if (++this.steps > STEPS_MAX) fail();
		const [called, ...args] = line;
		if (!called || holed(called) || called.glob >= 0) fail();
		let name = called.text;
		if (name.includes("/")) {
			const system = PROGRAM_FOLDERS.exec(name)?.[1];
			const own = OWN_PROGRAMS.exec(name)?.[1];
			if (system !== undefined) name = system;
			else {
				this.path(called, state, { reads: true });
				if (own === undefined) {
					const text = this.written(called, state);
					// a script this command wrote itself is read like the command
					if (text !== undefined) {
						this.shell(text, state);
						return;
					}
					const starts = STARTERS.exec(name)?.slice(1).find(Boolean);
					if (starts) this.showing(starts, args);
					for (const one of args) this.judge(one, state, {});
					return;
				}
				name = own;
			}
		}
		const rule = Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name] : undefined;
		if (!rule) fail();
		this.showing(name, args);
		// whatever a word is to the program, the shell puts names of files there
		for (const one of args)
			if (one.glob >= 0) this.judge(one, state, { silent: true });
		rule({ ev: this, args, state, fed });
	}

	private showing(name: string, args: readonly Arg[]): void {
		const shows = Object.hasOwn(SHOWS, name) ? SHOWS[name] : undefined;
		if (shows && args.some((a) => holed(a) || shows.test(a.text)))
			this.bare = true;
	}

	/** A script given as text. */
	shell(text: string | null, state: State): void {
		const chains = text === null ? null : readShell(text);
		if (!chains) fail();
		this.within(() => this.run(chains, this.copy(state)));
	}

	/** The text of a file this command wrote; null: it wrote it and the text is not known; undefined: it did not. */
	written(file: Arg, state: State): string | null | undefined {
		const texts = new Set(
			state.folders.map((f) => this.wrote.get(resolved(file.text, f, []))),
		);
		const [text] = texts;
		return texts.has(undefined) ? undefined : texts.size > 1 ? null : text;
	}

	/** `$NAME` a program sets, whatever it puts there. */
	unknown(state: State, name: string): void {
		this.set(state, name, arg(HOLE));
	}

	lookup(state: State, markers: readonly string[]): void {
		for (const from of state.folders) this.above.push({ from, markers });
	}

	// ---------------------------------------------------------------------------------------------------------------- words

	private put(reach: Reach): void {
		if (DEVICES.test(reach.path)) return;
		if (reach.path.length > PATH_MAX) fail();
		const key = JSON.stringify(reach);
		if (this.reaches.has(key)) return;
		if (this.reaches.size >= REACHES_MAX) fail();
		this.reaches.set(key, reach);
	}

	private isTemp = (path: string) =>
		this.temps.some((temp) => within(path, temp));

	/** A file only written to. `adds`: behind what it holds; `always`: also when the command then fails. */
	write(
		file: Arg,
		state: State,
		{
			text = null,
			adds = false,
			always = false,
		}: { text?: string | null; adds?: boolean; always?: boolean } = {},
	): void {
		if (holed(file) || file.glob >= 0) fail();
		const paths = state.folders.map((f) => resolved(file.text, f, []));
		if (paths.every((path) => this.isTemp(path)) && !this.secret(file.text)) {
			const [path, ...others] = new Set(paths);
			if (path === undefined || others.length > 0) return;
			if (adds && !this.wrote.has(path)) return;
			this.wrote.set(path, text);
			if (always) this.always.add(path);
			return;
		}
		this.path(file, state, {});
	}

	private secret = (written: string) =>
		/[./]/.test(written) && isSecretFile(written);

	/** A word that is a path and nothing else. */
	path(file: Arg, state: State, how: Judging): void {
		if (holed(file)) fail();
		if (file.glob >= 0) {
			this.judge(file, state, how);
			return;
		}
		this.lead(file.text, "sure", state.folders, how);
	}

	/** The folders the command works in when a program is told to go elsewhere first. */
	into(folder: Arg, state: State): void {
		if (holed(folder) || folder.glob >= 0) fail();
		this.path(folder, state, {});
		const led = state.folders.map((f) => resolved(folder.text, f, []));
		state.folders = [...new Set(led)];
	}

	private lead(
		piece: string,
		how: Reach["how"],
		folders: readonly string[],
		{ walks, follows, reads, writes }: Judging,
	): void {
		let path = piece;
		// in quotes the shell leaves it, and a program that is handed it may not
		const atHome = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(path)?.[0];
		let sure = how;
		if (atHome !== undefined) {
			if (this.where.home === "") fail();
			path = this.where.home + path.slice(atHome.length);
			sure = "sure";
		}
		const named =
			/[./]/.test(piece) || /^id_(?:rsa|ed25519|ecdsa|dsa)$/.test(piece);
		// Go's way of writing every package below a folder
		const below = path.endsWith("/...");
		if (below) path = path.slice(0, -"/...".length) || "/";
		for (const folder of folders) {
			const also: string[] = [];
			const found = resolved(path, folder, also);
			for (const prefix of also)
				this.put({ path: prefix, how: sure, named: false, up: true });
			if (this.isTemp(found)) {
				if (writes) continue;
				if (this.wrote.has(found) && !walks) continue;
			}
			this.put({
				path: found,
				how: sure,
				named: named && !below,
				...(below ? { packages: true } : {}),
				...(walks || below ? { walks: true } : {}),
				...(follows ? { follows: true } : {}),
				...(reads ? { reads: true } : {}),
			});
		}
	}

	private pattern(
		written: string,
		at: number,
		how: Reach["how"],
		state: State,
		{ walks, follows, reads }: Judging,
	): void {
		const parts = written.split("/");
		let index = 0;
		for (
			let length = 0;
			index < parts.length - 1 &&
			length + (parts[index] as string).length < at + 1;
			index++
		)
			length += (parts[index] as string).length + 1;
		if (!/[*?[]/.test(parts[index] as string))
			index = parts.findIndex((part) => /[*?[]/.test(part));
		if (index < 0) {
			this.lead(written, how, state.folders, {});
			return;
		}
		const rest = parts.slice(index);
		// a pattern may stand for `..`, and what comes behind it is then anywhere
		if (rest.some((part) => part === ".." || UPWARDS.test(part))) fail();
		const fixed =
			parts.slice(0, index).join("/") || (written.startsWith("/") ? "/" : ".");
		for (const folder of state.folders) {
			const also: string[] = [];
			const path = resolved(
				fixed.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, this.where.home),
				folder,
				also,
			);
			for (const prefix of also)
				this.put({ path: prefix, how, named: false, up: true });
			this.put({
				path,
				how,
				named: false,
				pattern: rest.join("/"),
				...(walks ? { walks: true } : {}),
				...(follows ? { follows: true } : {}),
				...(reads ? { reads: true } : {}),
			});
		}
	}

	/** A word that may hold paths: every part of it that can be one is looked at. */
	judge(word: Arg, state: State, how: Judging): void {
		let { text } = word;
		if (ADDRESS.test(text) && (word.quoted || !holed(word))) return;
		if (word.foreign && !how.silent) fail();
		if (holed(word)) {
			// (below a folder nobody knows, it can be anywhere)
			if (!how.silent || text.includes(`${HOLE}/`)) fail();
			// what is known of it still counts
			text = text.slice(0, text.indexOf(HOLE));
		}
		if (text === "" || text === "-" || text === "--") return;
		if (text.length > 20_000) fail();
		const signs = how.patterns ? /[*?]|\[[^\]]+\]/ : null;
		const glob = word.glob >= 0 ? word.glob : (signs?.exec(text)?.index ?? -1);
		const option = text.startsWith("-");
		// `--include=*.tsx`: the shell finds no such file, and there is no folder in it
		if (option && glob >= 0 && !/[/~]|\.\./.test(text)) return;

		const starts = new Set([0]);
		if (option && /^-[A-Za-z]./.test(text)) starts.add(2);
		let quiet = 0;
		/** Where the part that is being read began. */
		let begun = option ? 2 : 0;
		for (let i = 0; i < text.length; i++) {
			const start = i === 0 || SEPARATOR.test(text[i - 1] as string);
			if (start && ADDRESS.test(text.slice(i, i + 12))) {
				const stop = /[\s'"`<>|,;]/.exec(text.slice(i));
				quiet = stop ? i + stop.index : text.length;
			}
			if (i < quiet) continue;
			if (start && i > 0) {
				starts.add(i);
				begun = i;
			}
			const char = text[i];
			const before = text[i - 1] ?? "";
			// a slash inside what already begins as a path belongs to that path
			if (
				char === "/" &&
				!start &&
				before !== "/" &&
				!(begun === 0 && word.path) &&
				!/[/~.$]/.test(text[begun] ?? "")
			)
				starts.add(i);
			// `-C../x`, `r../x`; `main..HEAD` and `main..` are none
			if (
				char === "." &&
				text[i + 1] === "." &&
				!start &&
				before !== "." &&
				before !== "/" &&
				(/^\.\.\//.test(text.slice(i, i + 3)) ||
					(option &&
						(i + 2 === text.length || SEPARATOR.test(text[i + 2] as string))))
			)
				starts.add(i);
			if (char === "~" && option && /^~(?:\/|$)/.test(text.slice(i, i + 2)))
				starts.add(i);
		}
		if (starts.size > 400) fail();
		for (const start of starts) {
			if (start < quiet && ADDRESS.test(text.slice(start))) continue;
			const rest = text.slice(start);
			const stop = SEPARATOR.exec(rest)?.index ?? rest.length;
			const inner =
				start > 0 &&
				rest.startsWith("/") &&
				!(option && start === 2) &&
				!SEPARATOR.test(text[start - 1] as string);
			const sort: Reach["how"] = inner
				? "inner"
				: rest.startsWith("/") && (start > 0 || word.quoted) && !word.path
					? "quoted"
					: "sure";
			if (glob >= start) {
				// (`[` is a separating sign as well as a pattern's)
				const whole = glob <= start + stop || stop === rest.length;
				if (whole || start === 0)
					this.pattern(
						/\s/.test(rest) ? rest : rest.slice(0, stop === 0 ? 1 : undefined),
						glob - start,
						sort,
						state,
						how,
					);
				if (!whole)
					this.lead(rest.slice(0, stop), sort, this.bases(state), how);
				continue;
			}
			// what stands behind a pattern belongs to it
			if (glob >= 0 && start > glob) {
				if (/^\.\.(?:\/|$)/.test(rest)) fail();
				continue;
			}
			if (stop > 0)
				this.lead(rest.slice(0, stop), sort, this.bases(state, rest), how);
			// a name may hold any of the separating signs
			if (stop < rest.length && (start === 0 || /\/|^\.\./.test(rest)))
				this.lead(rest, sort, this.bases(state, rest), how);
		}
	}

	/** Folders a program was told of by an option: a `..` may be meant from there. */
	private told: string[] = [];
	private bases(state: State, piece = ""): readonly string[] {
		return this.told.length > 0 && /(?:^|\/)\.\.(?:\/|$)/.test(piece)
			? [...new Set([...state.folders, ...this.told])]
			: state.folders;
	}

	/** What a variable is given: a place it names counts, whether the variable is used or not. */
	private named(value: Arg, state: State): void {
		if (value.text.includes(`${HOLE}/`)) fail();
		if (!holed(value))
			this.judge({ ...value, quoted: !value.path }, state, { silent: true });
	}

	/** A word that is a text to its program, no path. */
	text(word: Arg | undefined): void {
		// (what the shell makes of a pattern in it is looked at where the program is started)
		if (word?.foreign || word?.loose) fail();
	}

	/** Every word of a program. */
	words(args: readonly Arg[], state: State, how: Judging): void {
		// `make -C sub X=../y`
		const upwards = args.filter((a) => /(?:^|[^.])\.\.(?:\/|$)/.test(a.text));
		this.told = [];
		if (upwards.length > 0)
			for (const word of args)
				if (!holed(word) && word.glob < 0 && word.text !== "")
					for (const piece of [
						word.text,
						word.text.slice(word.text.indexOf("=") + 1),
						word.text.replace(/^-[A-Za-z]/, ""),
					])
						for (const folder of state.folders)
							if (!piece.startsWith("-") && this.told.length < 60)
								this.told.push(resolved(piece, folder, []));
		for (const word of args) this.judge(word, state, how);
		this.told = [];
	}

	/** The folder a program runs in is gone through, unless one of the words names another. */
	here(args: readonly Arg[], state: State, how: Judging): void {
		const unless = args
			.filter((a) => !a.text.startsWith("-") && a.glob < 0 && !holed(a))
			.flatMap((a) => state.folders.map((f) => resolved(a.text, f, [])));
		for (const path of state.folders)
			this.put({
				path,
				how: "sure",
				named: false,
				walks: true,
				...(how.follows ? { follows: true } : {}),
				...(how.reads ? { reads: true } : {}),
				...(unless.length > 0 ? { unless } : {}),
			});
	}
}

/** What `${f%…}` and `${f#…}` leave. The pattern itself is not known here, only which end goes. */
const CUTS: Record<"end" | "start", (value: Arg) => Arg> = {
	// a shorter path begins with the same folders; as a pattern it stands for everything beside it
	end: (value) => {
		if (holed(value)) return value;
		const slash = value.text.lastIndexOf("/");
		if (value.glob >= 0 && value.glob < slash) return { ...value, text: HOLE };
		const folder = value.text.slice(0, slash + 1);
		return { ...value, text: `${folder}*`, glob: folder.length };
	},
	start: (value) => ({ ...value, text: HOLE, glob: -1, path: false }),
};

/** Variables that change what a program works on, or what the shell makes of the words that follow. */
const REFUSED_SETTINGS =
	/^(?:HOME|PWD|OLDPWD|CDPATH|PATH|IFS|ENV|SHELL\w*|BASH\w*|ZDOTDIR|PROMPT_COMMAND|LD_\w+|DYLD_\w+|GIT_\w+|GH_\w+|COMPOSE_\w+|DOCKER_\w+|KUBECONFIG|XDG_\w+|NODE_PATH|PYTHON(?:PATH|STARTUP|HOME)|PERL5?LIB|RUBY(?:LIB|OPT)|NODE_OPTIONS|npm_config_\w+|MAKEFLAGS|TMPDIR|REPLY|PS\d|PROMPT|RPROMPT|GLOBIGNORE|F?PATH|FIGNORE|AWK\w*PATH|(?:GREP|TAR|LS|JQ|RUBY|JAVA|JAVA_TOOL|MAVEN|GRADLE|SBT|ZIP|LESS)_?OPT(?:ION)?S?|LESS\w*|MAKEFILES|\w*PAGER|EDITOR|VISUAL|RIPGREP_CONFIG_PATH|NPM_CONFIG_\w+|GO(?:FLAGS|WORK|PATH|ROOT|ENV)|CARGO_\w+|RUSTC_\w+|UV_\w+|PIP_\w+|PYTEST_ADDOPTS|\w*RC|POSIXLY_CORRECT)$/;

// ---------------------------------------------------------------------------------------------------------- kinds of programs

const literal = (args: readonly Arg[]) => args.map((a) => a.text);
/** Long options that lead somewhere else. Most programs take the beginning of a long option for the whole. */
const LONG =
	"recursive dereference-recursive directories files0-from files-from compress-program from-file to-file file reference recurse-submodules submodule untracked no-index output global location prefix config netrc input-file execute check target-directory"
		.split(" ")
		.map((name) => `--${name}`);
const matches = (args: readonly Arg[], pattern: RegExp) =>
	args.some(({ text }) => {
		if (pattern.test(text)) return true;
		const written = /^--[a-z][a-z0-9-]*(?==|$)/.exec(text)?.[0];
		return (
			written !== undefined &&
			LONG.some((name) => name.startsWith(written) && pattern.test(name))
		);
	});

interface Files {
	/** Goes through folders: always, or with an option that matches. */
	walks?: true | RegExp;
	/** With no file or folder named it goes through the one it runs in. */
	here?: boolean;
	follows?: RegExp;
	/** Prints what files hold. */
	reads?: boolean;
	patterns?: boolean;
	/** Options that make it read more than its words say. */
	refuse?: RegExp;
	/** Options whose next word is a text, no path. */
	texts?: RegExp;
	/** Options with a name and a text behind them. */
	pairs?: RegExp;
	/** This many words that are no options come first and are no paths. */
	first?: number;
	/** With one of these the first word is a file as well. */
	unlessFirst?: RegExp;
	/** Options whose next word is a file it writes. */
	writes?: RegExp;
	above?: readonly string[];
}

/** A program whose words are files, folders and options. */
const files =
	(spec: Files = {}): Rule =>
	({ ev, args, state }) => {
		if (spec.refuse && matches(args, spec.refuse)) fail();
		const walks =
			spec.walks === true || (!!spec.walks && matches(args, spec.walks));
		const how: Judging = {
			walks,
			follows: !!spec.follows && matches(args, spec.follows),
			reads: spec.reads,
			patterns: spec.patterns,
		};
		let first =
			spec.unlessFirst && matches(args, spec.unlessFirst)
				? 0
				: (spec.first ?? 0);
		const judged: Arg[] = [];
		const operands: Arg[] = [];
		let ended = false;
		for (let i = 0; i < args.length; i++) {
			const word = args[i] as Arg;
			if (word.text === "--" && !ended) {
				ended = true;
				continue;
			}
			const option = !ended && word.text.startsWith("-") && word.text !== "-";
			if (option && spec.pairs?.test(word.text)) {
				ev.text(args[++i]);
				ev.text(args[++i]);
			} else if (option && spec.texts?.test(word.text)) ev.text(args[++i]);
			else if (option && spec.writes?.test(word.text)) {
				const file = args[++i];
				if (file) ev.write(file, state);
			} else if (!option && first > 0) {
				first--;
				ev.text(word);
			} else {
				judged.push(word);
				if (!option) operands.push(word);
			}
		}
		ev.words(judged, state, how);
		if (walks && spec.here) ev.here(operands, state, how);
		if (spec.above) ev.lookup(state, spec.above);
	};

/** What it prints is made of its words, or is a word or number of its own: any text may stand there. */
const says: Rule = ({ ev, args, state }) => {
	// `printf -v NAME`
	if (/^-v/.test(args[0]?.text ?? "")) fail();
	for (const word of args) {
		if (word.foreign) fail();
		// what a variable of the system holds may be a secret
		if (word.env) ev.bare = true;
		if (word.glob >= 0) ev.judge(word, state, {});
	}
};
/** Prints nothing of its words. */
const silent: Rule = () => {};
/** The same, with options that start nothing and set nothing. */
const quiet =
	(words: RegExp): Rule =>
	({ args }) => {
		if (args.some((a) => holed(a) || !words.test(a.text))) fail();
	};
const forgets: Rule = ({ ev, args, state }) => {
	for (const { text } of args)
		if (/^[A-Za-z_]\w*$/.test(text)) ev.unknown(state, text);
		else if (text !== "-v") fail();
};

/** What it prints is of the whole computer, or of all projects: to be used inside `kill $(…)`, not to be sent. */
const foreign: Rule = ({ ev, args, state }) => {
	ev.foreign = true;
	ev.words(args, state, { silent: true });
};

/** Runs what stands behind its own words. */
const inner = ({ ev, args, state, fed }: Run, at: number) => {
	if (at < args.length) ev.dispatch(args.slice(at), state, fed);
};

/** Starts another program: options (with a value where `valued` matches), then `plain` words of its own, then that program. */
const wrapper =
	(options: RegExp, valued?: RegExp, plain?: RegExp): Rule =>
	(run) => {
		let at = 0;
		for (; at < run.args.length; at++) {
			const { text } = run.args[at] as Arg;
			if (valued?.test(text)) at++;
			else if (!text.startsWith("-")) break;
			else if (!options.test(text)) fail();
		}
		if (plain?.test(run.args[at]?.text ?? "")) at++;
		else if (plain) fail();
		if (at >= run.args.length) fail();
		inner(run, at);
	};

/** The word at the first place that is no option; options before it must match. */
function command(
	args: readonly Arg[],
	options: RegExp,
	valued: RegExp,
): number {
	let at = 0;
	for (; at < args.length; at++) {
		const { text } = args[at] as Arg;
		if (!text.startsWith("-")) break;
		if (valued.test(text)) at++;
		else if (!options.test(text)) fail();
	}
	return at;
}

const NOTHING = /(?!)/;

// ------------------------------------------------------------------------------------------------------------- single programs

const cd: Rule = ({ ev, args, state }) => {
	const [target, ...more] = args.filter((a) => !/^-[LP]$/.test(a.text));
	if (more.length > 0 || target?.text === "-") fail();
	if (!target && ev.where.home === "") fail();
	ev.into(target ?? arg(ev.where.home, { path: true }), state);
};

const assigns: Rule = ({ ev, args, state }) => {
	let named = 0;
	for (const word of args) {
		const text = word.text;
		if (/^-[xgir]*$/.test(text)) continue;
		if (/^-p$/.test(text)) {
			ev.bare = true;
			continue;
		}
		const found = /^([A-Za-z_]\w*)(=)?/.exec(text);
		if (!found) fail();
		named++;
		const name = found[1] as string;
		if (found[2] === undefined) {
			if (text !== name) fail();
			continue;
		}
		const value = from(word, name.length + 1);
		ev.set(state, name, value);
		ev.judge(value, state, { silent: true });
	}
	// alone they print every variable
	if (named === 0) ev.bare = true;
};

const reads: Rule = ({ ev, args, state }) => {
	for (let i = 0; i < args.length; i++) {
		const { text } = args[i] as Arg;
		if (/^-[a-z]*[pdntN]$/.test(text)) i++;
		else if (/^-[rs]+$/.test(text)) continue;
		else if (/^[A-Za-z_]\w*$/.test(text)) ev.unknown(state, text);
		else fail();
	}
};

const setOptions: Rule = ({ ev, args }) => {
	if (args.length === 0) ev.bare = true;
	// (`-C`: `>` then leaves a file that is there as it is)
	for (const { text } of args)
		if (!/^[-+][a-zABD-Z]+$|^(?:pipefail|errexit|nounset|xtrace)$/.test(text))
			fail();
};

/** `source .venv/bin/activate`, and nothing else: what a script sets is not followed. */
const source: Rule = ({ ev, args, state }) => {
	const [file, ...more] = args;
	if (!file || more.length > 0) fail();
	if (!/(?:^|\/)bin\/activate(?:\.(?:fish|csh))?$/.test(file.text)) fail();
	ev.path(file, state, {});
};

const environment: Rule = (run) => {
	const { args, ev, state } = run;
	let at = 0;
	for (; at < args.length; at++) {
		const word = args[at] as Arg;
		const set = /^([A-Za-z_]\w*)=/.exec(word.text);
		if (set) {
			ev.setting(set[1] as string);
			ev.judge(from(word, set[0].length), state, { silent: true });
		} else if (word.text === "-u") at++;
		else if (word.text.startsWith("-") && word.text !== "-i") fail();
		else break;
	}
	if (at >= args.length) ev.bare = true;
	else inner(run, at);
};

const shell: Rule = ({ ev, args, state, fed }) => {
	let at = 0;
	for (; at < args.length; at++) {
		const { text } = args[at] as Arg;
		if (/^-[a-z]*c$/.test(text)) {
			const script = args[at + 1];
			if (!script || holed(script) || script.glob >= 0) fail();
			return ev.shell(script.text, state);
		}
		if (/^[-+][euxvlinho]+$/.test(text)) {
			if (text.endsWith("o")) at++;
		} else break;
	}
	const script = args[at];
	if (!script) return ev.shell(fed.text ?? null, state);
	if (script.text.startsWith("-")) fail();
	const written = ev.written(script, state);
	if (written !== undefined) return ev.shell(written, state);
	ev.path(script, state, { reads: true });
	ev.words(args.slice(at + 1), state, {});
};

/** Python and Node: a file of the project, a known module, or a small program that is read itself. */
function interpreter(
	language: "python" | "node",
	options: RegExp,
	valued: RegExp,
	inline: RegExp,
	modules?: Record<string, Rule>,
): Rule {
	return (run) => {
		const { ev, args, state, fed } = run;
		const code = (text: string | null | undefined) => {
			const named = text == null ? null : readCode(language, text);
			if (!named) fail();
			for (const file of named)
				ev.path(arg(file, { quoted: true }), state, { reads: true });
		};
		let at = 0;
		for (; at < args.length; at++) {
			const word = args[at] as Arg;
			const { text } = word;
			if (inline.test(text)) {
				const given = args[at + 1];
				if (!given || holed(given) || given.glob >= 0) fail();
				code(given.text);
				return ev.words(args.slice(at + 2), state, {});
			}
			if (modules && text === "-m") {
				const module = args[at + 1]?.text ?? "";
				const rule = Object.hasOwn(modules, module)
					? modules[module]
					: undefined;
				if (!rule) fail();
				return rule({ ...run, args: args.slice(at + 2) });
			}
			if (text === "-" || !text.startsWith("-")) break;
			if (valued.test(text)) {
				const value = args[++at];
				if (value) ev.judge(value, state, {});
			} else if (!options.test(text)) fail();
			else ev.judge(word, state, {});
		}
		const script = args[at];
		if (!script || script.text === "-") {
			// `python3 --version`
			if (!script && at > 0 && fed.text === undefined && !fed.piped) return;
			code(fed.text);
			return;
		}
		const written = ev.written(script, state);
		if (written !== undefined) code(written);
		else ev.path(script, state, { reads: true });
		ev.words(args.slice(at + 1), state, {});
	};
}

/** What a `sed` may do: choose, delete, count and replace lines. No reading, writing or running (`r`, `w`, `e`). */
const SED =
	/^\s*(?:(?:\d+|\$|\/(?:\\.|[^/\\\n])*\/I?)(?:\s*,\s*[+~]?(?:\d+|\$|\/(?:\\.|[^/\\\n])*\/I?))?\s*!?\s*)?(?:[pPdDqQ=nNgGhHx]\d*|s([/|#,:@!~%])(?:\\[\s\S]|(?!\1)[^\\])*\1(?:\\[\s\S]|(?!\1)[^\\])*\1[gpiIm\d]*|y\/(?:\\.|[^/\\])*\/(?:\\.|[^/\\])*\/|[aic]\\?[^\n]*)?\s*(?:[;\n]|$)/;

function harmlessSed(text: string): boolean {
	if (text.length > 4_000) return false;
	let rest = text;
	for (let n = 0; rest !== "" && n < 200; n++) {
		const found = SED.exec(rest);
		if (!found || found[0] === "") return false;
		rest = rest.slice(found[0].length);
	}
	return rest === "";
}

const sed: Rule = ({ ev, args, state }) => {
	const scripts: Arg[] = [];
	const rest: Arg[] = [];
	for (let i = 0; i < args.length; i++) {
		const word = args[i] as Arg;
		if (/^(?:-e|--expression)$/.test(word.text))
			scripts.push(args[++i] ?? fail());
		else if (word.text.startsWith("--expression="))
			scripts.push(from(word, 13));
		else if (/^-[a-zA-Z]*f|^--file/.test(word.text)) fail();
		else if (/^-[a-zA-Z]*e$/.test(word.text)) scripts.push(args[++i] ?? fail());
		else rest.push(word);
	}
	if (scripts.length === 0) {
		// `sed -i '' …`: an ending for the kept file, on macOS
		const at = rest.findIndex((a) => !a.text.startsWith("-") && a.text !== "");
		if (at < 0) fail();
		scripts.push(...rest.splice(at, 1));
	}
	for (const { text, glob } of scripts)
		if (text.includes(HOLE) || glob >= 0 || !harmlessSed(text)) fail();
	ev.words(rest, state, { reads: true });
};

/** Words of `awk` after which a value begins. */
const AWK_WORDS =
	/^(?:print|printf|return|in|else|do|case|exit|getline|length)$/;

/** An `awk` program without its texts, patterns and notes; null where it cannot be said which is which. */
function awkCode(text: string): string | null {
	let out = "";
	// what stands before a sign, blanks left out: its last sign, the word it ends, and whether a line ended since
	let last = "";
	let word = "";
	let line = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i] as string;
		if (char === "#") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
			line = true;
			continue;
		}
		if (/\s/.test(char)) {
			out += char;
			line ||= char === "\n";
			continue;
		}
		// a pattern stands where no value stands before it: elsewhere the sign divides
		const value = /[\w)\]"]/.test(last);
		if (char === "/" && last !== "") {
			// `print /x/` and `a++ / 2` look like the other one, and after a line's end it may be either
			if (
				(value && line) ||
				/[+-]/.test(last) ||
				AWK_WORDS.test(word.replace(/^\d+/, ""))
			)
				return null;
		}
		const pattern = char === "/" && !value;
		if (char !== '"' && !pattern) {
			const joined = /\w/.test(text[i - 1] ?? "") ? word : "";
			word = /\w/.test(char) ? (joined + char).slice(-20) : "";
			last = char;
			line = false;
			out += char;
			continue;
		}
		let end = i + 1;
		while (end < text.length && text[end] !== char) {
			if (text[end] === "\n") return null;
			// not every awk ends a pattern at a `/` in brackets
			if (pattern && text[end] === "[") {
				const close = text.indexOf("]", end + 2);
				if (close < 0 || text.slice(end, close).includes("/")) return null;
				end = close;
			}
			end += text[end] === "\\" ? 2 : 1;
		}
		if (end >= text.length) return null;
		out += " 0 ";
		last = "0";
		word = "";
		line = false;
		i = end;
	}
	return out;
}

/** An `awk` program that reads its input and nothing else: no `getline`, no pipe, no list of files, no variables of the system. */
function harmlessAwk(text: string): boolean {
	const bare = awkCode(text);
	if (bare === null) return false;
	// (`1system(…)`: a number ends where a letter begins)
	const words =
		/(?<![A-Za-z_])(?:getline|system|close|ENVIRON|ARGV|ARGC|ARGIND|PROCINFO|SYMTAB|FUNCTAB)\b/;
	// the kinds of awk do not agree on where a pattern begins: with a `/` in it, such a word may stand nowhere
	if (words.test(text.includes("/") ? text : bare)) return false;
	return !/["@]|(?<!\|)\|(?!\|)/.test(bare);
}

const awk: Rule = ({ ev, args, state }) => {
	let program: Arg | undefined;
	const rest: Arg[] = [];
	for (let i = 0; i < args.length; i++) {
		const word = args[i] as Arg;
		if (word.text === "-F") ev.text(args[++i]);
		else if (word.text === "-v") {
			const value = args[++i];
			if (value) ev.judge(value, state, { silent: true });
		} else if (/^-F./.test(word.text)) continue;
		else if (word.text.startsWith("-") && word.text !== "-") fail();
		else if (!program) program = word;
		else rest.push(word);
	}
	if (!program || holed(program) || program.glob >= 0) fail();
	if (!harmlessAwk(program.text)) fail();
	ev.words(rest, state, { reads: true });
};

/** `jq` and `yq`: the filter first, which cannot read files on its own but for a few words. */
const query: Rule = (run) => {
	// any of the words may be the filter
	if (
		matches(
			run.args,
			/\$ENV|\$__|(?:^|[^.\w"/])(?:env|import|include|load\w*|strenv|envsubst|input_filename)\b(?![\w./-])/,
		)
	)
		fail();
	files({
		reads: true,
		first: 1,
		unlessFirst: /^(?:-f|--from-file)$/,
		pairs: /^--arg(?:json)?$/,
		texts: /^--indent$/,
	})(run);
};

/** What may be done to each file a search finds: nothing that shows what is in it. */
const HARMLESS_EXEC =
	/^(?:rm|ls|echo|wc|stat|chmod|chown|touch|mkdir|file|du|basename|dirname|printf)$/;
const FIND_TEXT =
	/^-(?:i?name|i?path|i?wholename|i?regex|regextype|type|xtype|maxdepth|mindepth|size|[acm]time|[acm]min|perm|user|group|links|inum|printf)$/;
const FIND_ALONE =
	/^(?:-(?:not|o|or|a|and|prune|print|print0|empty|delete|quit|ls|depth|xdev|mount|executable|readable|writable|daystart|true|false|follow|noleaf|E|H|P|X|s|x)|[!(),])$/;

const find: Rule = ({ ev, args, state }) => {
	const how: Judging = {
		walks: true,
		// a program that is given a link goes where it leads
		follows: matches(args, /^-(?:L|follow|exec)$/),
	};
	const folders: Arg[] = [];
	let at = 0;
	for (; at < args.length; at++) {
		const word = args[at] as Arg;
		if (word.text === "-L") continue;
		if (/^[-!(),]/.test(word.text)) {
			if (!/^-[HPEXdsx]$/.test(word.text)) break;
		} else folders.push(word);
	}
	ev.words(folders, state, how);
	if (folders.length === 0) ev.here([], state, how);
	for (; at < args.length; at++) {
		const word = args[at] as Arg;
		if (FIND_ALONE.test(word.text)) continue;
		if (FIND_TEXT.test(word.text)) {
			const value = args[++at];
			// `-name *.py`: the names of files here
			if (value && value.glob >= 0) ev.judge(value, state, {});
			else if (!value || holed(value)) fail();
		} else if (word.text === "-exec") {
			if (!HARMLESS_EXEC.test(args[++at]?.text ?? "")) fail();
			for (at++; at < args.length; at++) {
				const one = args[at] as Arg;
				if (one.text === ";" || one.text === "+") break;
				if (one.text !== "{}") ev.judge(one, state, {});
			}
		} else if (/^-(?:newer|anewer|cnewer)$/.test(word.text)) {
			const value = args[++at];
			if (value) ev.path(value, state, {});
		} else fail();
	}
};

const GIT_COMMANDS = new Set(
	`add am apply bisect blame branch checkout cherry cherry-pick clean clone commit count-objects describe diff diff-tree fetch
	for-each-ref format-patch fsck gc grep init log ls-files ls-remote ls-tree merge merge-base mv name-rev notes pull push range-diff
	rebase reflog remote reset restore rev-list rev-parse revert rm shortlog show show-ref stash status switch symbolic-ref tag
	cat-file check-ignore version whatchanged`.split(/\s+/),
);
/** Options whose next word is a text: a message, somebody's name, what is looked for. */
const GIT_TEXTS =
	/^(?:-[a-zA-Z]*m|--message|--author|--date|--grep|--format|--pretty|--since|--until|--after|--before|-S|-G|--trailer|-n|--max-count)$/;
const GIT_TEXT =
	/^--(?:message|author|date|grep|format|pretty|since|until|after|before|trailer)=/;

/** Settings for one command that change how it looks, and not what it works on. */
const GIT_SETTING =
	/^(?:color\.[\w.]+|core\.(?:pager|quotepath|autocrlf|filemode|editor)|user\.(?:name|email)|(?:commit|tag)\.gpgsign|advice\.\w+|init\.defaultbranch|(?:pull|push|rebase|merge|fetch|log|gc|protocol)\.\w+|diff\.(?:renames|renamelimit|algorithm|context|colormoved))=(?:[\w,:%@+-][\w.,:%@+-]*)?$/i;
/** Another repository, by its address. */
const GIT_ADDRESS = /:\/\/|^[\w.-]+@[\w.-]+:|^[\w-]+(?:\.[\w-]+)+:|\.git\/?$/;

const git: Rule = ({ ev, args, state }) => {
	const own: State = { folders: [...state.folders], vars: state.vars };
	let at = 0;
	for (; at < args.length; at++) {
		const word = args[at] as Arg;
		if (word.text === "-C") ev.into(args[++at] ?? fail(), own);
		else if (word.text === "-c") {
			if (!GIT_SETTING.test(args[++at]?.text ?? "")) fail();
		} else if (
			/^--(?:no-pager|no-optional-locks|version|help)$/.test(word.text)
		)
			continue;
		else if (/^--(?:git-dir|work-tree)=/.test(word.text))
			ev.path(from(word, word.text.indexOf("=") + 1), own, {});
		else break;
	}
	const sub = args[at]?.text;
	if (sub === undefined) return;
	if (!GIT_COMMANDS.has(sub)) fail();
	const rest = args.slice(at + 1);
	if (matches(rest, /^--(?:recurse-submodules|submodule|no-index|output)/))
		fail();
	const judged: Arg[] = [];
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i] as Arg;
		if (GIT_TEXTS.test(word.text)) {
			ev.text(rest[++i]);
		} else if (GIT_TEXT.test(word.text)) ev.text(word);
		else judged.push(word);
	}
	if (/^(?:ls-remote|fetch|pull|push|remote)$/.test(sub))
		if (matches(judged, GIT_ADDRESS)) fail();
	// files git does not have either: like any other search through the folder
	const how: Judging = {
		reads: true,
		walks: sub === "grep" && matches(rest, /^--(?:untracked|no-exclude)/),
	};
	ev.words(judged, own, how);
	if (how.walks) ev.here([], own, how);
	if (sub !== "clone" && sub !== "init") ev.lookup(own, [".git"]);
};

const COMPOSE_FILES = [
	"compose.yaml",
	"compose.yml",
	"docker-compose.yaml",
	"docker-compose.yml",
];
const compose: Rule = ({ ev, args, state }) => {
	let at = 0;
	let given = false;
	for (; at < args.length; at++) {
		const { text } = args[at] as Arg;
		if (/^(?:-f|--file|--env-file)$/.test(text)) {
			given ||= !text.startsWith("--env");
			ev.path(args[++at] ?? fail(), state, {});
		} else if (/^--(?:profile|progress|ansi|parallel)$/.test(text)) at++;
		else if (/^--(?:profile|progress|ansi|parallel)=/.test(text)) continue;
		else if (text.startsWith("-")) fail();
		else break;
	}
	const sub = args[at]?.text ?? "";
	if (/^(?:config|convert)$/.test(sub)) ev.bare = true;
	else if (
		!/^(?:up|down|logs|ps|build|restart|stop|start|pull|push|images|create|rm|kill|pause|unpause|wait|port|version|top)$/.test(
			sub,
		)
	)
		fail();
	ev.words(args.slice(at + 1), state, {});
	if (!given) ev.lookup(state, COMPOSE_FILES);
};

const docker: Rule = (run) => {
	const { ev, args, state } = run;
	const [sub, second] = literal(args);
	if (sub === "compose") return compose({ ...run, args: args.slice(1) });
	if (sub === "--version" || sub === "version") return;
	if (sub === "build" || (sub === "buildx" && second === "build")) {
		const rest = args.slice(sub === "build" ? 1 : 2);
		return files({
			texts:
				/^(?:-t|--tag|--target|--platform|--build-arg|--label|--progress|--network)$/,
		})({ ...run, args: rest });
	}
	// what all projects run, and what is on the computer: names, not to be sent
	if (/^(?:ps|images|volume|network|stats|info|system)$/.test(sub ?? "")) {
		if (sub === "volume" || sub === "network" || sub === "system")
			if (!/^(?:ls|list|df)$/.test(second ?? "")) fail();
		ev.foreign = true;
		return ev.words(args.slice(1), state, { silent: true });
	}
	fail();
};

const GH_TEXTS =
	/^(?:-t|--title|-b|--body|-m|--milestone|--json|-q|--jq|--template|-l|--label|-a|--assignee|-S|--search|-L|--limit|-s|--state|--head|-H|--base|-B|-r|--reviewer|-w|--workflow|--notes|-n)$/;
/** `gh` in the repository it runs in; another one is named with `-R` or by an address. */
const gh: Rule = ({ ev, args, state }) => {
	const [group, sub] = literal(args);
	if (!/^(?:pr|issue|run|release|workflow|label)$/.test(group ?? "")) fail();
	if (!/^[a-z-]+$/.test(sub ?? "")) fail();
	const rest = args.slice(2);
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i] as Arg;
		if (/^(?:-R|--repo)/.test(word.text)) fail();
		if (GH_TEXTS.test(word.text)) {
			const value = rest[++i];
			ev.text(value);
			if (/\benv\b|\$ENV/.test(value?.text ?? "")) fail();
		} else if (/^(?:-F|--body-file|--notes-file|-D|--dir)$/.test(word.text))
			ev.path(rest[++i] ?? fail(), state, {});
		else if (!word.text.startsWith("-") && /[/#]/.test(word.text)) fail();
		else ev.judge(word, state, {});
	}
	ev.lookup(state, [".git"]);
};

const NPM_COMMANDS =
	/^(?:test|t|tst|start|stop|restart|run|run-script|build|install|i|ci|install-test|it|add|remove|uninstall|un|rm|update|up|upgrade|outdated|audit|ls|list|ll|why|explain|pack|version|view|info|show|dedupe|prune|rebuild|fund|ping|publish|patch|patch-commit|deploy|fetch|approve-builds|check|lint|format|dev|typecheck|workspaces|workspace)$/;
/** Settings, stores and accounts, which are the computer's and not the project's. */
const NPM_REFUSED =
	/^(?:config|c|get|set|store|env|root|prefix|bin|cache|login|logout|adduser|whoami|token|profile|link|ln|unlink|global|import|server|setup|self-update|completion|doctor|owner|access|org|team|search|create|init|x|repo|docs|bugs|edit|explore|npx|node|exec|dlx|help|cat-file|cat-index|find-hash|licenses|sbom|plugin|pm)$/;
const NPM_OPTIONS =
	/^(?:-[srwDEPOyqdv]+|--(?!global|location|userconfig|globalconfig|prefix|dir|cwd|shell-mode|package)[a-z][\w-]*(?:=.*)?)$/;
const NPM_VALUED = /^(?:-w|-F|--filter|--workspace|--reporter|--loglevel)$/;
const NPM_FOLDER = /^(?:-C|--dir|--prefix|--cwd)$/;
const MANIFEST = ["package.json"];

/** `npx`, `pnpm exec`, `yarn dlx`: only programs of the table. */
const fetched: Rule = (run) => {
	const at = command(
		run.args,
		/^(?:-y|--yes|--no|--no-install|-q|--quiet|-s|--silent|-r|--recursive|--bun|--|--parallel)$/,
		/^(?:-w|--workspace|--filter)$/,
	);
	if (at >= run.args.length) fail();
	const name = run.args[at] as Arg;
	// `vitest@latest`
	const bare = name.text.replace(/(?<=.)@[\w.^~-]+$/, "");
	if (bare.includes("/") && !SCOPED.has(bare)) fail();
	const known = SCOPED.get(bare) ?? bare;
	run.ev.dispatch(
		[{ ...name, text: known }, ...run.args.slice(at + 1)],
		run.state,
		run.fed,
	);
	run.ev.lookup(run.state, MANIFEST);
};
/** Well-known tools that go by another name in the registry. */
const SCOPED = new Map([
	["@biomejs/biome", "biome"],
	["@playwright/test", "playwright"],
	["typescript", "tsc"],
]);

const npm =
	(scripts: boolean): Rule =>
	(run) => {
		const { ev, args } = run;
		const state: State = {
			folders: [...run.state.folders],
			vars: run.state.vars,
		};
		if (matches(args, /^(?:-g|--global|--location=global)$/)) fail();
		const rest: Arg[] = [];
		let sub: string | undefined;
		for (let i = 0; i < args.length; i++) {
			const word = args[i] as Arg;
			const glued =
				/^--(?:dir|prefix|cwd)=/.exec(word.text)?.[0] ??
				(/^-C./.test(word.text) ? "-C" : undefined);
			if (NPM_FOLDER.test(word.text)) ev.into(args[++i] ?? fail(), state);
			else if (glued !== undefined) ev.into(from(word, glued.length), state);
			else if (sub === undefined && NPM_VALUED.test(word.text)) {
				const value = args[++i];
				if (value) ev.judge(value, state, {});
			} else if (sub === undefined && word.text.startsWith("-")) {
				if (!NPM_OPTIONS.test(word.text)) fail();
				ev.judge(word, state, {});
			} else if (sub === undefined) {
				if (holed(word) || word.glob >= 0) fail();
				sub = word.text;
				if (/^(?:exec|dlx|x)$/.test(sub) && !(sub === "x" && scripts))
					return fetched({ ...run, state, args: args.slice(i + 1) });
			} else rest.push(word);
		}
		ev.lookup(state, MANIFEST);
		if (sub === undefined) return;
		if (
			!NPM_COMMANDS.test(sub) &&
			!(scripts && /^[a-z][\w:.-]*$/i.test(sub) && !NPM_REFUSED.test(sub))
		)
			fail();
		ev.words(rest, state, {});
	};

const bun: Rule = (run) => {
	if (matches(run.args, /^(?:-e|-p|--eval|--print|-)$/)) fail();
	if (run.args[0]?.text === "x")
		return fetched({ ...run, args: run.args.slice(1) });
	if (/[./]/.test(run.args[0]?.text ?? ""))
		return run.ev.words(run.args, run.state, {});
	npm(true)(run);
};

/** `uv run pytest`, `poetry run mypy`, `bundle exec rspec`: the program behind it, or their own few words. */
const runner =
	(run_: string, own: RegExp, above: readonly string[]): Rule =>
	(run) => {
		const [sub] = literal(run.args);
		run.ev.lookup(run.state, above);
		if (sub === run_) {
			const at = command(
				run.args.slice(1),
				/^(?:-q|--quiet|--frozen|--locked|--no-sync|--isolated|--)$/,
				/^(?:--extra|--group|--with|--python|-p)$/,
			);
			return inner(run, at + 1);
		}
		if (sub === undefined) return;
		if (!own.test(sub)) fail();
		run.ev.words(run.args.slice(1), run.state, {});
	};

/** Of `curl` and `wget`: what is told to the server, unless it is `@` and a file. */
const TOLD =
	/^(?:-[a-zA-Z]*H|--header|-A|--user-agent|-[a-zA-Z]*X|--request|-u|--user|-[a-zA-Z]*w|--write-out|-m|--max-time|--connect-timeout|--retry|--retry-delay)$/;

const download =
	(refuse: RegExp, writes: RegExp): Rule =>
	({ ev, args, state }) => {
		if (matches(args, refuse)) fail();
		const rest: Arg[] = [];
		for (let i = 0; i < args.length; i++) {
			const word = args[i] as Arg;
			if (writes.test(word.text)) {
				const file = args[++i];
				if (file && !DEVICES.test(file.text)) ev.write(file, state);
			} else if (TOLD.test(word.text)) {
				const value = args[++i];
				ev.text(value);
				if (value?.text.startsWith("@")) rest.push(from(value, 1));
			} else rest.push(word);
		}
		ev.words(rest, state, {});
	};

const tee: Rule = ({ ev, args, state }) => {
	const adds = matches(args, /^-[a-zA-Z]*a|^--append$/);
	for (const word of args)
		if (!word.text.startsWith("-"))
			ev.write(word, state, { adds, always: ev.plain });
		else if (!/^(?:-a|-i|--append)$/.test(word.text)) fail();
};

/** Copies and moves: the last word is written to. */
const copies: Rule = ({ ev, args, state }) => {
	if (matches(args, /^(?:-t|--target-directory)/)) fail();
	const how: Judging = {
		walks: matches(args, /^-[a-zA-Z]*[rRa]|^--(?:recursive|archive)$/),
		reads: true,
	};
	const last = args.findLastIndex((a) => !a.text.startsWith("-"));
	ev.words(
		args.filter((_, i) => i !== last),
		state,
		how,
	);
	const target = args[last];
	if (target) ev.judge(target, state, { writes: true });
};
/** Makes, removes and marks files: temporary ones too. */
const changes: Rule = ({ ev, args, state }) =>
	ev.words(args, state, { writes: true });

/** `command -v node`, else the program behind it. */
const plainly: Rule = (run) => {
	if (/^-[vV]$/.test(run.args[0]?.text ?? "")) return;
	inner(run, 0);
	if (run.args.length === 0) fail();
};

/** A tool that checks, tests or builds the project: it goes through the folders it is given. */
const tool = (spec: Files = {}): Rule =>
	files({
		walks: true,
		patterns: true,
		refuse: /^(?:-e|--eval|--print)$/,
		...spec,
	});
/** The same for one that goes through the folder it runs in when none is given. */
const checker = (spec: Files = {}) => tool({ here: true, ...spec });

const PYTHON_PROJECT = ["pyproject.toml", "setup.py", "setup.cfg", "tox.ini"];
const pytest = checker({
	texts: /^(?:-k|-m|-n|--tb|--maxfail|-W|-p)$/,
	above: PYTHON_PROJECT,
});

const PYTHON_MODULES: Record<string, Rule> = {
	pytest,
	unittest: tool(),
	venv: changes,
	pip: files({
		refuse: /^(?:config|cache|--user|--log|debug|inspect|list|freeze|show)$/,
	}),
	"json.tool": files({ reads: true }),
	mypy: checker({ above: PYTHON_PROJECT }),
	black: checker(),
	ruff: checker(),
	isort: checker(),
	flake8: checker(),
	pylint: tool(),
	compileall: tool(),
	build: checker(),
	coverage: tool(),
};

// ------------------------------------------------------------------------------------------------------------------ the table

const TABLE: readonly (readonly [string, Rule])[] = [
	["cd chdir set-location sl", cd],
	// words and numbers of its own
	[
		"echo printf write-output write-host seq pwd uname whoami id uptime nproc arch tput which whereis type where",
		says,
	],
	[
		": true false sleep exit return kill pkill killall clear sync umask hash bg fg disown break continue",
		silent,
	],
	["wait jobs", quiet(/^(?:-[lnprs]|%?\d+|%[+-]?)$/)],
	["unset", forgets],
	[
		"shopt setopt",
		quiet(
			/^(?:-[su]|globstar|nullglob|failglob|null_?glob|extended_?glob|pipefail|no_?nomatch|err_?exit)$/i,
		),
	],
	["date", files({ refuse: /^(?:-[a-zA-Z]*[fr]|--file|--reference)/ })],
	[
		"test [",
		({ ev, args, state }) => {
			for (const word of args) ev.judge(word, state, { silent: true });
		},
	],
	["export declare typeset local readonly", assigns],
	["read", reads],
	["set", setOptions],
	["source .", source],
	["env", environment],
	[
		"printenv",
		({ ev }) => {
			ev.bare = true;
		},
	],
	["ps pgrep lsof netstat ss", foreign],
	// starts another program
	["sudo doas", wrapper(/^-[EnHkb]+$/, /^-[ugpCT]$/)],
	["time", wrapper(/^-[plv]+$/, NOTHING)],
	["nohup builtin", wrapper(NOTHING)],
	["exec", wrapper(NOTHING)],
	["command", plainly],
	["nice ionice", wrapper(/^-(?:\d+|[cn]\d+)$/, /^-[cn]$/)],
	["stdbuf", wrapper(/^-[oei][L0-9A-Z]+$/, /^-[oei]$/)],
	["caffeinate", wrapper(/^-[dimsu]+$/)],
	[
		"timeout gtimeout",
		wrapper(
			/^(?:--(?:foreground|preserve-status|signal=\w+|kill-after=\w+)|-[sk]\w+)$/,
			/^-[sk]$/,
			/^\d+(?:\.\d+)?[smhd]?$/,
		),
	],
	["cross-env", environment],
	["bash sh zsh dash ksh", shell],
	// files
	[
		"ls dir get-childitem gci",
		files({
			walks: /^-[a-zA-Z]*R|^--recursive$/,
			here: true,
			follows: /^-\w*L/,
		}),
	],
	[
		"tree",
		files({ walks: true, here: true, refuse: /^--fromfile/, follows: /^-l$/ }),
	],
	[
		"du",
		files({ walks: true, here: true, refuse: /^--files0/, follows: /^-\w*L/ }),
	],
	[
		"wc stat file basename dirname realpath readlink",
		files({ refuse: /^(?:--files0|-f$|--files-from)/ }),
	],
	[
		"md5sum sha1sum sha256sum shasum cksum md5",
		files({ reads: true, refuse: /^(?:-[a-zA-Z]*c|--check)$/ }),
	],
	["mkdir rmdir rm touch chmod chown truncate mktemp", changes],
	[
		"ln",
		(run) => {
			// where a link leads is said from the folder it is put in
			if (matches(run.args, /(?:^|\/)\.\.(?:\/|$)/)) fail();
			changes(run);
		},
	],
	["cp mv", copies],
	["tee", tee],
	[
		"cat tac head tail less more bat batcat nl cut paste comm fold fmt column rev expand strings xxd od hexdump base64 cmp zcat get-content gc select-object",
		files({ reads: true }),
	],
	[
		"sort uniq tr",
		files({ reads: true, refuse: /^--(?:files0|compress-program)/ }),
	],
	[
		"diff colordiff",
		files({
			reads: true,
			walks: /^-[a-zA-Z]*r|^--recursive$/,
			follows: /^-[a-zA-Z]*r|^--recursive$/,
			refuse: /^--(?:from|to)-file/,
		}),
	],
	[
		"grep egrep fgrep zgrep",
		files({
			reads: true,
			walks:
				/^-[a-zA-Z]*[rR]|^--(?:dereference-)?recursive$|^--directories|^-d$/,
			here: true,
			follows: /^-[a-zA-Z]*R|^--dereference-recursive$/,
			first: 1,
			unlessFirst: /^(?:-[a-zA-Z]*[ef]|--regexp|--file)/,
			texts:
				/^(?:-[a-zA-Z]*e|--regexp|-[a-zA-Z]*[ABCm]|--color|--include|--exclude|--exclude-dir)$/,
		}),
	],
	[
		"rg ag ack",
		files({
			reads: true,
			walks: true,
			here: true,
			follows: /^-[a-zA-Z]*L|^--follow$/,
			first: 1,
			unlessFirst: /^(?:-[a-zA-Z]*[ef]|--regexp|--files?|--type-list)/,
			texts:
				/^(?:-[a-zA-Z]*e|--regexp|-[a-zA-Z]*[ABCmgtT]|--glob|--type|--type-not|--sort|--color|--colors|-r|--replace)$/,
			refuse: /^--(?:pre|hostname-bin|ignore-file)/,
		}),
	],
	[
		"fd fdfind",
		files({
			walks: true,
			here: true,
			follows: /^-[a-zA-Z]*L|^--follow$/,
			first: 1,
			texts: /^(?:-[a-zA-Z]*[etEdS]|--extension|--type|--exclude|--max-depth)$/,
			refuse: /^(?:-[a-zA-Z]*[xX]$|--exec|--ignore-file)/,
		}),
	],
	["find gfind", find],
	["sed gsed", sed],
	["awk gawk mawk nawk", awk],
	["jq yq", query],
	// versions, images, the web
	["git", git],
	["gh", gh],
	["docker podman", docker],
	["docker-compose podman-compose", compose],
	[
		"curl",
		download(
			// `--variable %NAME` takes a variable of the environment; older versions take a long name's beginning too
			/^(?:-[a-zA-Z]*[Kn]|--(?:conf|netr|libc|va|expa)\S*)$/,
			/^(?:-[a-zA-Z]*o|--output|-D|--dump-header|-c|--cookie-jar)$/,
		),
	],
	[
		"wget",
		download(
			/^(?:-i|--input-file|-e|--execute|--config)/,
			/^(?:-O|--output-document|-o)$/,
		),
	],
	// packages and what they start
	["npm", npm(false)],
	["pnpm yarn", npm(true)],
	["bun", bun],
	["npx bunx", fetched],
	["corepack nvm fnm", files()],
	[
		"uv",
		runner(
			"run",
			/^(?:sync|lock|add|remove|build|venv|version|--version)$/,
			PYTHON_PROJECT,
		),
	],
	[
		"poetry pipenv hatch pdm",
		runner(
			"run",
			/^(?:install|lock|add|remove|build|check|sync|update|--version)$/,
			PYTHON_PROJECT,
		),
	],
	[
		"bundle",
		runner("exec", /^(?:install|update|check|add|outdated|--version)$/, [
			"Gemfile",
		]),
	],
	// languages
	[
		"node nodejs",
		interpreter(
			"node",
			/^(?:--(?:test|watch|inspect|no-warnings|enable-source-maps|trace-\w+|experimental-[\w-]+|max-old-space-size|test-[\w-]+|version|check|import|require|loader)(?:=.*)?|-[vc])$/,
			/^(?:-r|--require|--import|--loader|-C|--conditions)$/,
			/^(?:-e|-p|-pe|--eval|--print)$/,
		),
	],
	[
		"python python3 python3.10 python3.11 python3.12 python3.13 python3.14",
		interpreter(
			"python",
			/^(?:-[uBOIsSqbvV]+|--version)$/,
			/^-[WX]$/,
			/^-[uBOIsSqb]*c$/,
			PYTHON_MODULES,
		),
	],
	[
		"tsx ts-node",
		tool({ refuse: /^(?:-e|-p|-pe|--eval|--print|-i|--interactive|-)$/ }),
	],
	["deno", tool({ refuse: /^(?:eval|repl|-)$/ })],
	["ruby", tool({ refuse: /^(?:-[a-zA-Z]*[enpir].*|-)$/ })],
	["perl", tool({ refuse: /^(?:-[a-zA-Z0-9]*[eEnpiM].*|-)$/ })],
	["php", tool({ refuse: /^(?:-[aBRErFi].*|-)$/ })],
	// tools for tests, checks and builds
	[
		"vitest jest mocha ava playwright cypress tap c8 nyc",
		tool({
			texts:
				/^(?:-t|--testNamePattern|--grep|-g|--project|--reporter|--shard)$/,
			above: MANIFEST,
		}),
	],
	[
		"tsc vue-tsc svelte-check vite next nuxt astro webpack rollup esbuild tsup turbo nx lerna drizzle-kit prisma storybook parcel swc babel nodemon",
		tool({ above: MANIFEST }),
	],
	[
		"biome eslint prettier stylelint oxlint knip madge",
		checker({ above: MANIFEST }),
	],
	["pytest", pytest],
	[
		"ruff mypy black isort flake8 pylint pyright bandit",
		checker({ above: PYTHON_PROJECT }),
	],
	[
		"pip pip3",
		files({
			refuse: /^(?:config|cache|--user|--log|debug|inspect|list|freeze|show)$/,
		}),
	],
	["tox nox coverage alembic", tool({ above: PYTHON_PROJECT })],
	[
		"cargo",
		tool({
			refuse: /^(?:config|login|owner|--config|--list)$/,
			above: ["Cargo.toml"],
		}),
	],
	["rustc rustfmt", tool()],
	[
		"go",
		tool({
			refuse: /^(?:env|-exec|clean|telemetry)$/,
			above: ["go.mod", "go.work"],
		}),
	],
	["gofmt golangci-lint staticcheck", checker()],
	["make gmake cmake ctest ninja meson just", files({ patterns: true })],
	[
		"gcc g++ clang clang++ cc c++ ld clang-format clang-tidy",
		files({ patterns: true }),
	],
	[
		"mvn gradle ant sbt java javac kotlinc",
		files({ patterns: true, refuse: /^--?(?:init-script|settings|gs)$/ }),
	],
	["dotnet swift xcodebuild flutter dart", files({ patterns: true })],
	["rake rspec rails rubocop", tool({ above: ["Gemfile"] })],
	[
		"composer phpunit phpstan pint",
		tool({ refuse: /^(?:global|config|-g)$/, above: ["composer.json"] }),
	],
	["mix elixir", tool({ refuse: /^(?:-e|--eval|eval)$/ })],
	["shellcheck shfmt hadolint yamllint markdownlint actionlint", checker()],
];

const PROGRAMS: Record<string, Rule> = {};
for (const [names, rule] of TABLE)
	for (const name of names.split(" ")) PROGRAMS[name] = rule;

/** Well-known programs that are not followed, but may be named. */
const ALSO_NAMED = new Set(
	`ssh scp sftp rsync mosh telnet nc ncat ping dig host nslookup traceroute ip ifconfig iptables nmap tar zip unzip gzip gunzip bzip2 xz
	zstd 7z patch xargs parallel eval history pushd popd crontab at systemctl journalctl service launchctl loginctl dmesg mount umount
	df free top htop watch tmux screen kubectl helm kustomize terraform tofu ansible ansible-playbook ansible-vault vagrant virsh psql
	pg_dump mysql mysqldump mariadb sqlite3 redis-cli mongosh aws gcloud az heroku vercel netlify wrangler fly doppler sops age gpg
	openssl ssh-keygen ssh-add ssh-copy-id wg vault op pass brew apt apt-get dpkg dnf yum pacman apk snap flatpak pipx conda mamba lua
	tclsh rscript osascript pbcopy pbpaste xclip ffmpeg convert magick vim vi nano emacs code open xdg-open locate mdfind defaults
	security claude ollama lxc nsenter chroot su systemd-run dd install rename split csplit tsort bc expr yes pwsh powershell
	invoke-webrequest invoke-restmethod select-string remove-item copy-item move-item new-item test-path get-process start-process
	where-object foreach-object`.split(/\s+/),
);

const nameOf = (written: string): string => {
	const base = written.includes("/")
		? (PROGRAM_FOLDERS.exec(written)?.[1] ?? "")
		: written;
	return Object.hasOwn(PROGRAMS, base) || ALSO_NAMED.has(base)
		? base
		: A_COMMAND;
};

const GO = /^(?:cd|chdir|pushd|popd|set-location|sl)$/;
const STARTS =
	/^(?:sudo|doas|env|time|nohup|command|builtin|exec|nice|ionice|timeout|gtimeout|stdbuf|caffeinate|cross-env)$/;

/** The words of a command before anything is filled in; null for one that is not plain text. */
const plainWords = (words: readonly Word[]): (string | null)[] =>
	words.map((word) =>
		word.every((part) => part.is === "text")
			? word.map((part) => (part.is === "text" ? part.text : "")).join("")
			: null,
	);

/** The program of the first command that does more than change the folder. */
function shown(chains: Chain[]): string | null {
	let went: string | null = null;
	const look = (list: Chain[]): string | null => {
		for (const chain of list)
			for (const { commands } of chain)
				for (const command of commands) {
					if (command.is === "simple") {
						const words = plainWords(command.words);
						let at = 0;
						for (let wrapped = false; at < words.length; at++) {
							const word = words[at];
							if (word == null) break;
							if (STARTS.test(word)) wrapped = true;
							else if (!wrapped || !/^-|=|^\d/.test(word)) break;
						}
						// `env` alone
						if (at >= words.length) at = 0;
						const word = words[at];
						if (words.length === 0) continue;
						if (word != null && GO.test(word)) {
							went ??= word;
							continue;
						}
						return word == null ? A_COMMAND : nameOf(word);
					}
					const parts =
						command.is === "either"
							? command.parts
							: command.is === "test"
								? []
								: [command.body];
					for (const part of parts) {
						const found = look(part);
						if (found !== null) return found;
					}
				}
		return null;
	};
	return look(chains) ?? went;
}

/** The name of the program a command starts, as one of a fixed list. Never a piece of the command itself. */
export function programName(command: string): string {
	const chains = readShell(command);
	if (chains) return shown(chains) ?? A_COMMAND;
	// not understood: a plain first word, and nothing that is said later
	const first =
		/^\s*(?:cd\s+[^\s;|&]+\s*&&\s*)?([A-Za-z][A-Za-z0-9._+-]{0,40})(?=[\s;|&]|$)/.exec(
			command,
		)?.[1];
	return first === undefined ? A_COMMAND : nameOf(first);
}

/** The places a command reaches when it is run in `where`, or that it is not understood. */
export function readCommand(command: string, where: Where): Reading {
	const reading: Reading = {
		program: programName(command),
		ends: [],
		understood: false,
		reaches: [],
		above: [],
		bare: false,
	};
	const chains = readShell(command);
	if (!chains || chains.length === 0) return reading;
	const ev = new Evaluator(where);
	const state: State = { folders: [where.cwd], vars: new Map() };
	try {
		ev.run(chains, state);
	} catch (error) {
		if (error instanceof NotUnderstood || error instanceof RangeError)
			return reading;
		throw error;
	}
	if (ev.foreign) return reading;
	return {
		...reading,
		ends: [...new Set([where.cwd, ...state.folders])],
		understood: true,
		reaches: [...ev.reaches.values()],
		above: ev.above,
		bare: ev.bare,
	};
}

/** Programs and words of the shell itself that may leave it in another folder. */
const MOVES =
	/^(?:cd|chdir|pushd|popd|set-location|sl|\.|source|eval|builtin|command|exec|trap|alias|autoload|function|hash|enable|z|zi)$/;

/**
 * Whether a command surely leaves the shell in the folder it was in, also where it is not understood otherwise: every program in
 * it is one that runs by itself, and none a word of the shell or a name that may be a function of the owner's. A program named by
 * its path is told to `path`: some shells go into a folder whose path is the whole command.
 */
export function staysPut(
	command: string,
	path: (name: string) => void = () => {},
): boolean {
	const chains = readShell(command);
	const still = (list: Chain[]): boolean =>
		list.every((chain) =>
			chain.every(({ commands }) =>
				commands.every((one) => {
					if (one.is === "group") return one.sub || still(one.body);
					if (one.is === "for") return still(one.body);
					if (one.is === "either") return one.parts.every(still);
					if (one.is === "test" || one.words.length === 0) return true;
					const [name] = plainWords(one.words.slice(0, 1));
					if (name?.includes("/")) path(name);
					return (
						name != null &&
						!MOVES.test(name) &&
						(name.includes("/") || nameOf(name) !== A_COMMAND)
					);
				}),
			),
		);
	return chains !== null && still(chains);
}

/**
 * Whether a command names a file that holds secrets, by what is written. A message or a searched text that speaks of one does
 * not count where the command is understood.
 */
export function touchesSecretFile(command: string): boolean {
	const reading = readCommand(command, { cwd: "/w", home: "/h", root: "/w" });
	if (!reading.understood) return namesSecretPath(command);
	return reading.reaches.some(
		({ path, named, pattern }) =>
			(named && isSecretFile(path)) ||
			(pattern !== undefined && isSecretFile(pattern.replace(/[*?[\]]/g, ""))),
	);
}

/** Every program the table follows, for the test that wants a row for each kind. */
export const FOLLOWED: readonly string[] = Object.keys(PROGRAMS);
