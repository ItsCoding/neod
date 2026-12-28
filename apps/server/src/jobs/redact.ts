// (shapes only: PEM and PGP keys, URL userinfo, Authorization and Bearer values, password hashes, `token=` style pairs).
// Every scan here takes time in step with the length of the text: it runs on the event loop, on texts of megabytes.

const PLACEHOLDER = "[redacted]";

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
// a header with a quote right behind it is one a command only names
const PEM_BLOCK = new RegExp(
	`${PEM_BEGIN.source}(?!["'\`)])[\\s\\S]*?(?:${PEM_END.source}|$)`,
	"g",
);

/** `scheme://user:`, the start of a URL that holds a password. A port (`host:8080/path@x`) is not one, hence the lookahead. */
const URL_LOGIN =
	/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:(?!\d{1,5}(?:[/?#]|$))/i;

/** The scheme's word goes with the value. */
const AUTHORIZATION =
	/\b(Authorization\s*[:=]\s*)((?:(?:Bearer|Basic|Token)\s+)?[^\s"',;]+)/gi;
const BEARER = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
/** scheme://token@host (a token as the whole userinfo, no colon). */
const URL_TOKEN =
	/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]{8,})(?=@)/gi;

/**
 * Password hashes as `/etc/shadow`, htpasswd files and applications write them. Every part is bounded. A compose file
 * doubles each `$`.
 */
const HASHES = [
	String.raw`\$(?:[156]|apr1)\$(?:rounds=\d{1,9}\$)?[./A-Za-z0-9]{1,16}\$[./A-Za-z0-9]{22,90}`,
	String.raw`\$2[abxy]?\$\d\d\$[./A-Za-z0-9]{53}`,
	String.raw`\$(?:y|gy|7)\$[./A-Za-z0-9]{1,64}\$[./A-Za-z0-9]{0,128}\$[./A-Za-z0-9]{32,128}`,
	String.raw`\$argon2(?:id|i|d)\$v=\d{1,3}\$m=\d{1,9},t=\d{1,9},p=\d{1,3}\$[A-Za-z0-9+/]{1,128}\$[A-Za-z0-9+/]{1,128}`,
].map(
	(source) =>
		new RegExp(
			source.replaceAll("\\$", () => "\\$\\$?"),
			"g",
		),
);

// The words of a name that say its value is a secret, also as part of a longer one (access_token, client_secret,
// GIT_TOKEN_VALUE). The name starts at the beginning of a run of name characters and its other parts are capped at 64
// characters.
const PLAIN_WORDS =
	"token|secret|password|passwd|api[_-]?key|db[_-]?(?:pass|pwd)(?![a-z])";
const KEY_WORDS =
	"private[_-]?key|preshared[_-]?key|encryption[_-]?key|access[_-]?key[_-]?id|passphrase|(?<![a-z])psk(?![a-z])";
/** A mark this or another scrubber left where a secret stood. */
const MARKED = String.raw`\[(?:redacted\]|secret removed:)`;
/**
 * A quoted value after a name that ends in such a word is taken whole, with the spaces in it. The name is bare or quoted
 * itself (`password = "a b"`, `"password": "a b"`), so the end of a quoted sentence is no name. `between` is what may
 * stand around the sign.
 */
const quoted = (words: string, between: string) =>
	new RegExp(
		`(?<![\\w-])(["']?)([\\w-]{0,64}?(?:${words})(?:[_-]?(?:\\d{1,3}|value))?)(\\1${between}[:=]${between})(["'])(?!${MARKED})((?:\\\\.|(?!\\4)[^\\\\\\r\\n]){4,1000})\\4`,
		"gi",
	);
const QUOTED = quoted(PLAIN_WORDS, "\\s*");
// the newer names do not reach over a line end
const QUOTED_KEY = quoted(KEY_WORDS, "[ \\t]*");
/** The older names and their value, whatever stands behind them. */
const BARE = new RegExp(
	`(?<![\\w-])([\\w-]{0,64}?(?:${PLAIN_WORDS})[\\w-]{0,64})(["']?[ \\t]*[:=](?:[ \\t]*\\r?\\n[ \\t]+)?[ \\t]*["']?)(?!${MARKED})([^\\s"',;&]{4,})`,
	"gi",
);
/**
 * The same for the newer names, run after it so that it takes nothing from it. A value ends at a backslash too: a key in
 * a JSON string stands before a written `\n`.
 */
const BARE_KEY = new RegExp(
	`(?<![\\w-])([\\w-]{0,64}?(?:${KEY_WORDS})[\\w-]{0,64})(["']?[ \\t]*[:=][ \\t]*["']?)(?!${MARKED})([^\\s"',;&\\\\]{4,})`,
	"gi",
);
/** A line of a Wi-Fi or key file, as NetworkManager and hostapd write it: the value is the rest of the line. */
const KEY_LINE = /^((?:wpa_)?(?:psk|passphrase)=)(?![\s"'$[])([^\r\n]{4,})/gim;
const KEY_NAME = /(?:private|preshared)[_-]?key/i;
/** A key named by where it lies (`PrivateKeyFile=/etc/x`) says a path, not the key. */
const KEY_PATH = /(?:key|psk|passphrase)[_-]?(?:file|path|dir)$/i;
const PATH = /^[/.~]/;
/** A key as it is written: one long run of base64 or hex. */
const KEY_VALUE = /^[A-Za-z0-9+/_-]{16,}={0,2}$/;
/** A shell's `$(…)`, `${…}` or `$NAME` names a value and is none. */
const REFERENCE = /^\$(?:[({]|[A-Za-z_]\w*$)/;
/** A call, an index or a dotted chain of names: code, not a passphrase. */
const CODE = /[(){}[\]]|^[A-Za-z_]\w*(?:\.\w+)+$/;

// the ways a secret is written that need no guess about what a word means

/** `password: |` of a YAML file, and the lines below it that stand further in than its name. */
const BLOCK = new RegExp(
	`^([ \\t]*)((?:- )?["']?[\\w-]{0,64}?(?:${PLAIN_WORDS}|${KEY_WORDS})[\\w-]{0,64}["']?[ \\t]*:[ \\t]*[|>][+-]?\\d?[ \\t]*\\r?)((?:\\n(?:\\1[ \\t]+[^\\n]*|[ \\t]*(?=\\r?\\n|$)))+)`,
	"gim",
);
/** A private key written on the line below its name, alone there. */
const KEY_BELOW =
	/((?<![\w-])[\w-]{0,64}?(?:private|preshared)[_-]?key["']?[ \t]*[:=][ \t]*\r?\n[ \t]*["']?)([A-Za-z0-9+/_-]{16,}={0,2})(?=["']?[ \t]*\r?$)/gim;
/** `<password>…</password>` of an XML file. */
const ELEMENT = new RegExp(
	`(<([\\w.:-]{0,64}?(?:${PLAIN_WORDS}|${KEY_WORDS})[\\w.-]{0,64})(?:[ \\t][^<>\\r\\n]{0,200})?>)([^<]{1,4000})(?=</\\2>)`,
	"gi",
);
/** JSON written into a string: every quote has its backslashes. */
const ESCAPED = new RegExp(
	`(\\\\{1,8}"[\\w-]{0,64}?(?:${PLAIN_WORDS}|${KEY_WORDS})[\\w-]{0,64}\\\\{1,8}"[ \\t]*:[ \\t]*\\\\{1,8}")(?!${MARKED})((?:(?!\\\\{1,8}")[^\\r\\n]){4,1000}?)(?=\\\\{1,8}")`,
	"gi",
);

/** A value after the words of a command that takes a secret there: in quotes, or up to the next space. */
const VALUE = `(?:(["'])((?:(?!\\2)[^\\r\\n]){1,1000})\\2|([^\\s"'<[$\\\\-][^\\s"']{0,999}))`;
const AFTER_FLAG = [
	// `--password x`; with a `=` the name and value are a pair as above
	String.raw`(--password(?:=|[ \t]+))`,
	// only right after the program's name, where the letter means nothing else
	String.raw`(\bsshpass[ \t]+-p[ \t]*)`,
	String.raw`(\b(?:mysql(?:dump|admin)?|mariadb(?:-dump|-admin)?)[ \t]+-p)`,
].map((before) => new RegExp(`${before}${VALUE}`, "g"));
/** `curl -u name:password`, right after `curl`. */
const CURL_LOGIN =
	/(\bcurl[ \t]+(?:-u|--user)(?:[ \t]+|=)?)(?:(["'])([^\r\n:"']{1,256}:)([^\r\n"']{1,1000})\2|([^\s:"']{1,256}:)([^\s"']{1,1000}))/g;

/**
 * Whether the value after a newer name is a secret. `assigned`: a `=` stands before it, as a key file writes; after a
 * `:` a word of letters alone is read as a description.
 */
function isKey(
	name: string,
	value: string,
	quoted: boolean,
	assigned: boolean,
): boolean {
	if (REFERENCE.test(value)) return false;
	if (KEY_PATH.test(name) && PATH.test(value)) return false;
	if (KEY_NAME.test(name)) return KEY_VALUE.test(value);
	// a passphrase or a pre-shared key: at least 8 characters, as Wi-Fi asks
	return (
		quoted ||
		(value.length >= 8 &&
			(assigned || /[^A-Za-z_-]/.test(value)) &&
			!CODE.test(value) &&
			value.toLowerCase() !== name.toLowerCase())
	);
}

/** `scheme://user:password@host`: the password may hold `/` or `@` (base64 style) and runs to the last `@` of the word. */
function urlPasswords(text: string, take: (secret: string) => string): string {
	if (!text.includes("://")) return text;
	return text.replace(/\S+/g, (word) => {
		const at = word.lastIndexOf("@");
		if (at < 0) return word;
		const login = URL_LOGIN.exec(word);
		if (!login || login.index + login[0].length > at) return word;
		const scheme = login.index + (login[1] as string).length;
		const hidden = take(word.slice(login.index + login[0].length, at));
		return `${word.slice(0, scheme)}${hidden}${word.slice(at)}`;
	});
}

/**
 * For a reader of ordinary text: true leaves a value that only its name would hide. `sign` stands between the name and the
 * value, `rest` is what follows on the line, `before` the character in front of the name.
 */
export type Keeps = (
	name: string,
	sign: string,
	rest: string,
	before: string,
) => boolean;

/** How much of a line `Keeps` is told: enough to know a sentence, and no more work on a line of any length. */
export const KEEPS_CHARS = 200;

const kept = (
	keeps: Keeps | undefined,
	name: string,
	between: string,
	at: number,
	whole: string,
): boolean => {
	if (!keeps) return false;
	const from = at + name.length + between.length;
	const rest = whole
		.slice(from, from + KEEPS_CHARS)
		.split("\n", 1)[0] as string;
	return keeps(name, between, rest, whole[at - 1] ?? "");
};

/**
 * `redact`, and the pieces it took out, for a caller that has to find them again elsewhere. `strong` are those whose
 * shape alone says they are a secret; the rest were taken for the name before them.
 */
export function redactFinding(
	text: string,
	keeps?: Keeps,
): {
	text: string;
	found: string[];
	strong: string[];
} {
	const found: string[] = [];
	const strong: string[] = [];
	const take = (secret: string) => {
		// a later pattern may meet what an earlier one put there
		if (secret !== PLACEHOLDER) found.push(secret);
		return PLACEHOLDER;
	};
	const shaped = (secret: string) => {
		if (secret !== PLACEHOLDER) strong.push(secret);
		return take(secret);
	};
	const after = (_: string, before: string, secret: string) =>
		`${before}${shaped(secret)}`;
	let out = text.replace(PEM_BLOCK, shaped);
	out = urlPasswords(out, shaped);
	out = out.replace(AUTHORIZATION, after);
	out = out.replace(BEARER, after);
	out = out.replace(URL_TOKEN, after);
	for (const hash of HASHES) out = out.replace(hash, shaped);

	const inQuotes =
		(secret: (name: string, value: string) => boolean) =>
		(
			all: string,
			open: string,
			name: string,
			between: string,
			quote: string,
			value: string,
		) =>
			secret(name, value)
				? `${open}${name}${between}${quote}${take(value)}${quote}`
				: all;
	// whole quoted values first, so that the word-by-word scans below do not take their first word alone
	out = out.replace(
		QUOTED,
		inQuotes((_, value) => !REFERENCE.test(value)),
	);
	out = out.replace(
		QUOTED_KEY,
		inQuotes((name, value) => isKey(name, value, true, false)),
	);
	out = out.replace(
		BARE,
		(
			all,
			name: string,
			between: string,
			value: string,
			at: number,
			whole: string,
		) =>
			kept(keeps, name, between, at, whole)
				? all
				: `${name}${between}${take(value)}`,
	);
	out = out.replace(KEY_LINE, (all, name: string, value: string) =>
		CODE.test(value.split(" ")[0] as string) ? all : `${name}${take(value)}`,
	);
	out = out.replace(
		BARE_KEY,
		(
			all,
			name: string,
			between: string,
			value: string,
			at: number,
			whole: string,
		) =>
			isKey(name, value, false, between.includes("=")) &&
			!kept(keeps, name, between, at, whole)
				? `${name}${between}${take(value)}`
				: all,
	);
	out = out.replace(
		BLOCK,
		(_, indent: string, head: string, block: string) =>
			`${indent}${head}${block
				.split("\n")
				.map((line) =>
					line.replace(
						/^([ \t]*)([^ \t\r].*?)(\r?)$/,
						(_all, space: string, value: string, end: string) =>
							`${space}${take(value)}${end}`,
					),
				)
				.join("\n")}`,
	);
	out = out.replace(KEY_BELOW, after);
	out = out.replace(
		ELEMENT,
		(all, open: string, _name: string, value: string) =>
			value.trim() === "" || REFERENCE.test(value.trim())
				? all
				: `${open}${value.replace(/[^\r\n]*\S[^\r\n]*/g, (line) => take(line))}`,
	);
	out = out.replace(ESCAPED, (_, before: string, value: string) =>
		REFERENCE.test(value) ? `${before}${value}` : `${before}${take(value)}`,
	);
	// a `$NAME` or a mark names no value
	const hidden = (value: string) =>
		REFERENCE.test(value) || value === PLACEHOLDER ? value : take(value);
	for (const flag of AFTER_FLAG)
		out = out.replace(
			flag,
			(
				_,
				before: string,
				quote: string | undefined,
				quoted: string | undefined,
				bare: string | undefined,
			) =>
				`${before}${quote ?? ""}${hidden((quoted ?? bare) as string)}${quote ?? ""}`,
		);
	out = out.replace(
		CURL_LOGIN,
		(
			_,
			before: string,
			quote: string | undefined,
			quotedName: string | undefined,
			quoted: string | undefined,
			name: string | undefined,
			bare: string | undefined,
		) =>
			`${before}${quote ?? ""}${quotedName ?? name}${hidden((quoted ?? bare) as string)}${quote ?? ""}`,
	);
	return { text: out, found, strong };
}

/** Removes what looks like a secret from `text`. A last line of defence: jobs should not print secrets in the first place. */
export function redact(text: string): string {
	return redactFinding(text).text;
}

/**
 * `redact` for lines that are one text: a secret over several of them is found as such, and each line stays a line.
 */
export function redactLines(lines: readonly string[]): string[] {
	// a key block is taken line by line first, as the one mark `redact` puts for it would join its lines
	const marked = lines
		.join("\n")
		.replace(PEM_BLOCK, (block) => block.replace(/[^\n]+/g, PLACEHOLDER));
	const out = redact(marked).split("\n");
	// lines that hold line breaks of their own cannot be told apart again
	return out.length === lines.length ? out : lines.map(redact);
}

/**
 * `redact` for a stream: lines arrive in pieces, and a PEM block spans many lines, so this keeps the partial line and
 * remembers that it is inside a key block. Everything from `-----BEGIN ... PRIVATE KEY-----` to the END line is
 * replaced by one placeholder, even when the chunks split it.
 */
export class LineRedactor {
	private partial = "";
	private inPem = false;

	/** Longest unterminated line kept back before it is released anyway. */
	static readonly MAX_PARTIAL = 64 * 1024;

	push(chunk: string): string {
		const data = this.partial + chunk;
		const lines = data.split("\n");
		this.partial = lines.pop() ?? "";
		let out = "";
		for (const line of lines) out += this.line(line, true);
		if (this.partial.length > LineRedactor.MAX_PARTIAL) {
			out += this.line(this.partial, false);
			this.partial = "";
		}
		return out;
	}

	/** The unterminated rest, at the end of the stream. */
	flush(): string {
		const rest = this.partial;
		this.partial = "";
		return rest ? this.line(rest, false) : "";
	}

	private line(line: string, terminated: boolean): string {
		const end = terminated ? "\n" : "";
		if (this.inPem) {
			if (PEM_END.test(line)) this.inPem = false;
			return "";
		}
		if (PEM_BEGIN.test(line) && !PEM_END.test(line)) {
			this.inPem = true;
			return `${redact(line)}${end}`;
		}
		return `${redact(line)}${end}`;
	}
}

const MIN_LEARNED = 4;

/** The ways a value shows up in output: as it is, with `$` doubled (Compose's own escape), and escaped as JSON text. */
function forms(value: string): string[] {
	const out = new Set<string>([value]);
	out.add(value.replaceAll("$", "$$$$"));
	out.add(JSON.stringify(value).slice(1, -1));
	// A value of several lines is also caught line by line (a PEM key or a certificate).
	for (const part of value.split(/\r?\n/)) {
		const line = part.trim();
		if (line.length >= MIN_LEARNED) out.add(line);
	}
	return [...out].filter((text) => text.length >= MIN_LEARNED);
}

/**
 * Hides values that are known to be secret (a deploy's secret variables) wherever they appear in a line, whatever
 * surrounds them. `redact` only knows shapes; this knows the values. Values shorter than four characters are not
 * learned: replacing them would wreck every line, and they protect nothing.
 */
export class ValueRedactor {
	private values: string[] = [];

	learn(values: Iterable<string>): void {
		const all = new Set(this.values);
		for (const value of values) for (const form of forms(value)) all.add(form);
		// Longest first, so a value that contains another is replaced whole.
		this.values = [...all].sort((a, b) => b.length - a.length);
	}

	apply(text: string): string {
		let out = text;
		for (const value of this.values)
			if (out.includes(value)) out = out.split(value).join(PLACEHOLDER);
		return out;
	}
}
