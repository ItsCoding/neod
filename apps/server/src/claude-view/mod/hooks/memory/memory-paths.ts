// Which places a shell command names, read from its text: for the rule that a command which reaches outside its project is
// sent with its program's name only. This is not a shell: where it cannot follow one (a variable, `$(…)`), it says so.

export interface Named {
	/** Every path it may name, absolute, `.` and `..` resolved; plain words too, which may be links. */
	paths: string[];
	/**
	 * Of `paths`, those that stand only inside quotes or a heredoc's text: they may be a pattern or a web address as well as
	 * a path.
	 */
	quoted: string[];
	/** Something in it cannot be followed: what it printed should not be taken for this project's. */
	doubt: boolean;
	/** More names than are looked at. */
	tooMany: boolean;
}

const PATHS_MAX = 600;
const FOLDERS_MAX = 20;
/** No file system takes a longer path; a chain of `cd a &&` would grow without end. */
const PATH_MAX = 4096;
const WINDOWS = /(?:\.\.|~|\.|[A-Za-z]:)\\/;

interface Token {
	word?: string;
	/** Part of the word was quoted: the shell expands no `*` there. */
	quoted?: boolean;
	op?: "&&" | ";" | "|" | "(" | ")" | "<" | ">";
}

interface Read_ {
	tokens: Token[];
	heredocs: string[];
	doubt: boolean;
}

function tokenize(command: string, cwd: string, home: string): Read_ {
	const tokens: Token[] = [];
	const heredocs: string[] = [];
	const awaited: { end: string; tabs: boolean }[] = [];
	let doubt = false;
	let word: string | null = null;
	let quoted = false;
	let i = 0;
	const add = (text: string) => {
		word = (word ?? "") + text;
	};
	const end = () => {
		if (word !== null) tokens.push({ word, quoted });
		word = null;
		quoted = false;
	};
	const op = (o: Token["op"]) => {
		end();
		tokens.push({ op: o });
	};
	/** At a `$`; returns how many characters it took. */
	const expand = (): number => {
		const rest = command.slice(i + 1);
		const named = /^(?:\{(HOME|PWD)\}|(HOME|PWD)(?!\w))/.exec(rest);
		if (named) {
			add((named[1] ?? named[2]) === "HOME" ? home : cwd);
			return 1 + named[0].length;
		}
		if (/^[?#$!@*\-0-9]/.test(rest)) {
			add(command.slice(i, i + 2));
			return 2;
		}
		if (/^[A-Za-z_{('[]/.test(rest)) doubt = true;
		add("$");
		return 1;
	};
	const bodies = () => {
		for (const { end: stop, tabs } of awaited.splice(0)) {
			const body: string[] = [];
			while (i < command.length) {
				let next = command.indexOf("\n", i);
				if (next < 0) next = command.length;
				const line = command.slice(i, next);
				i = next + 1;
				if ((tabs ? line.replace(/^\t+/, "") : line) === stop) break;
				body.push(line);
			}
			heredocs.push(body.join("\n"));
		}
	};
	while (i < command.length) {
		const char = command[i] as string;
		const next = command[i + 1];
		if (char === "'" || (char === "$" && next === "'")) {
			if (char === "$") {
				doubt = true;
				i++;
			}
			const close = command.indexOf("'", i + 1);
			add(command.slice(i + 1, close < 0 ? command.length : close));
			quoted = true;
			i = close < 0 ? command.length : close + 1;
		} else if (char === '"') {
			add("");
			quoted = true;
			for (i++; i < command.length && command[i] !== '"'; ) {
				const c = command[i] as string;
				if (c === "\\" && /["\\$`]/.test(command[i + 1] ?? "")) {
					add(command[i + 1] as string);
					i += 2;
				} else if (c === "$") i += expand();
				else {
					if (c === "`") doubt = true;
					add(c);
					i++;
				}
			}
			i++;
		} else if (char === "\\") {
			if (next !== "\n") add(next ?? "");
			i += 2;
		} else if (char === "$" && next === "(") {
			doubt = true;
			op("(");
			i += 2;
		} else if (char === "$") i += expand();
		else if (char === "`") {
			doubt = true;
			end();
			i++;
		} else if (char === "#" && word === null) {
			const stop = command.indexOf("\n", i);
			i = stop < 0 ? command.length : stop;
		} else if (char === "<" && next === "<" && command[i + 2] !== "<") {
			const here = /^<<(-?)[ \t]*(["']?)\\?([^\s"'<>|;&()]+)\2/.exec(
				command.slice(i),
			);
			op("<");
			if (here) {
				awaited.push({ end: here[3] as string, tabs: here[1] === "-" });
				i += here[0].length;
			} else i += 2;
		} else if (char === "<" || char === ">") {
			// `2>` names the stream, not a file
			if (word !== null && /^\d$/.test(word)) word = null;
			op(char);
			while (command[i] === "<" || command[i] === ">" || command[i] === "&")
				i++;
		} else if (char === "\n") {
			op(";");
			i++;
			bodies();
		} else if (char === " " || char === "\t" || char === "\r") {
			end();
			i++;
		} else if (char === "&" && next === "&") {
			op("&&");
			i += 2;
		} else if (char === "|" && next === "|") {
			op(";");
			i += 2;
		} else if (char === "|" || char === "&" || char === ";") {
			op(char === "|" ? "|" : ";");
			i++;
		} else if (char === "(" || char === ")") {
			op(char);
			i++;
		} else {
			add(char);
			i++;
		}
	}
	end();
	return { tokens, heredocs, doubt };
}

interface Simple {
	words: Token[];
	before: Token["op"];
	after: Token["op"];
}

/** The simple commands of a line; the brackets stand as commands without words. */
function simple(tokens: Token[]): Simple[] {
	const out: Simple[] = [];
	let words: Token[] = [];
	let before: Token["op"];
	for (const token of [...tokens, { op: ";" } as Token]) {
		if (token.op === "<" || token.op === ">") continue;
		if (!token.op) {
			words.push(token);
			continue;
		}
		if (words.length > 0) out.push({ words, before, after: token.op });
		words = [];
		before = token.op;
		if (token.op === "(" || token.op === ")")
			out.push({ words: [], before: token.op, after: token.op });
	}
	return out;
}

/** The words of a simple command from its program on: assignments and what only starts another program left out. */
function fromProgram(words: string[]): string[] {
	let at = 0;
	let wrapped = false;
	for (; at < words.length; at++) {
		const word = words[at] as string;
		if (/^[A-Za-z_]\w*\+?=/.test(word)) continue;
		if (/^(?:sudo|env|time|nice|nohup|command|builtin|exec)$/.test(word))
			wrapped = true;
		else if (!(wrapped && word.startsWith("-"))) break;
	}
	return words.slice(at);
}

const CHANGES_FOLDER = /^(?:cd|chdir|pushd|set-location|sl)$/i;
/** Programs that take what they work on from somewhere the command does not say. */
const FROM_ELSEWHERE =
	/^(?:popd|history|fc|locate|plocate|mlocate|mdfind|xargs|z|zi|j|cdi)$/i;

/** `path` against `folder`, with `.` and `..` resolved; the prefixes before a `..`, which may be links, go to `also`. */
function resolve(path: string, folder: string, also: string[]): string {
	const whole = /^(?:\/|[A-Za-z]:)/.test(path) ? path : `${folder}/${path}`;
	const windows = /^[A-Za-z]:/.test(whole);
	const out: string[] = [];
	const spell = () =>
		windows ? out.join("/").toLowerCase() : `/${out.join("/")}`;
	let named = false;
	for (const part of (windows ? whole.replaceAll("\\", "/") : whole).split(
		"/",
	)) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (named) also.push(spell());
			named = false;
			out.pop();
		} else {
			out.push(part);
			named = true;
		}
	}
	return spell();
}

const URL_ = /^(?!file:)[A-Za-z][A-Za-z0-9+.-]+:\/\//i;
const PATH_START = /^(?:\/(?!\/)|~|\.\.?(?:\/|$))/;

/** The parts of one word that may be paths. */
function pieces(word: string): { piece: string; whole: boolean }[] {
	if (word === "" || URL_.test(word)) return [];
	const option = word.startsWith("-");
	const parts = word
		.split(/[\s'"`()<>|;,={}]+/)
		.flatMap((part) =>
			/^[A-Za-z]:[\\/]/.test(part) || URL_.test(part)
				? [part]
				: part.split(":"),
		)
		.filter((part) => part !== "" && !URL_.test(part));
	const out: { piece: string; whole: boolean }[] = [];
	if (
		!option &&
		!word.includes("\n") &&
		// `here:/there` is two places
		!/(?<!^[A-Za-z]):\//.test(word) &&
		(!/\s/.test(word) || PATH_START.test(word))
	)
		out.push({ piece: word, whole: true });
	for (const part of parts) {
		if (part === word && !option) continue;
		// `-C../x`, `-I/usr/include`
		const glued = part.startsWith("-")
			? /(?:\.\.|[~/]).*$/.exec(part)?.[0]
			: part;
		if (!glued || /^\/+$/.test(glued)) continue;
		if (glued.includes("/") || glued.startsWith("~") || glued === "..")
			out.push({ piece: glued, whole: false });
	}
	return out;
}

/** The paths `command` may name when it is run in `cwd`. */
export function namedPaths(command: string, cwd: string, home: string): Named {
	const paths = new Set<string>();
	/** Paths seen outside quotes. */
	const plain = new Set<string>();
	let doubt = false;
	let tooMany = false;

	const walk = (line: string) => {
		const read = tokenize(line, cwd, home);
		doubt ||= read.doubt;
		let folders = [cwd];
		const outer: string[][] = [];

		const put = (path: string, quoted = false) => {
			if (!quoted) plain.add(path);
			if (paths.has(path)) return;
			if (paths.size >= PATHS_MAX || path.length > PATH_MAX) tooMany = true;
			else paths.add(path);
		};
		/** The paths a piece leads to from each folder the command may be in. */
		const lead = (piece: string, expands: boolean): string[] => {
			let path = piece;
			if (/^~(?!\/|$)/.test(path)) {
				doubt = true;
				return [];
			}
			if (path === "~" || path.startsWith("~/"))
				path = `${home}${path.slice(1)}`;
			if (expands) {
				const parts = path.split("/");
				const glob = parts.findIndex((part) => /[*?[{]/.test(part));
				if (glob >= 0) {
					if (parts.slice(glob).includes("..")) doubt = true;
					path =
						parts.slice(0, glob).join("/") ||
						(path.startsWith("/") ? "/" : ".");
				}
			}
			const also: string[] = [];
			const led = folders.map((folder) => resolve(path, folder, also));
			for (const found of also) put(found);
			return led;
		};

		for (const part of simple(read.tokens)) {
			// nothing that follows changes what is made of the command
			if (tooMany) break;
			if (part.words.length === 0) {
				if (part.before === "(") outer.push(folders);
				else folders = outer.pop() ?? folders;
				continue;
			}
			for (const token of part.words)
				for (const { piece, whole } of pieces(token.word as string))
					for (const path of lead(piece, whole && !token.quoted))
						put(path, token.quoted);
			const [program, ...args] = fromProgram(
				part.words.map((token) => token.word as string),
			);
			if (program === undefined) continue;
			if (FROM_ELSEWHERE.test(program)) doubt = true;
			if (!CHANGES_FOLDER.test(program)) continue;
			const target = args.find((arg) => arg === "-" || !arg.startsWith("-"));
			if (target === "-" || (target === undefined && program === "pushd")) {
				doubt = true;
				continue;
			}
			const led = lead(target ?? "~", false);
			// a change of folder leads there, quoted or not
			for (const path of led) put(path);
			if (led.some((folder) => folder.length > PATH_MAX)) {
				tooMany = true;
				break;
			}
			// a change of folder in a pipe stays in the pipe
			if (part.before === "|" || part.after === "|" || led.length === 0)
				continue;
			// without `&&` it may have failed, and the next command runs where this one did
			folders = [...new Set(part.after === "&&" ? led : [...folders, ...led])];
			if (folders.length > FOLDERS_MAX) {
				tooMany = true;
				folders = folders.slice(0, FOLDERS_MAX);
			}
		}

		for (const body of read.heredocs) {
			// what is fed in may be a program: a path written out counts, a relative one cannot be followed
			if (/\.\.[\\/]/.test(body)) doubt = true;
			for (const [found] of body.matchAll(/[~/][^\s'"`()<>|;,=:{}[\]]*/g))
				if (found.startsWith("~/") || found.startsWith(`${home}/`))
					for (const path of lead(found, false)) put(path, true);
		}
	};

	walk(command);
	// PowerShell writes its paths with `\`, which a shell reads as something else
	if (WINDOWS.test(command)) walk(command.replaceAll("\\", "/"));
	const quoted = [...paths].filter((path) => !plain.has(path));
	return { paths: [...paths], quoted, doubt, tooMany };
}

/** The name of the program a command starts (`cd` passed over), without its folder and arguments. */
export function programName(command: string): string {
	const line = WINDOWS.test(command) ? command.replaceAll("\\", "/") : command;
	let folderOnly = false;
	for (const { words } of simple(tokenize(line, "/", "/").tokens)) {
		const [program] = fromProgram(words.map((token) => token.word as string));
		if (program === undefined) continue;
		if (CHANGES_FOLDER.test(program) || program === "popd") {
			folderOnly = true;
			continue;
		}
		const name = program.split("/").at(-1) ?? "";
		return /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/.test(name) ? name : "command";
	}
	return folderOnly ? "cd" : "command";
}
