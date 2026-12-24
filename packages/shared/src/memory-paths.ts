// Which places a shell command names, read from its text: for the rule that only a command which is known to stay inside its
// project is sent with more than its program's name. This is not a shell: where it cannot say for certain what a command
// reads (a variable, `$(…)`, a pattern of file names, code given on the line, another machine), it says so, and the command
// then counts as one that reaches outside.

export interface Named {
	/** Every path it may name, absolute, `.` and `..` resolved; plain words too, which may be links. */
	paths: string[];
	/**
	 * Of `paths`, those that stand only inside quotes or a heredoc's text: they may be a pattern or a web address as well as
	 * a path.
	 */
	quoted: string[];
	/** What it reads cannot be said for certain: it counts as reaching outside. */
	doubt: boolean;
	/** More names than are looked at. */
	tooMany: boolean;
	/** The searches in it that go through folders: what lies below them counts as read. */
	walks: Walk[];
}

export interface Walk {
	/** What was named as where to search: of these the folders are gone through, and with none named the folder it runs in. */
	named: string[];
	/** The folders the command may run in. */
	from: string[];
	/** It goes where links lead. */
	follows: boolean;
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
	/** A `*`, `?`, `[` or `{` stands outside quotes in it: the shell may put file names there. */
	glob?: boolean;
	op?: "&&" | ";" | "|" | "(" | ")" | "<" | ">" | "<<";
	/** Of `<<`: which of the heredocs it is. */
	body?: number;
}

interface Read_ {
	tokens: Token[];
	heredocs: string[];
	doubt: boolean;
	/** `$PWD` stands in it: after a `cd` it is another folder. */
	pwd: boolean;
}

/** `$(cat <<'X' … X)`: a text written out, which is what a shell tool commits with. It is exactly what stands there. */
const LITERAL = /^\$\(cat <<(-?)[ \t]*(["'])(\w{1,40})\2[ \t]*\n/;

function literal(rest: string): { text: string; length: number } | null {
	const head = LITERAL.exec(rest);
	if (!head) return null;
	const stop = new RegExp(
		`(?:^|\\n)${head[1] ? "\\t*" : ""}${head[3]}\\n[ \\t]*\\)`,
	);
	const after = rest.slice(head[0].length);
	const end = stop.exec(after);
	return end
		? {
				text: after.slice(0, end.index),
				length: head[0].length + end.index + end[0].length,
			}
		: null;
}

function tokenize(command: string, cwd: string, home: string): Read_ {
	const tokens: Token[] = [];
	const heredocs: string[] = [];
	const awaited: { end: string; tabs: boolean; literal: boolean }[] = [];
	let started = 0;
	let doubt = false;
	let pwd = false;
	let word: string | null = null;
	let quoted = false;
	let glob = false;
	let i = 0;
	const add = (text: string) => {
		word = (word ?? "") + text;
	};
	const end = () => {
		if (word !== null) tokens.push({ word, quoted, glob });
		word = null;
		quoted = false;
		glob = false;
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
			const home_ = (named[1] ?? named[2]) === "HOME";
			if (home_ && home === "") doubt = true;
			pwd ||= !home_;
			add(home_ ? home : cwd);
			return 1 + named[0].length;
		}
		// numbers the shell knows
		if (/^[?#$!-]/.test(rest)) {
			add(command.slice(i, i + 2));
			return 2;
		}
		if (/^[A-Za-z_{([@*0-9]/.test(rest)) doubt = true;
		add("$");
		return 1;
	};
	/** At `$(cat <<'X'`: takes the whole as the text it is. */
	const written = (): boolean => {
		const found = literal(command.slice(i));
		if (!found) return false;
		add(found.text);
		quoted = true;
		i += found.length;
		return true;
	};
	const bodies = () => {
		for (const { end: stop, tabs, literal } of awaited.splice(0)) {
			const body: string[] = [];
			while (i < command.length) {
				let next = command.indexOf("\n", i);
				if (next < 0) next = command.length;
				const line = command.slice(i, next);
				i = next + 1;
				if ((tabs ? line.replace(/^\t+/, "") : line) === stop) break;
				body.push(line);
			}
			const text = body.join("\n");
			// without quotes around the word that ends it, the shell fills in what stands in it
			if (
				!literal &&
				/`|\$(?!HOME\b|\{HOME\}|[?#$!-])[A-Za-z_{(@*0-9]/.test(text)
			)
				doubt = true;
			heredocs.push(text);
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
				} else if (c === "$") {
					if (!written()) i += expand();
				} else {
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
			if (written()) continue;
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
			const here = /^<<(-?)[ \t]*(["']?)(\\?)([^\s"'<>|;&()]+)\2/.exec(
				command.slice(i),
			);
			end();
			if (here) {
				tokens.push({ op: "<<", body: started++ });
				awaited.push({
					end: here[4] as string,
					tabs: here[1] === "-",
					literal: here[2] !== "" || here[3] !== "",
				});
				i += here[0].length;
			} else i += 2;
		} else if ((char === "<" || char === ">") && next === "(") {
			// `<(…)` runs a command and hands its output on as a file
			doubt = true;
			op(char);
			i++;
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
			if (char === "*" || char === "?" || char === "[" || char === "{")
				glob = true;
			add(char);
			i++;
		}
	}
	end();
	return { tokens, heredocs, doubt, pwd };
}

interface Simple {
	words: Token[];
	before: Token["op"];
	after: Token["op"];
	/** The heredocs fed to it. */
	bodies: number[];
	/** A file is fed to it with `<`. */
	fed: boolean;
}

/** The simple commands of a line; the brackets stand as commands without words. */
function simple(tokens: Token[]): Simple[] {
	const out: Simple[] = [];
	let words: Token[] = [];
	let fedBodies: number[] = [];
	let fed = false;
	let before: Token["op"];
	for (const token of [...tokens, { op: ";" } as Token]) {
		if (token.op === "<<") fedBodies.push(token.body as number);
		if (token.op === "<") fed = true;
		if (token.op === "<" || token.op === ">" || token.op === "<<") continue;
		if (!token.op) {
			words.push(token);
			continue;
		}
		if (words.length > 0)
			out.push({ words, before, after: token.op, bodies: fedBodies, fed });
		words = [];
		fedBodies = [];
		fed = false;
		before = token.op;
		if (token.op === "(" || token.op === ")")
			out.push({
				words: [],
				before: token.op,
				after: token.op,
				bodies: [],
				fed: false,
			});
	}
	return out;
}

/** What only starts another program. */
const WRAPPER =
	/^(?:sudo|doas|env|time|nice|ionice|nohup|command|builtin|exec|timeout|stdbuf|setsid|unbuffer|chronic|watch|flock)$/;
/** The words of a shell's own that may stand before a command. */
const KEYWORD = /^(?:if|then|elif|else|do|while|until|!|\{|\}|fi|done|coproc)$/;

/** The words of a simple command from its program on: assignments, keywords and wrappers left out. */
function fromProgram(words: string[]): string[] {
	let at = 0;
	let wrapper = "";
	for (; at < words.length; at++) {
		const word = words[at] as string;
		if (/^[A-Za-z_]\w*\+?=/.test(word) || KEYWORD.test(word)) continue;
		if (WRAPPER.test(word)) wrapper = word;
		else if (wrapper !== "" && word.startsWith("-")) {
			// `sudo -u name`, `nice -n 5`
			if (/^-[ugnscko]$/.test(word)) at++;
		}
		// `timeout 10 cmd`, `flock file cmd`
		else if (
			(wrapper === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(word)) ||
			(wrapper === "flock" && /[./]/.test(word))
		)
			continue;
		else break;
	}
	return words.slice(at);
}

const CHANGES_FOLDER = /^(?:cd|chdir|pushd|set-location|sl)$/i;
/**
 * Programs that take what they read from somewhere the command does not say: what was run before, an index of the whole
 * disk, their input, another machine, the system's own records, the clipboard.
 */
const FROM_ELSEWHERE =
	/^(?:popd|history|fc|locate|plocate|mlocate|mdfind|xargs|parallel|eval|z|zi|j|cdi|ssh|scp|sftp|mosh|telnet|journalctl|crontab|security|defaults|pbpaste|xclip|xsel|wl-paste|machinectl|nsenter|chroot|wsl|multipass|virsh|vagrant)$/i;
/** What may be done to each file a search finds without reading it. */
const HARMLESS_EXEC =
	/^(?:rm|ls|echo|wc|stat|chmod|chown|touch|mkdir|file|du|basename|dirname|printf)$/;

const SHELL = /^(?:sh|bash|zsh|dash|ksh|fish|su)$/;
/** Interpreters and the options with which they take their program from the line. */
const INLINE: readonly [RegExp, RegExp][] = [
	[/^python[\d.]*$/, /^-[A-Za-z]*c/],
	[/^(?:node|nodejs|bun)$/, /^(?:-e|-p|-pe|--eval|--print)(?:=|$)/],
	[/^deno$/, /^eval$/],
	[/^ruby$/, /^-[A-Za-z]*e/],
	[/^perl$/, /^-[A-Za-z0-9]*[eE]/],
	[/^php$/, /^-[rBRE]/],
	[/^(?:lua|luajit|Rscript|osascript)$/i, /^-e/],
	[/^(?:pwsh|powershell)$/i, /^-(?:c|command|e|ec|encodedcommand)$/i],
	[/^tclsh$/, /^-$/],
];

/** The first arguments that are no options. */
const operandsOf = (args: string[]) => args.filter((a) => !a.startsWith("-"));
const cluster = (args: string[], letters: RegExp) =>
	args.some((a) => /^-[A-Za-z0-9]+$/.test(a) && letters.test(a.slice(1)));
const has = (args: string[], ...options: string[]) =>
	args.some((a) => options.includes(a.split("=")[0] as string));

/** What a searching program goes through, or null where it goes through no folders. */
function walked(
	program: string,
	args: string[],
): { named: string[]; follows: boolean } | null {
	const operands = operandsOf(args);
	/** Without `-e` or `-f` the first operand is what is looked for. */
	const afterPattern = () =>
		has(args, "-e", "-f", "--regexp", "--file", "--files", "--type-list")
			? operands
			: operands.slice(1);
	if (/^(?:[ef]?grep|zgrep|ugrep)$/.test(program)) {
		const follows = cluster(args, /R/) || has(args, "--dereference-recursive");
		const walks =
			follows ||
			cluster(args, /r/) ||
			has(args, "--recursive", "--directories", "-d");
		return walks ? { named: afterPattern(), follows } : null;
	}
	if (/^(?:rg|ag|ack|fd|fdfind)$/.test(program))
		return {
			named: afterPattern(),
			follows: cluster(args, /L/) || has(args, "--follow"),
		};
	if (program === "find") {
		let at = 0;
		while (/^-[HLPO]/.test(args[at] ?? "")) at++;
		const rest = args.slice(at);
		const stop = rest.findIndex((a) => /^(?:-|\(|!|\)|,)/.test(a));
		return {
			named: stop < 0 ? rest : rest.slice(0, stop),
			follows: args.slice(0, at).includes("-L") || rest.includes("-follow"),
		};
	}
	if (program === "tree" || program === "du")
		return {
			named: operands,
			follows: cluster(args, /[lL]/),
		};
	if (program === "ls")
		return cluster(args, /R/) || has(args, "--recursive")
			? { named: operands, follows: cluster(args, /L/) }
			: null;
	if (program === "diff")
		return cluster(args, /r/) || has(args, "--recursive")
			? { named: operands, follows: true }
			: null;
	if (program === "tar") {
		const first = args[0] ?? "";
		const creates =
			has(args, "--create") ||
			/^-?[A-Za-z]*c/.test(first) ||
			cluster(args, /c/);
		return creates
			? {
					named: operands.filter((a) => a !== first),
					follows: cluster(args, /h/) || has(args, "--dereference"),
				}
			: null;
	}
	if (program === "zip" || program === "cp" || program === "rsync")
		return cluster(args, /[rRa]/) || has(args, "--recursive", "--archive")
			? { named: operands, follows: cluster(args, /L/) }
			: null;
	if (
		program === "git" &&
		has(args, "--no-index") &&
		operands.some((a) => a === "grep" || a === "diff")
	)
		return { named: operands.slice(1), follows: false };
	return null;
}

/** Whether what a program reads cannot be said from its line. */
function elsewhere(program: string, args: string[]): boolean {
	if (FROM_ELSEWHERE.test(program)) return true;
	const [first, second] = operandsOf(args);
	if (/^(?:docker|podman|nerdctl)$/.test(program)) {
		const run = first === "compose" || first === "container" ? second : first;
		return (
			/^(?:exec|run|cp|attach|commit|export|save)$/.test(run ?? "") ||
			// a container's logs are of whatever it is; a Compose project's are of the folder it is run in
			(run === "logs" && first !== "compose")
		);
	}
	if (program === "kubectl" || program === "oc")
		return args.some((a) => /^(?:exec|cp|logs|attach|debug)$/.test(a));
	if (program === "lxc") return /^(?:exec|file)$/.test(first ?? "");
	if (program === "rsync") return args.some((a) => /^[^/\\]{2,}:/.test(a));
	if (program === "git")
		return (
			args.some((a) => /^--(?:recurse-submodules|submodule)(?:=|$)/.test(a)) ||
			first === "submodule" ||
			(first === "config" && has(args, "--global", "--system"))
		);
	if (program === "find" || program === "fd" || program === "fdfind") {
		const exec =
			program === "find"
				? /^-(?:exec|execdir|ok|okdir)$/
				: /^(?:-x|-X|--exec|--exec-batch)$/;
		return args.some(
			(a, i) =>
				exec.test(a) &&
				!HARMLESS_EXEC.test((args[i + 1] ?? "").split("/").at(-1) ?? ""),
		);
	}
	// programs within programs: reading what is not on the line, or running what is
	if (/^(?:awk|gawk|mawk|nawk)$/.test(program))
		return args.some((a) => /getline|\bsystem\s*\(|ENVIRON|ARGV|ARGC/.test(a));
	if (program === "sed" || program === "gsed")
		return args.some((a) =>
			/(?:^|[;{\n])\s*(?:\d{0,9}|\$)\s*e(?=$|[\s;}])|^s(.)(?:\\.|(?!\1)[^\\]){0,500}\1(?:\\.|(?!\1)[^\\]){0,500}\1[a-z0-9]{0,9}e/.test(
				a,
			),
		);
	return false;
}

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
function pieces(written: string): { piece: string; whole: boolean }[] {
	// in quotes the shell leaves it, and a program that is handed it may not
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell text
	const word = written.replaceAll("${HOME}", "$HOME");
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

/** Words that hold a pattern's sign and are none: the shell's own brackets, and `find`'s. */
const BRACKETS = /^(?:\[|\]|\[\[|\]\]|\{|\}|\{\})$/;
/** How deep a command given to a shell, inside a command given to a shell, is followed. */
const DEPTH_MAX = 3;

/** The paths `command` may name when it is run in `cwd`. */
export function namedPaths(command: string, cwd: string, home: string): Named {
	const paths = new Set<string>();
	/** Paths seen outside quotes. */
	const plain = new Set<string>();
	const walks: Walk[] = [];
	let doubt = false;
	let tooMany = false;
	/** `$PWD` and a change of folder in one command: which folder is meant is not followed. */
	let pwd = false;
	let changed = false;

	const walk = (line: string, at: string[], depth: number) => {
		if (depth > DEPTH_MAX) {
			doubt = true;
			return;
		}
		const read = tokenize(line, cwd, home);
		doubt ||= read.doubt;
		pwd ||= read.pwd;
		let folders = at;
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
			const atHome = /^(?:~|\$HOME)(?=\/|$)/.exec(path)?.[0];
			if (atHome !== undefined) {
				if (home === "") doubt = true;
				path = `${home}${path.slice(atHome.length)}`;
			} else if (/^\$PWD(?=\/|$)/.test(path)) doubt = true;
			if (expands) {
				const parts = path.split("/");
				const glob = parts.findIndex((part) => /[*?[{]/.test(part));
				if (glob >= 0) {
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
			for (const token of part.words) {
				const word = token.word as string;
				if (token.glob && !BRACKETS.test(word) && !URL_.test(word))
					doubt = true;
				// what `~` and `$HOME` mean is then another thing
				if (/^(?:HOME|PWD|OLDPWD|CDPATH)\+?=/.test(word)) doubt = true;
				for (const { piece, whole } of pieces(word))
					for (const path of lead(piece, whole && !token.quoted))
						put(path, token.quoted);
			}
			const [called, ...args] = fromProgram(
				part.words.map((token) => token.word as string),
			);
			if (called === undefined) continue;
			const program = called.split("/").at(-1) ?? "";
			if (elsewhere(program, args)) doubt = true;
			const heredocs = part.bodies.map((n) => read.heredocs[n] ?? "");
			const piped = part.before === "|" || heredocs.length > 0 || part.fed;
			const inline = INLINE.find(([name]) => name.test(program))?.[1];
			if (inline) {
				const script = args.findIndex((a) => a === "-" || !a.startsWith("-"));
				const module = args.indexOf("-m");
				const options = args.slice(
					0,
					script < 0 ? args.length : script + (program === "deno" ? 1 : 0),
				);
				// its program is on the line, or comes through its input
				if (
					options.some((a) => inline.test(a)) ||
					args[script] === "-" ||
					(script < 0 && module < 0 && piped)
				)
					doubt = true;
			}
			if (SHELL.test(program)) {
				const option = args.findIndex((a) => /^-[A-Za-z]*c$/.test(a));
				if (option >= 0) walk(args[option + 1] ?? "", folders, depth + 1);
				else if (operandsOf(args).length === 0) {
					for (const body of heredocs) walk(body, folders, depth + 1);
					if (part.before === "|" || part.fed) doubt = true;
				}
			}
			const search = walked(program, args);
			if (search && walks.length < FOLDERS_MAX)
				walks.push({
					named: search.named.flatMap((n) => lead(n, false)),
					from: folders,
					follows: search.follows,
				});
			else if (search) tooMany = true;

			if (!CHANGES_FOLDER.test(program)) continue;
			changed = true;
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

	walk(command, [cwd], 0);
	// PowerShell writes its paths with `\`, which a shell reads as something else
	if (WINDOWS.test(command)) walk(command.replaceAll("\\", "/"), [cwd], 0);
	const quoted = [...paths].filter((path) => !plain.has(path));
	return {
		paths: [...paths],
		quoted,
		doubt: doubt || (pwd && changed),
		tooMany,
		walks,
	};
}

/** The programs a command starts, each with its arguments. */
export function programsOf(
	command: string,
): { program: string; args: string[] }[] {
	const out: { program: string; args: string[] }[] = [];
	for (const { words } of simple(tokenize(command, "/", "/").tokens)) {
		const [called, ...args] = fromProgram(
			words.map((token) => token.word as string),
		);
		if (called !== undefined)
			out.push({ program: called.split("/").at(-1) ?? "", args });
	}
	return out;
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
