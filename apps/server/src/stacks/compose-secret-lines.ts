// The passwords of a compose file by its lines alone: for a file, or a line cut out of one, that no parser reads. Whoever may
// write in a stack's folder can make neod read such a text, so all of this takes time in proportion to its length: a pattern
// finds where a value starts, and code walks to its end once.
import {
	hideAddress,
	hideDevice,
	hideUserinfo,
	SECRET_HIDDEN,
} from "@neo/shared";

const isBlank = (c: string | undefined): boolean =>
	c === " " || c === "\t" || c === "\r";

/** Where the text of `[from, to)` ends without the blanks behind it. */
function trimmed(text: string, from: number, to: number): number {
	let end = to;
	while (end > from && isBlank(text[end - 1])) end--;
	return end;
}

const lineEnd = (text: string, from: number): number => {
	const end = text.indexOf("\n", from);
	return end < 0 ? text.length : end;
};

/**
 * Whether a name holds a secret. A line pass also says which sign stands behind it (`:` or `=`) and what follows on its line,
 * for a caller that reads ordinary text too.
 */
export type SecretName = (
	name: string,
	sign?: string,
	rest?: string,
) => boolean;

interface Value {
	from: number;
	to: number;
	/** Its quote is not closed on this line. */
	open: boolean;
}

/** The value from `from` to the quote that closes it, or to `end` when none does. */
function quoted(text: string, from: number, end: number, quote: string): Value {
	for (let i = from; i < end; i++) {
		if (quote === '"' && text[i] === "\\") i++;
		else if (text[i] === quote) {
			if (quote === "'" && text[i + 1] === "'") i++;
			else return { from, to: i, open: false };
		}
	}
	return { from, to: trimmed(text, from, end), open: true };
}

/** Whether the bracket or comma at `i` ends a value: one inside a password has other things behind it. */
function ends(text: string, i: number): boolean {
	const next = text[i + 1];
	if (next === undefined || next === "\n" || isBlank(next)) return true;
	return text[i] !== "," && (next === "," || next === "}" || next === "]");
}

/** The value that starts at `at`, on its line: a string in quotes, or up to a comment or one of `stops`. */
function valueAt(text: string, at: number, stops: string): Value {
	const end = lineEnd(text, at);
	const first = text[at];
	if (at < end && (first === '"' || first === "'"))
		return quoted(text, at + 1, end, first);
	let to = at;
	for (; to < end; to++) {
		const c = text[to] as string;
		if (c === "#" && to > at && isBlank(text[to - 1])) break;
		if (stops.includes(c) && ends(text, to)) break;
	}
	return { from: at, to: trimmed(text, at, to), open: false };
}

// ---- names whose value is hidden in part ----

/** `name: value` wherever it stands in a line, also in a flow map or in a line cut out of one. */
const named = (name: string) =>
	new RegExp(`(?<![\\w.-])["']?(?:${name})["']?[ \\t]*[:=][ \\t]*`, "g");

const OPTIONS = named("o");
const DEVICE = named("device");
/** A log driver's address option (`loki-url`, `gelf-address`, ...). */
const ADDRESS = named("[a-z][a-z0-9]*(?:-[a-z0-9]+)*-(?:url|address|endpoint)");
/** `pass=` and its kin: a mount option, wherever the line was cut. */
const PASSWORD_OPTION = /(?<![\w-])(?:password2?|passwd|pass)=/gi;

/**
 * A reference, also in quotes: it stays, and is not walked. A walk that hides nothing would be made again from every head
 * of its line.
 */
const isReference = (text: string, at: number): boolean =>
	/^["']?\$/.test(text.slice(at, at + 2));

/** Every value behind `head`, changed by `hide`; a reference stays. */
function inLines(
	text: string,
	head: RegExp,
	read: (text: string, at: number) => Value | null,
	hide: (value: string) => string,
): string {
	let out = "";
	let done = 0;
	for (const match of text.matchAll(head)) {
		const at = match.index + match[0].length;
		if (match.index < done || isReference(text, at)) continue;
		const value = read(text, at);
		if (!value) continue;
		const written = text.slice(value.from, value.to);
		if (written === "") continue;
		out += text.slice(done, value.from) + hide(written);
		done = value.to;
	}
	return out + text.slice(done);
}

const scalar = (text: string, at: number): Value | null =>
	"{[|>*".includes(text[at] ?? "{") ? null : valueAt(text, at, "}");

function mountOption(text: string, at: number): Value | null {
	if (text.startsWith(SECRET_HIDDEN, at)) return null;
	const end = lineEnd(text, at);
	let to = at;
	while (
		to < end &&
		!",\"'".includes(text[to] as string) &&
		!(text[to] === "}" && ends(text, to))
	)
		to++;
	return { from: at, to: trimmed(text, at, to), open: false };
}

// ---- names of a secret ----

/** A name with a value: at the start of a line, or in a flow map or list. */
const NAME =
	/(^[ \t]*(?:-[ \t]+)*|[{,[][ \t]*)(["']?)([A-Za-z_][\w.-]*)["']?[ \t]*([:=])[ \t]*/g;
/** What stands below a name that holds a map, not a value. */
const ENTRY =
	/^(?:-[ \t]+)*(?:[{}\]]|<<[ \t]*:|["']?[\w./-]+["']?[ \t]*:(?:[ \t]|$))/;

/** What goes on below the line of a secret's name. */
interface Below {
	/** The lines that belong to it are indented by more than this. */
	indent: string;
	/** Nothing stood behind the name: a value, a list of values or a map may follow. */
	empty: boolean;
	/** A block scalar or an open quote: a "#" there is part of it. */
	raw: boolean;
	/** No line has followed yet. */
	first: boolean;
}

const indentOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";

/** A tab where spaces belong is the mistake that breaks such a file: it must not show what is behind it. */
const isBelow = (indent: string, base: string): boolean =>
	indent.length > base.length ||
	(indent.includes("\t") && !base.startsWith(indent));

/** A line below a secret's name as it is shown; null when it is not part of the value. `ended`: nothing after it is. */
function continued(
	line: string,
	value: Below,
): { line: string; ended: boolean } | null {
	const text = line.trim();
	if (text === "" || (text.startsWith("#") && !value.raw))
		return { line, ended: false };
	const indent = indentOf(line);
	const inside = isBelow(indent, value.indent);
	if (!value.empty)
		return inside ? { line: `${indent}${SECRET_HIDDEN}`, ended: false } : null;
	if (ENTRY.test(text) || /^(?:---|\.\.\.)/.test(text)) return null;
	const item = /^(?:-[ \t]+)+/.exec(text)?.[0] ?? "";
	if (!inside && !(item === "" ? value.first : indent === value.indent))
		return null;
	return {
		line: /^["']?\$/.test(text.slice(item.length))
			? line
			: `${indent}${item}${SECRET_HIDDEN}`,
		ended: !inside && item === "",
	};
}

/** One line with the values under a secret's name hidden, and what of the last one goes on below it. */
function hideNamed(
	line: string,
	secret: SecretName,
): { line: string; below: Below | null } {
	let out = "";
	let done = 0;
	let below: Below | null = null;
	const own = indentOf(line);
	for (const match of line.matchAll(NAME)) {
		const [head, lead = "", quote = "", name = "", sep] = match;
		const at = match.index + head.length;
		// (a line can be any length: only its start is read for what kind of value it is)
		if (match.index < done || !secret(name, sep, line.slice(at, at + 200)))
			continue;
		// `secrets:/run/x` is a mount, `,pass=x` an option of one
		if (sep === ":" ? line[at] === "/" && line[at - 1] === ":" : lead === ",")
			continue;
		const start = !/[{,[]/.test(lead);
		const indent = start && sep === ":" ? lead.replaceAll("-", " ") : own;
		const next = (empty: boolean, raw: boolean): Below => ({
			indent,
			empty,
			raw,
			first: true,
		});
		const first = line[at];
		if (
			first === undefined ||
			first === "\r" ||
			(first === "#" && sep === ":")
		) {
			below = next(true, false);
			break;
		}
		if (/^[|>][-+0-9]*[ \t\r]*(?:#.*)?$/.test(line.slice(at))) {
			below = next(false, true);
			break;
		}
		// (in `"NAME=value"` a quote behind the `=` is part of the value)
		const inName = quote !== "" && sep === "=";
		if (first === "$" || first === "{" || (!inName && isReference(line, at)))
			continue;
		if (line.startsWith(SECRET_HIDDEN, at)) {
			below = start ? next(false, false) : null;
			continue;
		}
		let value: Value;
		if (first === "[") {
			const close = line.indexOf("]", at);
			value = {
				from: at,
				to: close < 0 ? line.length : close + 1,
				open: close < 0,
			};
		} else if (inName)
			// `"NAME=value"`: the quote stands before the name
			value = quoted(line, at, line.length, quote);
		else value = valueAt(line, at, start ? "" : ",}]");
		if (value.to === value.from) continue;
		const written = line.slice(value.from, value.to);
		if (written.startsWith("$") || written === SECRET_HIDDEN) continue;
		out += line.slice(done, value.from) + SECRET_HIDDEN;
		done = value.to;
		const plain = value.from === at && first !== "[" && quote === "";
		// behind an anchor or a tag the value itself may start a block, or stand below
		const tagged = plain && /^[&!]/.test(written);
		const block = tagged && /[ \t][|>][-+0-9]*$/.test(written.slice(-8));
		below =
			value.open || block
				? next(false, true)
				: start && plain
					? next(tagged && !/[ \t]/.test(written), false)
					: null;
	}
	return { line: out + line.slice(done), below };
}

function hideSecretNames(text: string, secret: SecretName): string {
	let below: Below | null = null;
	return text
		.split("\n")
		.map((line) => {
			if (below) {
				const part = continued(line, below);
				if (part) {
					if (line.trim() !== "") below.first = false;
					if (part.ended) below = null;
					return part.line;
				}
			}
			const own = hideNamed(line, secret);
			below = own.below;
			return own.line;
		})
		.join("\n");
}

/**
 * What is hidden by the text alone: mount options, shares, log addresses, URLs, and the value of every name that `secret`
 * says holds one, on its line and on the lines below that belong to it.
 */
export function hideSecretLines(
	text: string,
	hideOptions: (options: string) => string,
	secret: SecretName,
): string {
	let out = inLines(text, OPTIONS, scalar, (value) =>
		value.includes("=") ? hideOptions(value) : value,
	);
	out = inLines(out, DEVICE, scalar, (value) =>
		value.includes("//") ? hideDevice(value) : value,
	);
	out = inLines(out, ADDRESS, scalar, hideAddress);
	out = inLines(out, PASSWORD_OPTION, mountOption, () => SECRET_HIDDEN);
	return hideUserinfo(hideSecretNames(out, secret));
}
