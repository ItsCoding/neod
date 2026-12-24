// Cutting by value: what the files that hold secrets have in them is cut wherever it is about to be sent, whatever brought it
// there. The computer reads those files for this and for nothing else: no value of them is kept, logged or sent. And the net
// for values that are in no file any more: a name in capitals keeps its name and loses its value.
//
// This file is copied as it is into the Claude Code mod; it imports nothing. One pass over the text for every rule.

const MARK = "[secret removed: secret file]";
const BLANK = "[secret removed: password]";

/** A shorter value would cut ordinary words apart. */
const VALUE_MIN = 6;

/** Words that are settings and not secrets: a value that is one of them is cut only as a whole line of its file. */
const WORDS = new Set(
	"false true null none undefined enabled disabled default localhost development production staging testing verbose warning warnings postgres postgresql mariadb mongodb sqlite password changeme example secret public private console silent stdout stderr strict always never automatic unknown internal external primary replica master server client".split(
		" ",
	),
);

/** A part of an address that is long and mixes letters with digits: what a webhook's address carries its right in. */
const CARRIED =
	/(?:^|[/?&=])(?=[^/?&=]{0,200}\d)(?=[^/?&=]{0,200}[A-Za-z])[^/?&=]{16}/;

/** A value that says nothing: a word, a number, an address, a path, the project's own name. */
function ordinary(value: string, names: ReadonlySet<string>): boolean {
	const lower = value.toLowerCase();
	if (WORDS.has(lower) || names.has(lower)) return true;
	if (/^[+-]?[\d._:-]+$/.test(value)) return true;
	// a host or an address: in lower case only, so that a token with dots is none
	if (
		/^(?:[a-z0-9](?:[a-z0-9-]{0,40})\.){1,10}[a-z]{2,24}(?::\d{1,5})?$/.test(
			value,
		)
	)
		return true;
	if (/^[\w.+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}$/.test(value))
		return true;
	const address = /^[a-z][a-z0-9+.-]{0,20}:\/\/[^/?#@\s]*/i.exec(value)?.[0];
	if (address !== undefined) {
		const rest = value.slice(address.length);
		return (
			!rest.includes("@") &&
			!CARRIED.test(rest) &&
			!/(?:token|key|secret|password|auth|sig)=/i.test(rest)
		);
	}
	return (
		/^(?:~|\.{0,2})\/[\w./-]*$/.test(value) &&
		value.split("/").every((part) => part.length < 24)
	);
}

/** A name with its value, in the ways files write them. */
const ASSIGNED =
	/^(?:(?:export|set|ENV|ARG)[ \t]+)?["']?[\w.\-[\]]{1,120}["']?[ \t]{0,20}[=:][ \t]{0,20}(.*)$/;

/** A value without what stands around it: quotes, a comma, and after an unquoted one a comment. */
function bare(written: string): string {
	let value = written.trim();
	while (value.endsWith(",") || value.endsWith(";")) value = value.slice(0, -1);
	const quote = value[0];
	if (quote === '"' || quote === "'") {
		const end = value.indexOf(quote, 1);
		if (end > 0) return value.slice(1, end);
	}
	const comment = value.search(/[ \t]#/);
	return (comment < 0 ? value : value.slice(0, comment)).trim();
}

/** The values one line of a file holds. */
function valuesOf(line: string): string[] {
	const text = line.replace(/^[#;]+[ \t]*/, "");
	const out: string[] = [];
	const assigned = ASSIGNED.exec(text)?.[1];
	if (assigned !== undefined) {
		out.push(bare(assigned));
		// YAML and properties may hold quotes or signs that are part of the value
		out.push(assigned.trim());
	}
	// what stands in quotes; a key of JSON is a name
	for (const [, double, single, key] of text.matchAll(
		/(?:"((?:\\.|[^"\\])*)"|'([^']*)')([ \t]*:)?/g,
	)) {
		if (key !== undefined) continue;
		const quoted = double ?? single ?? "";
		out.push(quoted);
		if (quoted.includes("\\")) out.push(quoted.replace(/\\(["\\/])/g, "$1"));
	}
	// `login name password secret`, as `.netrc` has it
	for (const [, spoken] of text.matchAll(
		/\b(?:password|passwd|login|account)[ \t]+(\S+)/g,
	))
		out.push(spoken as string);
	for (const [, password] of text.matchAll(/:\/\/[^/\s:@]{0,200}:([^@/\s]+)@/g))
		out.push(password as string);
	// a line that is one word: a key's line, a token in a file of its own
	if (!/[ \t]/.test(text)) {
		out.push(text);
		// `host:port:database:user:password`
		const fields = text.split(":");
		if (fields.length > 2) out.push(fields.at(-1) as string);
	}
	return out;
}

const bytesOf = (text: string) => new TextEncoder().encode(text);

const ALPHABET =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const [a = 0, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]];
		const three = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
		out += ALPHABET[three >> 18];
		out += ALPHABET[(three >> 12) & 63];
		out += b === undefined ? "=" : ALPHABET[(three >> 6) & 63];
		out += c === undefined ? "=" : ALPHABET[three & 63];
	}
	return out;
}

const urlSafe = (text: string) =>
	text.replaceAll("+", "-").replaceAll("/", "_");

/** The ways a value may be written on its way out. */
function written(value: string): string[] {
	const out = new Set([value]);
	const bytes = bytesOf(value);
	const coded = base64(bytes);
	// with and without padding, and the part that stays the same when more follows the value
	const stable = coded.slice(0, Math.floor(bytes.length / 3) * 4);
	for (const form of [coded, coded.replace(/=+$/, ""), stable])
		if (form.length >= 8) {
			out.add(form);
			out.add(urlSafe(form));
		}
	try {
		out.add(encodeURIComponent(value));
	} catch {
		// half a sign
	}
	out.add(JSON.stringify(value).slice(1, -1));
	out.add(value.replace(/(["\\$`!])/g, "\\$1"));
	out.add(value.replaceAll("'", "'\\''"));
	return [...out];
}

/** The start of a needle, by which the text is looked through once. */
const HEAD = VALUE_MIN;

/** Where any of the needles stands in `text`, replaced. */
function finder(needles: Iterable<string>): (text: string) => string {
	const heads = new Map<string, string[]>();
	/** One bit for each pair of first signs that starts a needle: most places of a text end here. */
	const pairs = new Uint8Array(1 << 16);
	const pair = (a: number, b: number) => ((a << 8) ^ b) & 0xffff;
	for (const needle of needles) {
		if (needle.length < VALUE_MIN) continue;
		pairs[pair(needle.charCodeAt(0), needle.charCodeAt(1))] = 1;
		const head = needle.slice(0, HEAD);
		const list = heads.get(head);
		if (list) list.push(needle);
		else heads.set(head, [needle]);
	}
	for (const list of heads.values()) list.sort((a, b) => b.length - a.length);
	return (text) => {
		let out = "";
		/** Up to where the text is copied, and up to where the last needle found reaches. */
		let copied = 0;
		let reach = 0;
		const last = text.length - VALUE_MIN;
		let first = text.charCodeAt(0);
		for (let i = 0; i <= last; i++) {
			const second = text.charCodeAt(i + 1);
			const bit = pairs[pair(first, second)];
			first = second;
			if (!bit) continue;
			const list = heads.get(text.slice(i, i + HEAD));
			if (!list) continue;
			const found = list.find((needle) => text.startsWith(needle, i));
			if (found === undefined) continue;
			if (i >= reach) {
				out += text.slice(copied, i) + MARK;
				copied = i + found.length;
			} else copied = Math.max(copied, i + found.length);
			reach = copied;
		}
		return copied === 0 ? text : out + text.slice(copied);
	};
}

/** The ways one piece of a line may have been dressed up: a diff's mark, a number, a path, quotes and escaping. */
function plain(segment: string): string[] {
	const trimmed = segment.trim();
	const unmarked = trimmed.replace(/^[+\->][ \t]*/, "");
	const out = [trimmed, unmarked];
	for (const text of [trimmed, unmarked]) {
		out.push(text.replace(/^\d{1,9}[ \t]+/, ""));
		out.push(text.replace(/^(?:[^\s:="']{1,300}:)?\d{1,9}[:-][ \t]*/, ""));
		out.push(text.replace(/^[^\s:="']{1,300}:[ \t]*/, ""));
	}
	for (const text of [...out]) {
		if (text.includes("\\") || text.startsWith('"'))
			out.push(
				text
					.replace(/^"|",?$/g, "")
					.replace(/\\t/g, "\t")
					.replace(/\\(["\\/$`'! ])/g, "$1")
					.trim(),
			);
	}
	return out;
}

/** What ends a line: a new line, or one written as JSON writes it. */
const BREAK = /(\r?\n|\\r\\n|\\n)/;

/**
 * Cuts what `files` hold: every line of theirs that appears whole, and every value of theirs wherever it stands, also in
 * base64 and as an address writes it. `names` are the project's own, which are no secret.
 */
export function valueCutter(
	files: readonly string[],
	names: readonly string[],
): (text: string) => string {
	const own = new Set(names.map((name) => name.toLowerCase()));
	const lines = new Set<string>();
	const needles = new Set<string>();
	for (const file of files)
		for (const raw of file.split(/\r?\n/)) {
			const line = raw.trim();
			if (line.length < VALUE_MIN || !/[A-Za-z0-9]/.test(line)) continue;
			lines.add(line);
			lines.add(line.replace(/^export[ \t]+/, ""));
			for (const value of valuesOf(line))
				if (value.length >= VALUE_MIN && !ordinary(value, own))
					for (const form of written(value)) needles.add(form);
		}
	if (lines.size === 0) return (text) => text;
	const values = finder(needles);
	return (text) => {
		const parts = text.split(BREAK);
		let changed = false;
		for (let i = 0; i < parts.length; i += 2) {
			const part = parts[i] as string;
			if (part.length < VALUE_MIN) continue;
			if (plain(part).some((form) => lines.has(form))) {
				parts[i] = MARK;
				changed = true;
			}
		}
		return values(changed ? parts.join("") : text);
	};
}

/** Words that programs print in capitals before a sentence. */
const LEVELS = new Set(
	"ERROR ERR WARN WARNING INFO DEBUG TRACE FATAL NOTE TODO FIXME HINT FAIL PASS OK URL HTTP HTTPS".split(
		" ",
	),
);

/**
 * `NAME=value` or `NAME: value` with the name in capitals, also behind a diff's mark or a search's path. Each part starts with
 * what the one before cannot take.
 */
const CAPITALS =
	/^([ \t]{0,40}(?:[+\->][ \t]{0,4})?(?:[^\s:="']{1,200}:)?(?:\d{1,9}[:-][ \t]{0,4})?(?:(?:export|declare -x|ENV|ARG)[ \t]{1,4})?["']?)([A-Z][A-Z0-9_]{0,80})(["']?[ \t]{0,4}[=:][ \t]{0,4})(.*)$/;

function blank(line: string): string {
	const found = CAPITALS.exec(line);
	if (!found) return line;
	const [, before, name = "", between = "", value = ""] = found;
	const rest = value.trim();
	if (rest === "" || /^["']{2}[,;]?$/.test(rest)) return line;
	if (rest.startsWith("[secret removed")) return line;
	if (between.includes(":")) {
		if (name.length < 2 || LEVELS.has(name)) return line;
		// a sentence behind a word in capitals is not a setting
		if (!name.includes("_") && !/^(?:"[^"]*"|\S+)[,;]?$/.test(rest))
			return line;
		// `C:\tools`
		if (rest.startsWith("\\")) return line;
	} else if (rest.startsWith("=")) return line;
	return `${before}${name}${between}${BLANK}`;
}

/** The net for what a command printed: a name in capitals keeps its name and loses its value. */
export function blankAssignments(text: string): string {
	const parts = text.split(BREAK);
	for (let i = 0; i < parts.length; i += 2)
		parts[i] = blank(parts[i] as string);
	return parts.join("");
}
