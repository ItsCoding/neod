// (shapes only: PEM keys, URL userinfo, Authorization and Bearer values, `token=` style pairs).

const PLACEHOLDER = "[redacted]";

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;

const PATTERNS: [RegExp, string][] = [
	[
		/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
		PLACEHOLDER,
	],
	// scheme://user:password@host
	// The lookbehind keeps the scan linear: a scheme can only start at the beginning of a run of scheme characters.
	// The password may hold `/` or `@` (base64 style): it runs to the last `@` of the word. A port (`host:8080/path@x`) is
	// not a password, hence the lookahead.
	[
		/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:(?!\d{1,5}(?:[/?#]|$))\S*@/gi,
		`$1${PLACEHOLDER}@`,
	],
	[
		/\b(Authorization\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;]+/gi,
		`$1${PLACEHOLDER}`,
	],
	[/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${PLACEHOLDER}`],
	// scheme://token@host (a token as the whole userinfo, no colon)
	[
		/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]{8,}@/gi,
		`$1${PLACEHOLDER}@`,
	],
	// key=value pairs whose key names a secret, also as part of a longer name (access_token, client_secret, GIT_TOKEN_VALUE).
	// The key starts at the beginning of a run of name characters and both name parts are capped at 64 characters, which
	// keeps the scan linear (an unbounded suffix after every keyword of "tokentoken..." was quadratic).
	[
		/(?<![\w-])([\w-]{0,64}?(?:token|secret|password|passwd|api[_-]?key)[\w-]{0,64})(["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}/gi,
		`$1$2${PLACEHOLDER}`,
	],
];

/** Removes what looks like a secret from `text`. A last line of defence: jobs should not print secrets in the first place. */
export function redact(text: string): string {
	let out = text;
	for (const [pattern, replacement] of PATTERNS)
		out = out.replace(pattern, replacement);
	return out;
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
