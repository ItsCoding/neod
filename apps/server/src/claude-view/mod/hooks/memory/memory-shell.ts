// A shell command read the way a shell reads it, into words and the commands they make. A small grammar on purpose: what it does
// not know (functions, `case`, `<(…)`, patterns in brackets, …) gives null, and the caller then sends nothing of the command. It
// never guesses and never searches the text.
//
// This file is copied as it is into the Claude Code mod; it imports nothing.

/** One piece of a word. */
export type Part =
	/** Text that stands there as it is. */
	| { is: "text"; text: string; quoted: boolean }
	/** A pattern's sign outside quotes: `*`, `?`, `[abc]`. */
	| { is: "glob"; text: string }
	/** `~` or `$HOME`. */
	| { is: "home"; quoted: boolean }
	/** `$PWD`. */
	| { is: "here"; quoted: boolean }
	/** A number only the shell knows: `$?`, `$$`, `$((…))`. */
	| { is: "number" }
	/** `$NAME`; `cut`: `${NAME%…}` and the like, which take something off its end or its start. */
	| { is: "variable"; name: string; cut?: "end" | "start"; quoted: boolean }
	/** `$(…)`. */
	| { is: "output"; of: Chain[]; quoted: boolean };

export type Word = Part[];

export interface Redirect {
	/** `<<` carries what stands between; `<<<` a word. */
	sign: "<" | ">" | ">>" | "<<" | "<<<";
	word: Word;
}

export type Command =
	| {
			is: "simple";
			sets: { name: string; value: Word }[];
			words: Word[];
			redirects: Redirect[];
	  }
	| { is: "group"; sub: boolean; body: Chain[]; redirects: Redirect[] }
	| {
			is: "for";
			name: string;
			words: Word[];
			body: Chain[];
			redirects: Redirect[];
	  }
	/** `while`, `until`, `if`: every part of them may run. */
	| { is: "either"; parts: Chain[][]; redirects: Redirect[] }
	/** `[[ … ]]` */
	| { is: "test"; words: Word[]; redirects: Redirect[] };

export interface Pipeline {
	commands: Command[];
	/** `!` before it: what follows `&&` runs when it failed. */
	not?: true;
	/** What stands behind it. */
	then: "&&" | "||" | ";";
	/** `&` stands behind it: what follows does not wait for it. */
	apart?: true;
}

/** Pipelines joined by `&&` and `||`, up to the next `;` or line. */
export type Chain = Pipeline[];

const LENGTH_MAX = 200_000;
const DEPTH_MAX = 8;
/** What `{a,b}` and `{1..9}` may make of one word. */
const BRACES_MAX = 64;
/** The longest `[…]` of a pattern. */
const SET_MAX = 200;

/** Thrown inside, never out of here. */
const UNKNOWN = Symbol("not understood");
const fail: () => never = () => {
	throw UNKNOWN;
};

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const OPENING = new Set(["if", "while", "until", "for", "{", "[[", "!"]);
const CLOSING = new Set([
	"then",
	"elif",
	"else",
	"fi",
	"do",
	"done",
	"}",
	"esac",
]);
/** Words that begin what is not read here. */
const UNREAD = new Set([
	"case",
	"select",
	"function",
	"coproc",
	"in",
	"esac",
	"]]",
]);

/** A comma, `..` or bracket of `{…}` outside quotes, until the braces are written out. */
type Raw = Part | { is: "brace"; text: "{" | "," | "}" };

interface Awaited {
	end: string;
	tabs: boolean;
	plain: boolean;
	redirect: Redirect;
}

class Reader {
	private i = 0;
	private awaited: Awaited[] = [];

	constructor(
		private readonly text: string,
		private readonly depth: number,
	) {
		if (text.length > LENGTH_MAX || depth > DEPTH_MAX) fail();
	}

	all(): Chain[] {
		const chains = this.list(null);
		if (this.i < this.text.length || this.awaited.length > 0) fail();
		return chains;
	}

	private at(word: string): boolean {
		return this.text.startsWith(word, this.i);
	}

	/** Passes over spaces, comments and line continuations; with `lines`, over empty lines too. */
	private skip(lines: boolean): void {
		for (;;) {
			const char = this.text[this.i];
			if (char === " " || char === "\t") this.i++;
			else if (char === "\r" && this.text[this.i + 1] === "\n") this.i++;
			else if (char === "\\" && this.text[this.i + 1] === "\n") this.i += 2;
			else if (char === "#") {
				const stop = this.text.indexOf("\n", this.i);
				this.i = stop < 0 ? this.text.length : stop;
			} else if (lines && char === "\n") this.newline();
			else return;
		}
	}

	/** Over the end of a line, and over the heredocs that begin there. */
	private newline(): void {
		this.i++;
		for (const { end, tabs, plain, redirect } of this.awaited.splice(0)) {
			const body: string[] = [];
			let closed = false;
			while (this.i < this.text.length) {
				let stop = this.text.indexOf("\n", this.i);
				if (stop < 0) stop = this.text.length;
				const line = this.text.slice(this.i, stop).replace(/\r$/, "");
				this.i = stop + 1;
				const bare = tabs ? line.replace(/^\t+/, "") : line;
				if (bare === end) {
					closed = true;
					break;
				}
				body.push(bare);
			}
			this.i = Math.min(this.i, this.text.length);
			// a heredoc that is not ended is ended by the end of the command; where that is inside `$(…)`, it is not understood
			if (!closed && this.depth > 0) fail();
			const text = body.join("\n");
			redirect.word = plain
				? [{ is: "text", text, quoted: true }]
				: new Reader(text, this.depth + 1).filled();
		}
	}

	/** The whole text as what stands between double quotes. */
	private filled(): Word {
		const parts: Raw[] = [];
		this.quoted(parts, null);
		return parts as Word;
	}

	/** The next word, if it is made of plain letters only, without taking it. */
	private peek(): string {
		const found = /^(?:\[\[|\]\]|[{}!]|[a-z]+)(?=[\s;|&()<>]|$)/.exec(
			this.text.slice(this.i, this.i + 40),
		);
		return found?.[0] ?? "";
	}

	/** Takes a word of the grammar. */
	private take(word: string): void {
		if (this.peek() !== word) fail();
		this.i += word.length;
	}

	/** Chains up to one of the closing words, `)`, or the end. */
	private list(close: ")" | "word" | null): Chain[] {
		const chains: Chain[] = [];
		let chain: Chain = [];
		for (;;) {
			this.skip(true);
			if (this.i >= this.text.length) {
				if (close !== null) fail();
				break;
			}
			if (this.at(")")) {
				if (close !== ")") fail();
				break;
			}
			if (CLOSING.has(this.peek())) {
				if (close !== "word") fail();
				break;
			}
			this.skip(false);
			const not = this.peek() === "!";
			const commands = this.pipeline();
			let then: Pipeline["then"] = ";";
			const apart = this.at("&") && !this.at("&&");
			if (this.at("&&")) {
				then = "&&";
				this.i += 2;
			} else if (this.at("||")) {
				then = "||";
				this.i += 2;
			} else if (this.at(";;")) fail();
			else if (this.at(";") || this.at("&")) this.i++;
			else if (this.at("\n")) this.newline();
			else if (this.i < this.text.length && !this.at(")")) fail();
			chain.push({
				commands,
				then,
				...(not ? { not } : {}),
				...(apart ? { apart } : {}),
			});
			if (then === ";") {
				chains.push(chain);
				chain = [];
			}
		}
		// `a &&` and nothing behind it
		if (chain.length > 0) fail();
		return chains;
	}

	private pipeline(): Command[] {
		const commands: Command[] = [];
		for (;;) {
			this.skip(commands.length > 0);
			while (this.peek() === "!") {
				this.i++;
				this.skip(false);
			}
			commands.push(this.command());
			this.skip(false);
			if (!this.at("|") || this.at("||")) return commands;
			this.i += this.at("|&") ? 2 : 1;
		}
	}

	private command(): Command {
		const word = this.peek();
		if (UNREAD.has(word) || CLOSING.has(word)) fail();
		if (this.at("((")) return this.sum();
		if (this.at("(")) {
			this.i++;
			const body = this.list(")");
			this.i++;
			return { is: "group", sub: true, body, redirects: this.redirects() };
		}
		if (!OPENING.has(word)) return this.simple();
		this.i += word.length;
		if (word === "{") {
			const body = this.list("word");
			this.take("}");
			return { is: "group", sub: false, body, redirects: this.redirects() };
		}
		if (word === "[[") return this.test();
		if (word === "for") return this.loop();
		const parts = [this.list("word")];
		if (word !== "if") {
			this.take("do");
			parts.push(this.list("word"));
			this.take("done");
		} else {
			this.take("then");
			parts.push(this.list("word"));
			for (;;) {
				const next = this.peek();
				if (next === "fi") break;
				if (next !== "elif" && next !== "else") fail();
				this.take(next);
				parts.push(this.list("word"));
				if (next === "elif") {
					this.take("then");
					parts.push(this.list("word"));
				}
			}
			this.take("fi");
		}
		return { is: "either", parts, redirects: this.redirects() };
	}

	/** `((…))`: numbers only. */
	private sum(): Command {
		const stop = this.text.indexOf("))", this.i);
		if (stop < 0 || !SUM.test(this.text.slice(this.i + 2, stop))) fail();
		this.i = stop + 2;
		return { is: "test", words: [], redirects: this.redirects() };
	}

	private loop(): Command {
		this.skip(false);
		const name = NAME.exec(this.text.slice(this.i, this.i + 100))?.[0];
		if (name === undefined) fail();
		this.i += name.length;
		this.skip(false);
		this.take("in");
		const words: Word[] = [];
		for (;;) {
			this.skip(false);
			if (this.i >= this.text.length) fail();
			if (this.at(";") || this.at("\n")) break;
			words.push(...this.word());
		}
		if (this.at(";")) this.i++;
		this.skip(true);
		this.take("do");
		const body = this.list("word");
		this.take("done");
		return { is: "for", name, words, body, redirects: this.redirects() };
	}

	private test(): Command {
		const words: Word[] = [];
		for (;;) {
			this.skip(true);
			if (this.i >= this.text.length) fail();
			if (this.peek() === "]]") break;
			const sign = /^(?:&&|\|\||[()<>]|=~)/.exec(
				this.text.slice(this.i, this.i + 2),
			)?.[0];
			if (sign === "=~") {
				// a pattern of its own kind, up to the next space
				this.i += 2;
				this.skip(false);
				const pattern = /^[^\s$`"'\\]+/.exec(this.text.slice(this.i));
				if (pattern) this.i += pattern[0].length;
				else words.push(...this.word());
			} else if (sign) this.i += sign.length;
			else words.push(...this.word());
		}
		this.take("]]");
		return { is: "test", words, redirects: this.redirects() };
	}

	private redirects(): Redirect[] {
		const out: Redirect[] = [];
		for (;;) {
			this.skip(false);
			const found = this.redirect();
			if (found === null) return out;
			if (found !== "none") out.push(found);
		}
	}

	/** A redirection where one stands; "none" for one that only joins streams (`2>&1`). */
	private redirect(): Redirect | "none" | null {
		const head = /^(?:\d{0,2}(?:>\||>>|>&|<&|<<<|<<-?|<>|<|>)|&>>|&>)/.exec(
			this.text.slice(this.i, this.i + 6),
		)?.[0];
		if (head === undefined) return null;
		this.i += head.length;
		if (this.at("(")) fail();
		const sign = head.replace(/^\d+/, "");
		if (sign === "<>") fail();
		if (sign.endsWith("&")) {
			const stream = /^(?:\d{1,2}|-)(?![\w./~$"'-])/.exec(
				this.text.slice(this.i, this.i + 4),
			);
			if (stream) {
				this.i += stream[0].length;
				return "none";
			}
			if (sign === "<&") fail();
		}
		this.skip(false);
		if (sign === "<<" || sign === "<<-") {
			const end = /^(["']?)(\\?)([\w.!@%+-]{1,80})\1(?=[\s;|&()<>]|$)/.exec(
				this.text.slice(this.i, this.i + 90),
			);
			if (!end) fail();
			this.i += end[0].length;
			const redirect: Redirect = { sign: "<<", word: [] };
			this.awaited.push({
				end: end[3] as string,
				tabs: sign === "<<-",
				plain: end[1] !== "" || end[2] !== "",
				redirect,
			});
			return redirect;
		}
		const words = this.word();
		if (words.length !== 1) fail();
		return {
			sign:
				sign === "<<<" || sign === "<"
					? sign
					: sign.includes(">>")
						? ">>"
						: ">",
			word: words[0] as Word,
		};
	}

	private simple(): Command {
		const sets: { name: string; value: Word }[] = [];
		const words: Word[] = [];
		const redirects: Redirect[] = [];
		for (;;) {
			this.skip(false);
			const char = this.text[this.i];
			if (char === undefined || "\n;|&)".includes(char)) {
				if (!this.at("&>")) break;
			}
			if (char === "(") fail();
			const redirect = this.redirect();
			if (redirect !== null) {
				if (redirect !== "none") redirects.push(redirect);
				continue;
			}
			if (words.length === 0) {
				const set = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)/.exec(
					this.text.slice(this.i, this.i + 200),
				);
				if (set) {
					// adding to what is there: what that is is not followed
					if (set[2] !== "=") fail();
					this.i += set[0].length;
					if (this.at("(")) fail();
					const value = this.ended() ? [[]] : this.word(true);
					if (value.length !== 1) fail();
					sets.push({ name: set[1] as string, value: value[0] as Word });
					continue;
				}
			}
			words.push(...this.word());
		}
		if (sets.length + words.length + redirects.length === 0) fail();
		return { is: "simple", sets, words, redirects };
	}

	/** Whether a word ends here. */
	private ended(): boolean {
		const char = this.text[this.i];
		return char === undefined || " \t\n;|&()<>".includes(char);
	}

	/** One word; more where braces make several of it. `set`: it is the value of a variable, where they do not. */
	private word(set = false): Word[] {
		const parts: Raw[] = [];
		const start = this.i;
		const text = (more: string, quoted: boolean) => {
			const last = parts.at(-1);
			if (last?.is === "text" && last.quoted === quoted) last.text += more;
			else parts.push({ is: "text", text: more, quoted });
		};
		if (this.at("~")) {
			const name = /^~[^\s/;|&()<>"'$]*/.exec(this.text.slice(this.i));
			// somebody else's home folder, or a folder the shell remembers
			if (name?.[0] !== "~") fail();
			this.i++;
			parts.push({ is: "home", quoted: false });
		}
		while (!this.ended()) {
			const char = this.text[this.i] as string;
			const next = this.text[this.i + 1];
			if (char === "'") {
				const close = this.text.indexOf("'", this.i + 1);
				if (close < 0) fail();
				text(this.text.slice(this.i + 1, close), true);
				this.i = close + 1;
			} else if (char === "$" && next === "'") {
				const close = this.text.indexOf("'", this.i + 2);
				const inner = this.text.slice(this.i + 2, close);
				// `\x2e` and the like write any sign
				if (close < 0 || /\\[^nt]/.test(inner)) fail();
				text(inner.replaceAll("\\n", "\n").replaceAll("\\t", "\t"), true);
				this.i = close + 1;
			} else if (char === '"' || (char === "$" && next === '"')) {
				this.i += char === "$" ? 2 : 1;
				text("", true);
				this.quoted(parts, '"');
			} else if (char === "\\") {
				if (next === undefined) fail();
				if (next !== "\n") text(next as string, true);
				this.i += 2;
			} else if (char === "`") fail();
			else if (char === "$") this.dollar(parts, false);
			else if (char === "*" || char === "?") {
				parts.push({ is: "glob", text: char });
				this.i++;
			} else if (char === "[") {
				const set_ = /^\[[^\]\s;|&()<>"'`$/]*\]?/.exec(
					this.text.slice(this.i, this.i + SET_MAX),
				);
				if (set_ && set_[0].length >= SET_MAX) fail();
				if (set_ && set_[0].length > 2 && set_[0].endsWith("]")) {
					parts.push({ is: "glob", text: set_[0] });
					this.i += set_[0].length;
				} else {
					text("[", false);
					this.i++;
				}
			} else if (char === "{" || char === "}" || char === ",") {
				if (set) text(char, false);
				else parts.push({ is: "brace", text: char });
				this.i++;
			} else {
				const run = /^[^\s;|&()<>"'`$\\*?[{},]+/.exec(this.text.slice(this.i));
				if (!run) fail();
				text(run[0], false);
				this.i += run[0].length;
			}
		}
		// `name()`, `*(…)`, `@(…)`
		if (this.at("(") || this.i === start) fail();
		return written(parts);
	}

	/** What stands between double quotes, up to `close` (or the end), which is taken too. */
	private quoted(parts: Raw[], close: '"' | null): void {
		const text = (more: string) => {
			const last = parts.at(-1);
			if (last?.is === "text" && last.quoted) last.text += more;
			else parts.push({ is: "text", text: more, quoted: true });
		};
		for (;;) {
			const char = this.text[this.i];
			if (char === undefined) {
				if (close !== null) fail();
				return;
			}
			if (char === close) {
				this.i++;
				return;
			}
			if (char === "`") fail();
			if (char === "\\") {
				const next = this.text[this.i + 1];
				if (next === "\n") this.i += 2;
				else if (next !== undefined && '$`"\\'.includes(next)) {
					if (next === '"' && close === null) text("\\");
					text(next);
					this.i += 2;
				} else {
					text("\\");
					this.i++;
				}
			} else if (char === "$") this.dollar(parts, true);
			else {
				const run = /^[^"\\$`]+/.exec(this.text.slice(this.i))?.[0] ?? char;
				text(run);
				this.i += run.length;
			}
		}
	}

	/** At a `$`. */
	private dollar(parts: Raw[], quoted: boolean): void {
		const rest = this.text.slice(this.i + 1, this.i + 400);
		const text = (more: string) => {
			const last = parts.at(-1);
			if (last?.is === "text" && last.quoted === quoted) last.text += more;
			else parts.push({ is: "text", text: more, quoted });
		};
		if (rest.startsWith("((")) {
			const stop = this.text.indexOf("))", this.i);
			if (stop < 0 || !SUM.test(this.text.slice(this.i + 3, stop))) fail();
			parts.push({ is: "number" });
			this.i = stop + 2;
			return;
		}
		if (rest.startsWith("(")) {
			this.i += 2;
			const inner = new Reader(this.text.slice(this.i), this.depth + 1);
			const of = inner.list(")");
			if (inner.awaited.length > 0) fail();
			this.i += inner.i + 1;
			parts.push({ is: "output", of, quoted });
			return;
		}
		const name = NAME.exec(rest)?.[0];
		if (name !== undefined) {
			parts.push(variable(name, quoted));
			this.i += 1 + name.length;
			return;
		}
		if (/^[?#$!]/.test(rest)) {
			parts.push({ is: "number" });
			this.i += 2;
			return;
		}
		const braces =
			/^\{([A-Za-z_][A-Za-z0-9_]*)(?:(%%?|##?)([^{}$`"'\\]{0,80}))?\}/.exec(
				rest,
			);
		if (braces) {
			const part = variable(braces[1] as string, quoted);
			if (braces[2] !== undefined) {
				if (part.is !== "variable") fail();
				part.cut = braces[2].startsWith("%") ? "end" : "start";
			}
			parts.push(part);
			this.i += 1 + braces[0].length;
			return;
		}
		// arguments of a script, lists, `${a:-b}` and all the rest
		if (/^[A-Za-z0-9_@*{-]/.test(rest)) fail();
		text("$");
		this.i++;
	}
}

/** What may stand in a sum: names and numbers, nothing that runs or reads. */
const SUM = /^[\w\s+*/%<>=!&|^~?:()$-]*$/;

const variable = (name: string, quoted: boolean): Part =>
	name === "HOME"
		? { is: "home", quoted }
		: name === "PWD"
			? { is: "here", quoted }
			: { is: "variable", name, quoted };

/** The words a word with braces makes: `a{b,c}` is `ab` and `ac`. */
function written(parts: Raw[]): Word[] {
	const opens = (p: Raw) => p.is === "brace" && p.text === "{";
	if (parts.filter(opens).length > BRACES_MAX) fail();
	const open = parts.findIndex(opens);
	const plain = (raw: Raw): Part =>
		raw.is === "brace" ? { is: "text", text: raw.text, quoted: false } : raw;
	if (open < 0) return [joined(parts.map(plain))];
	let depth = 0;
	let close = -1;
	const commas: number[] = [];
	for (let i = open; i < parts.length; i++) {
		const part = parts[i] as Raw;
		if (part.is !== "brace") continue;
		if (part.text === "{") depth++;
		else if (part.text === "," && depth === 1) commas.push(i);
		else if (part.text === "}" && --depth === 0) {
			close = i;
			break;
		}
	}
	if (close < 0) return [joined(parts.map(plain))];
	const before = parts.slice(0, open);
	const after = parts.slice(close + 1);
	const inner = parts.slice(open + 1, close);
	let choices: Raw[][] | null = null;
	if (commas.length > 0) {
		choices = [];
		let from = open + 1;
		for (const comma of [...commas, close]) {
			choices.push(parts.slice(from, comma));
			from = comma + 1;
		}
	} else {
		const only = inner.length === 1 ? inner[0] : undefined;
		if (only?.is === "text" && !only.quoted && only.text.includes("..")) {
			const range = /^(\d{1,6})\.\.(\d{1,6})$/.exec(only.text);
			if (!range) fail();
			const [a, b] = [Number(range[1]), Number(range[2])];
			if (Math.abs(a - b) >= BRACES_MAX) fail();
			choices = [];
			for (let n = Math.min(a, b); n <= Math.max(a, b); n++)
				choices.push([{ is: "text", text: String(n), quoted: false }]);
		}
	}
	const out: Word[] = [];
	if (choices === null) {
		// `{}` and `{x}` are themselves
		const text = (sign: string): Raw => ({
			is: "text",
			text: sign,
			quoted: false,
		});
		out.push(...written([...before, text("{"), ...inner, text("}"), ...after]));
	} else
		for (const choice of choices) {
			out.push(...written([...before, ...choice, ...after]));
			if (out.length > BRACES_MAX) fail();
		}
	return out;
}

/** Neighbouring texts of one kind as one. */
function joined(parts: Part[]): Word {
	const out: Part[] = [];
	for (const part of parts) {
		const last = out.at(-1);
		if (
			part.is === "text" &&
			last?.is === "text" &&
			last.quoted === part.quoted
		)
			last.text += part.text;
		else out.push({ ...part });
	}
	return out;
}

/** The commands of a line or script, or null where not every sign of it is understood. */
export function readShell(text: string): Chain[] | null {
	try {
		return new Reader(text, 0).all();
	} catch (error) {
		if (error === UNKNOWN || error instanceof RangeError) return null;
		throw error;
	}
}
