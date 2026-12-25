// Takes secrets out of text before it leaves a computer (the memory plugin), and once more on the server.
//
// This file imports nothing on purpose: it is copied as it is into the Claude Code mod.
//
// It knows shapes and labels, not values. When in doubt it removes. Every scan is linear in the length of the text:
// no pattern may retry from every character of a long run, so a pattern whose end can fail either starts at a fixed
// word or checks what stands before it, and searches that run ahead keep their last answer.
//
// Vendor shapes: the rule list of gitleaks (config/gitleaks.toml), and the vendors' own pages for Cloudflare (token
// formats), Tailscale (key prefixes) and GitHub (stateless installation tokens). Lengths are lower bounds below the
// real ones, so that a token cut short is still found.

type SecretKind =
	"private key" | "token" | "password" | "connection" | "cookie";

interface Span {
	start: number;
	end: number;
	kind: SecretKind;
}

/** When two rules hit the same place, the mark gets the more telling kind. */
const RANK: Record<SecretKind, number> = {
	password: 1,
	token: 2,
	cookie: 3,
	connection: 4,
	"private key": 5,
};

/** Stands in for a mark that is already in the text, so that no rule looks into it or at it. */
const DONE = "\uFFFC";
const MARK =
	/\[secret removed: (?:private key|token|password|connection|cookie|secret file)\]/g;

/** A value longer than this is never taken for a placeholder or for code. */
const LONGEST_HARMLESS = 200;

// ---------------------------------------------------------------------------------------------------------------------
// The text as the rules see it: without colour codes and invisible characters, with a way back to the original.

const NOISE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are what this looks for
	/\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b\]8;[^;\x07\x1b]*;|\x1b\]\d{1,4};|(\x07|\x1b\\)|\x1b[=>78M]?|\\(?:u001[bB]|x1[bB]|033|e)\[[0-9;?]{0,32}[A-Za-z]|[\u00ad\u200b-\u200d\u2060\ufeff]|(?<=[A-Za-z0-9_-])\\\r?\n(?=[A-Za-z0-9_-])/g;

interface View {
	text: string;
	/** Where the character of the view at `index` stands in the original. */
	origin: (index: number) => number;
}

function viewOf(input: string): View {
	const parts: string[] = [];
	const from: number[] = [];
	const at: number[] = [];
	let length = 0;
	let last = 0;
	const add = (piece: string, original: number) => {
		if (!piece) return;
		from.push(length);
		at.push(original);
		parts.push(piece);
		length += piece.length;
	};
	for (const match of input.matchAll(NOISE)) {
		add(input.slice(last, match.index), last);
		// The end of a terminal title or link separates two texts.
		if (match[1]) add(" ", match.index);
		last = match.index + match[0].length;
	}
	if (last === 0) return { text: input, origin: (index) => index };
	add(input.slice(last), last);
	return {
		text: parts.join(""),
		origin: (index) => {
			let low = 0;
			let high = from.length - 1;
			while (low < high) {
				const middle = (low + high + 1) >> 1;
				if ((from[middle] as number) <= index) low = middle;
				else high = middle - 1;
			}
			return (at[low] as number) + index - (from[low] as number);
		},
	};
}

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers.

/** `indexOf` that remembers its last answer, so that many searches through the same stretch cost one. */
function finder(text: string, needle: string) {
	let asked = Number.POSITIVE_INFINITY;
	let found = -1;
	return (from: number): number => {
		if (from < asked || from > found) {
			asked = from;
			const index = text.indexOf(needle, from);
			found = index < 0 ? text.length : index;
		}
		return found;
	};
}

interface Scan {
	text: string;
	spans: Span[];
	/** The end of the line `index` is on. */
	lineEnd: (index: number) => number;
	/** The start of the line `index` is on. */
	lineStart: (index: number) => number;
	quote: Record<string, (from: number) => number>;
	/** What a name says, worked out once: the same names come back again and again. */
	label: (name: string) => Label | null;
	plain: (name: string) => string;
	/** Where the last unquoted value of each kind started and stopped: the same stretch is walked once. */
	walked: Map<string, { from: number; stop: number }>;
}

function scanOf(text: string): Scan {
	const breaks: number[] = [];
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029)
			breaks.push(i);
	}
	/** How many line breaks stand before `index`. */
	const before = (index: number) => {
		let low = 0;
		let high = breaks.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((breaks[middle] as number) < index) low = middle + 1;
			else high = middle;
		}
		return low;
	};
	const known = new Map<string, Label | null>();
	const spelled = new Map<string, string>();
	return {
		text,
		spans: [],
		walked: new Map(),
		plain: (name) => {
			let bare = spelled.get(name);
			if (bare === undefined) {
				bare = plain(name);
				spelled.set(name, bare);
			}
			return bare;
		},
		label: (name) => {
			let label = known.get(name);
			if (label === undefined) {
				label = labelOf(name);
				known.set(name, label);
			}
			return label;
		},
		lineEnd: (index) => breaks[before(index)] ?? text.length,
		lineStart: (index) => {
			const count = before(index);
			return count === 0 ? 0 : (breaks[count - 1] as number) + 1;
		},
		quote: {
			'"': finder(text, '"'),
			"'": finder(text, "'"),
			"`": finder(text, "`"),
			"(": finder(text, "("),
			"[": finder(text, "["),
			"{": finder(text, "{"),
			"<": finder(text, "<"),
		},
	};
}

function add(scan: Scan, start: number, end: number, kind: SecretKind) {
	if (end > start) scan.spans.push({ start, end, kind });
}

/** The match of a sticky pattern at `index`. */
function at(
	pattern: RegExp,
	text: string,
	index: number,
): RegExpExecArray | null {
	pattern.lastIndex = index;
	return pattern.exec(text);
}

const isSpace = (char: string) => /\s/.test(char);

// ---------------------------------------------------------------------------------------------------------------------
// Private keys.

const KEY_BEGIN =
	/-{4,5} ?BEGIN [A-Z0-9 ]{0,60}PRIVATE KEY(?: BLOCK)? ?-{4,5}/gi;
const KEY_END = /-{4,5} ?END [A-Z0-9 ]{0,60}PRIVATE KEY(?: BLOCK)? ?-{4,5}/gi;
const PUTTY_BEGIN = /PuTTY-User-Key-File-\d/g;
const PUTTY_END = /Private-(?:MAC|Hash):[ \t]*[0-9a-fA-F]*/g;

/** What a diff, a listing or a quote may put in front of a line of a key body. */
const KEY_PREFIX = /^[\s+\-<>|"']*(?:\d{1,6}[\s:|]+)?/;
/** The rest of such a line. */
const KEY_LINE =
	/^(?:[A-Za-z0-9+/=]*["', \t]*|(?:Proc-Type|DEK-Info|Comment|Version):.*)$/;

function blocks(scan: Scan, begin: RegExp, end: RegExp) {
	let done = 0;
	for (const match of scan.text.matchAll(begin)) {
		if (match.index < done) continue;
		end.lastIndex = match.index + match[0].length;
		const close = end.exec(scan.text);
		done = close ? close.index + close[0].length : scan.text.length;
		add(scan, match.index, done, "private key");
	}
}

/** An end line whose begin line is not there (`tail` of a key file): the key lines before it. */
function headless(scan: Scan) {
	const { text } = scan;
	const covered = scan.spans.filter((span) => span.kind === "private key");
	let next = 0;
	// `matchAll` starts where the last `exec` of this pattern stopped.
	KEY_END.lastIndex = 0;
	for (const match of text.matchAll(KEY_END)) {
		while ((covered[next]?.end ?? Number.POSITIVE_INFINITY) <= match.index)
			next++;
		if ((covered[next]?.start ?? Number.POSITIVE_INFINITY) <= match.index)
			continue;
		let start = match.index;
		let lineStop = match.index;
		let first = true;
		while (lineStop > 0) {
			// Lines also end at a written-out `\n`.
			let lineStart = lineStop;
			while (lineStart > 0) {
				const char = text[lineStart - 1];
				if (char === "\n" || char === "\r") break;
				if ((char === "n" || char === "r") && text[lineStart - 2] === "\\")
					break;
				lineStart--;
			}
			const line = text.slice(lineStart, lineStop).replace(KEY_PREFIX, "");
			if (!first) {
				if (!KEY_LINE.test(line)) break;
				if (/[A-Za-z0-9+/=]{4}/.test(line)) start = lineStart;
			}
			first = false;
			lineStop = lineStart - (text[lineStart - 2] === "\\" ? 2 : 1);
		}
		add(scan, start, match.index + match[0].length, "private key");
	}
}

function privateKeys(scan: Scan) {
	blocks(scan, KEY_BEGIN, KEY_END);
	blocks(scan, PUTTY_BEGIN, PUTTY_END);
	headless(scan);
}

// ---------------------------------------------------------------------------------------------------------------------
// Tokens that are known by their shape.

/** Not inside a word: also right after a written-out `\n` or `%3D`, which end in a letter or digit. */
const EDGE = String.raw`(?<=^|[^A-Za-z0-9]|\\[nrtbf]|%[0-9A-Fa-f]{2}|\\u[0-9a-fA-F]{4})`;

interface Shape {
	pattern: RegExp;
	accept?: (value: string) => boolean;
}

/** A shape whose prefix says enough on its own, so it is also found in the middle of a longer word. */
const anywhere = (source: string): Shape => ({
	pattern: new RegExp(source, "g"),
});
/** A shape with a short prefix that ordinary words contain too: only at the edge of a word. */
const word = (source: string, accept?: (value: string) => boolean): Shape => ({
	pattern: new RegExp(`${EDGE}(?:${source})`, "g"),
	accept,
});

const SHAPES: Shape[] = [
	// Anthropic, OpenAI and others who copied `sk-`
	anywhere("sk-ant-[A-Za-z0-9_-]{16,}"),
	anywhere("sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}"),
	// (a digit or a capital, so that a CSS class such as `sk-spinner-wave-…` stays)
	word("sk-[A-Za-z0-9_-]{20,}", (value) => /[A-Z0-9]/.test(value.slice(3))),
	// GitHub (`ghs_` since 2026 may be a long JWT with dots)
	anywhere("gh[pousr]_[A-Za-z0-9]{20,}"),
	anywhere("ghs_[A-Za-z0-9_.-]{36,}"),
	anywhere("github_pat_[A-Za-z0-9_]{22,}"),
	// GitLab
	anywhere(
		"gl(?:pat|oas|dt|rt|cbt|ptt|ft|imt|agent|soat|ffct)-[A-Za-z0-9_.-]{20,}",
	),
	anywhere("GR1348941[A-Za-z0-9_-]{20,}"),
	// npm, PyPI, Docker Hub
	anywhere("npm_[A-Za-z0-9]{30,}"),
	anywhere("pypi-Ag[A-Za-z0-9_-]{30,}"),
	anywhere("dckr_pat_[A-Za-z0-9_-]{20,}"),
	// Slack and Discord
	anywhere("xox[abcdeoprs]-[A-Za-z0-9%-]{10,}"),
	anywhere(String.raw`xoxe\.xox[bp]-[A-Za-z0-9-]{20,}`),
	anywhere(String.raw`xapp-\d-[A-Za-z0-9-]{10,}`),
	anywhere(
		String.raw`hooks\.slack(?:-gov)?\.com/(?:services|workflows|triggers)/[A-Za-z0-9+/_-]{20,}`,
	),
	anywhere(
		String.raw`discord(?:app)?\.com/api(?:/v\d{1,2})?/webhooks/\d{5,30}/[A-Za-z0-9_-]{20,}`,
	),
	word(
		String.raw`[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}`,
	),
	// Telegram (`bot123:AA…` in the address of the Bot API)
	anywhere(String.raw`(?<![0-9])\d{5,16}:A[A-Za-z0-9_-]{30,}`),
	// Google
	anywhere("AIza[A-Za-z0-9_-]{30,}"),
	anywhere(String.raw`ya29\.[A-Za-z0-9_.-]{20,}`),
	word("1//0[A-Za-z0-9_-]{20,}"),
	anywhere("GOCSPX-[A-Za-z0-9_-]{20,}"),
	// AWS (access key id, Bedrock key)
	word("(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16,}"),
	anywhere("(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z2-7]{16}(?![A-Z0-9])"),
	word("ABSK[A-Za-z0-9+/=]{100,}"),
	// Stripe, SendGrid, Twilio
	word("(?:sk|rk)_(?:test|live|prod)_[A-Za-z0-9]{10,}"),
	anywhere("whsec_[A-Za-z0-9+/=]{20,}"),
	anywhere(String.raw`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`),
	word("SK[0-9a-fA-F]{32}(?![0-9a-fA-F])"),
	// Cloudflare: API keys and tokens, Access secret, Origin CA key, tunnel token
	anywhere("cf(?:k|ut|at|ast)_[A-Za-z0-9]{40,}"),
	anywhere(String.raw`v1\.0-[a-f0-9]{24}-[a-f0-9]{100,}`),
	anywhere("eyJhIjoi[A-Za-z0-9+/=_-]{40,}"),
	// Tailscale (auth, API, OAuth, SCIM, webhook keys and a node's private key)
	anywhere("tskey-[a-z]+-[A-Za-z0-9_-]{8,}"),
	word("privkey:[0-9a-f]{64}"),
	// Hugging Face, DigitalOcean, Vault
	word("hf_[A-Za-z0-9]{30,}"),
	anywhere("api_org_[A-Za-z]{30,}"),
	anywhere("do[opr]_v1_[a-f0-9]{40,}"),
	word(String.raw`hvs\.[A-Za-z0-9_-]{24,}`),
	// age, neod
	anywhere("AGE-SECRET-KEY-1[0-9A-Za-z]{40,}"),
	anywhere("neo_[a-z2-7]{32,}"),
];

/** Stored passwords: `/etc/shadow`, htpasswd, a users table. Each starts with a fixed sign. */
const HASH = "[./A-Za-z0-9]";
const HASHES = [
	String.raw`\$(?:apr1|1)\$${HASH}{1,16}\$${HASH}{22}`,
	String.raw`\$2[abxy]?\$\d{2}\$${HASH}{53}`,
	String.raw`\$[56]\$(?:rounds=\d{1,9}\$)?${HASH}{1,16}\$${HASH}{43,86}`,
	String.raw`\$(?:y|gy|7)\$${HASH}{1,30}\$${HASH}{1,86}\$${HASH}{43}`,
	String.raw`\$argon2(?:id?|d)\$v=\d{1,3}\$m=\d{1,9},t=\d{1,9},p=\d{1,3}\$[A-Za-z0-9+/]{4,128}\$[A-Za-z0-9+/]{16,512}`,
	String.raw`\{S?SHA\}[A-Za-z0-9+/]{27,200}={0,2}`,
].map((source) => new RegExp(source, "g"));

function hashes(scan: Scan) {
	for (const pattern of HASHES)
		for (const match of scan.text.matchAll(pattern))
			add(scan, match.index, match.index + match[0].length, "password");
}

function shapes(scan: Scan) {
	for (const { pattern, accept } of SHAPES) {
		for (const match of scan.text.matchAll(pattern)) {
			let value = match[0];
			while (value.endsWith(".")) value = value.slice(0, -1);
			if (accept && !accept(value)) continue;
			add(scan, match.index, match.index + value.length, "token");
		}
	}
}

/** JSON Web Tokens: header and payload both start with `ey`, or there are five parts (encrypted). */
function webTokens(scan: Scan) {
	if (!scan.text.includes("eyJ")) return;
	const words = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_+/=-]*)+/g;
	for (const match of scan.text.matchAll(words)) {
		if (!match[0].includes("eyJ")) continue;
		const parts = match[0].split(".");
		let offset = match.index;
		for (let i = 0; i < parts.length - 1; i++) {
			const part = parts[i] as string;
			const found = part.indexOf("eyJ");
			const next = parts[i + 1] as string;
			const signed = next.startsWith("ey") && next.length >= 6;
			if (found >= 0 && (signed || parts.length - i >= 5)) {
				let end = match.index + match[0].length;
				while (scan.text[end - 1] === ".") end--;
				add(scan, offset + found, end, "token");
				break;
			}
			offset += part.length + 1;
		}
	}
}

/** Secrets without a shape of their own, found because their public id stands beside them. */
function neighbours(
	scan: Scan,
	id: RegExp,
	secret: RegExp,
	accept: (value: string) => boolean,
) {
	const windows: [number, number][] = [];
	for (const match of scan.text.matchAll(id)) {
		const start = Math.max(0, match.index - 300);
		const end = match.index + match[0].length + 300;
		const last = windows[windows.length - 1];
		if (last && start <= last[1]) last[1] = end;
		else windows.push([start, end]);
	}
	for (const [start, end] of windows) {
		for (const match of scan.text.slice(start, end).matchAll(secret)) {
			if (!accept(match[0])) continue;
			const from = start + match.index;
			add(scan, from, from + match[0].length, "token");
		}
	}
}

function pairs(scan: Scan) {
	// AWS: the 40 characters of the secret access key
	neighbours(
		scan,
		/(?:AKIA|ASIA)[A-Z0-9]{16}/g,
		/(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g,
		(value) => /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value),
	);
	// Twilio: the auth token beside the account id
	neighbours(
		scan,
		/(?<![A-Za-z0-9])AC[0-9a-f]{32}/g,
		/(?<![0-9a-zA-Z])[0-9a-f]{32}(?![0-9a-zA-Z])/g,
		() => true,
	);
}

// ---------------------------------------------------------------------------------------------------------------------
// What does not need to be removed: placeholders, code, words.

const PLACEHOLDERS = [
	// `<token>`, `<your API key>`; signs and several digits make it a value
	/^<[\p{L} _.|/-]{0,60}\d?>$/u,
	/^(?:x+|X+|\*+|•+|…+|\.{3,}|-+|_+|#+|\?+)$/,
	/^\$\{[^}]*\}$/,
	/^\$\{\{/,
	/^\$\(/,
	// `$DIR/tunnel.token`, and the `{file.…}` and `{env.…}` of Caddy
	/^\$\{?[A-Za-z_]\w*\}?\/[\w./-]*$/,
	/^\{(?:file|env)\./,
	/^<[^<>]*>(?::<[^<>]*>)+$/,
	/^\$(?:env:)?[A-Z_][A-Z0-9_]*$/,
	/^\$(?:env:)?[a-z_]+$/,
	/^\$\d$/,
	/^%[A-Za-z_]\w*%$/,
	/^\{\{/,
	/^(?:process\.env|import\.meta\.env)\b/,
	/^(?:your|insert|replace|add|put|enter)(?:[_ -][A-Za-z]+){0,4}[_ -](?:key|token|secret|password|passwort|here)$/i,
	/^[[({<]?(?:redacted|hidden|masked|removed|censored)[\])}>]?$/i,
	/^(?:PASSWORD|PASS|TOKEN|SECRET|API_?KEY|KEY|USER|YOUR_[A-Z_]+|MY_[A-Z_]+)$/,
];

/** The same as one pattern for each set of flags: this is asked for every labelled value. */
const PLACEHOLDER = ["", "i", "u"].map(
	(flags) =>
		new RegExp(
			PLACEHOLDERS.filter((one) => one.flags === flags)
				.map((one) => `(?:${one.source})`)
				.join("|"),
			flags,
		),
);
const isPlaceholder = (value: string) =>
	PLACEHOLDER.some((one) => one.test(value));

/** Types, keywords and the words that follow a label in ordinary sentences (English and German). */
const WORDS = new Set(
	`null undefined none nil true false yes no on off string number boolean str bytes any unknown never object buffer
	secretstr optional required inherit await new yield typeof function async return this self
	bearer basic digest token apikey
	expired invalid wrong missing incorrect empty unset disabled enabled hidden redacted masked not must should is are
	was be the an too please enter your set for and or of to in with
	readonly typeof keyof extends as include omit same-origin
	abgelaufen falsch fehlt erforderlich ungültig ist nicht bitte kein keine wurde wird leer gesetzt der die das ein
	eine`.split(/\s+/),
);

/** The only words that stand for no value in a settings file. */
const NOTHING = new Set("null undefined none nil true false".split(" "));

/** Names that start a chain in code (`input.value`), not a password. */
const CODE_ROOT =
	/^(?:this|self|process|import|req|request|input|props|config|cfg|env|os|event|form|data|body|params|options|opts|args|argv|ctx|context|state|user|settings|result|res|response|credentials|creds|values|payload|secrets|e|target|element|el|document|window|row|account|session)(?:\??\.[A-Za-z_$]|\[)/;
/** A call: `name(` followed by what arguments look like, so that `Summer(2024)` stays a password. */
const CALL =
	/^[A-Za-z_$][\w$]*(?:\??\.#?[A-Za-z_$][\w$]*)*(?:\((?:["'`){[]|$|[A-Za-z_$][\w$.]*(?:[,)(.]|$))|\[(?:["'`]|\d+\]$))/;
/** Other things only code writes: `(row) => …`, `Record<string, …>`, `{params.key}`, `this.#id`, `/(?:regex)/`. */
const EXPRESSIONS = [
	/^\((?:\)|[A-Za-z_$][\w$]*(?:\??[:,).]|$))/,
	/^[A-Za-z_$][\w$.]*<(?:[A-Za-z_$[{|]|$)/,
	/^\{(?:\.\.\.)?[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*\}/,
	/^(?:this|self)\.#[A-Za-z_]\w*$/,
	/^\/.{0,200}?(?:\(\?|\[\\|\[[A-Za-z0-9]-)/,
];
/** Words with dots, dashes or slashes and no digit: the name of a setting, not its secret. */
const NAMING = /^[A-Za-z]+(?:[._:/-][A-Za-z]+)*$/;
const CHAIN = /^[A-Za-z_$]+(?:\??\.[A-Za-z_$]+)+$/;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z_$]*$/;

type Label = "password" | "token" | "cookie";

interface Context {
	quoted: boolean;
	label: Label;
	/** The name in front of the value, lower case without separators. */
	name: string;
	/** `const x = …`: what follows unquoted is an expression. */
	declared: boolean;
	/** The line looks like a line of code. */
	code: boolean;
	/** `NAME=value` in a settings file: the value is taken as it stands. */
	literal?: boolean;
	/** The separator, and what follows the value. */
	sign?: string;
	after?: string;
}

const plain = (name: string) =>
	name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function harmless(value: string, context: Context): boolean {
	// What is left beside a mark is only removed if it looks like a secret itself.
	if (value.length > LONGEST_HARMLESS) return false;
	// What stands beside a mark was judged when the mark was made.
	if (value.includes(DONE)) return true;
	let bare = value.trim();
	let size = bare.length;
	while (size > 0 && ",;:.!?)]}".includes(bare[size - 1] as string)) size--;
	// `???` and `...` are placeholders as they stand.
	if (size > 0 || !/^(?:\?+|\.+)$/.test(bare)) bare = bare.slice(0, size);
	if (bare.length < 3) return true;
	const literal = value.trim();
	if (isPlaceholder(bare)) return true;
	if (literal !== bare && isPlaceholder(literal)) return true;
	// A value in a JSON text goes on behind a written-out newline.
	const escaped = bare.search(/\\[nr]/);
	if (escaped > 0 && isPlaceholder(bare.slice(0, escaped))) return true;
	if ((context.literal ? NOTHING : WORDS).has(bare.toLowerCase())) return true;
	// Counts (`max_tokens: 4096`) are short, a PIN is a password.
	if (/^\d[\d_.]*$/.test(bare))
		return bare.length < (context.label === "token" ? 10 : 4);
	// A path says where a secret is, not what it is.
	if (
		/^(?:~|\.{1,2}|\/(?:run|etc|var|home|srv|opt|tmp|usr|root|mnt|secrets|app|data))(?:\/[\w.-]*)+$/.test(
			bare,
		)
	)
		return true;
	if (context.name.endsWith("pwd") && /^(?:~|\/|[A-Za-z]:\\)/.test(bare))
		return true;
	if (context.quoted && !context.literal) {
		const { name, after = "" } = context;
		// A template made of variables: `${id}:${size}`, `Bearer ${token}`
		if (bare.includes("${")) {
			const fixed = bare.replace(/\$\{[^{}]*(?:\{[^{}]*\})?[^{}]*\}?/g, "");
			if (fixed.length <= 12 && !/\d/.test(fixed)) return true;
		}
		// A type: `"control" | "always"`.
		if (
			context.label === "token" &&
			/^["'`][ \t]{0,4}\|[ \t]{0,4}["'`]/.test(after)
		)
			return true;
		// `auth: "forward"` is a kind of sign-in.
		if (name.endsWith("auth") && /^[A-Za-z]+(?:-[A-Za-z]+)*$/.test(bare))
			return true;
		// `const THEME_KEY = "neo.theme"`, `queryKey: ["drop", "items"]`
		if (
			/keys?$/.test(name) &&
			(/(?:querykey|keykey)/.test(name) ||
				!/api|secret|private|access|master|crypt|sign|auth|pass|token/.test(
					name,
				)) &&
			NAMING.test(bare)
		)
			return true;
		// `"backups/docker/password"`
		if (/^[a-z]+(?:\/[a-z]+){2,}$/.test(bare)) return true;
	}
	if (context.quoted || context.literal) return false;

	if (CALL.test(bare) || CALL.test(literal)) return true;
	if (EXPRESSIONS.some((one) => one.test(bare) || one.test(literal)))
		return true;
	// `string[];`
	if (context.code && /^[A-Za-z]+\[\]/.test(literal)) return true;
	const after = context.after ?? "";
	if (IDENTIFIER.test(bare)) {
		// `pin !== other`
		if (/^[!=]=/.test(context.sign ?? "")) return true;
		if (context.sign === ":") {
			// `(token: ApiTokenView)`, `{ step: next }`, `auth: ok ? …`
			if (
				/^[A-Z][a-z]+(?:[A-Z][a-z]*)+$/.test(bare) &&
				/^[ \t]*[)[|<;,]/.test(after)
			)
				return true;
			if (/^(?:[ \t]+\}|[ \t]*(?:&&|\?[ \t]|as[ \t]))/.test(after)) return true;
			// `setToken: procedure` and the chain on the next line
			if (/^[\r\n][ \t\r\n]*\./.test(after)) return true;
		}
	}
	if (CODE_ROOT.test(bare) && (context.code || /[[(]/.test(bare))) return true;
	if (context.declared) return /^[A-Za-z_$]/.test(bare);
	if (!context.code) return false;
	if (CHAIN.test(bare)) return true;
	if (!IDENTIFIER.test(bare)) return false;
	const own = plain(bare);
	return (
		own === context.name ||
		/[a-z][A-Z]/.test(bare) ||
		/(?:password|secret|token)/.test(own)
	);
}

/** Something a person would hardly write as an ordinary word, for places without `:` or `=`. */
const secretish = (value: string) =>
	value.length >= 6 &&
	!/[=<>()"'`{}[\]\\/]/.test(value) &&
	!/^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(value) &&
	((/\p{L}/u.test(value) && /\d/.test(value)) || /[!@#$%^&*+~]/.test(value));

// ---------------------------------------------------------------------------------------------------------------------
// Reading the value behind a label.

interface Value {
	start: number;
	end: number;
	quoted: boolean;
}

const OPENING = /(\\{0,16})(["'`])|&quot;|&#34;|&#39;|%22/y;

interface Stops {
	/** The quote the whole pair stands in. */
	enclosing?: string;
	/** In the query of an address. */
	query?: boolean;
	/** In a list of pairs: `a=1;Password=x;b=2`. */
	list?: boolean;
}

const NEXT_PAIR = /[;&,][\w .-]{1,40}=/y;

const OPENER: Record<string, string> = {
	")": "(",
	"]": "[",
	"}": "{",
	">": "<",
};

/** The end of an unquoted value without the punctuation of the sentence or code around it. */
function trimmed(scan: Scan, start: number, end: number): number {
	const { text } = scan;
	let to = end;
	while (to > start && /[,;)\]}>."'`]/.test(text[to - 1] as string)) {
		// `${API_KEY}` keeps its brace.
		const opener = OPENER[text[to - 1] as string];
		if (opener) {
			const open = (scan.quote[opener] as (from: number) => number)(start);
			if (open < to - 1) break;
		}
		to--;
	}
	// A value of signs only is left as it is.
	return to === start ? end : to;
}

function readValue(scan: Scan, from: number, stops: Stops = {}): Value {
	const { text } = scan;
	const open = at(OPENING, text, from);
	if (open) {
		const start = from + open[0].length;
		const lineEnd = scan.lineEnd(start);
		const quote = open[2];
		if (!quote) {
			// `&quot;value&quot;` and `%22value%22`
			let end = start;
			while (end < lineEnd && !text.startsWith(open[0], end)) end++;
			return { start, end, quoted: true };
		}
		const depth = (open[1] as string).length;
		if (depth === 0 && text.startsWith(quote.repeat(2), start)) {
			const close = text.indexOf(quote.repeat(3), start + 2);
			const end = close < 0 ? text.length : close;
			// `""` alone is an empty value.
			if (
				close >= 0 ||
				!/^[\s,;)}\]]|^$/.test(text.slice(start + 1, start + 2))
			)
				return { start: start + 2, end, quoted: true };
		}
		// `''value''`
		if (
			depth === 0 &&
			text[start] === quote &&
			/[^\s,;:)}\]+"'`]/.test(text[start + 1] ?? " ")
		)
			return readValue(scan, start, stops);
		const next = scan.quote[quote] as (from: number) => number;
		for (let close = next(start); close < lineEnd; close = next(close + 1)) {
			let slashes = 0;
			while (slashes < 32 && text[close - 1 - slashes] === "\\") slashes++;
			const closes =
				depth === 0 ? slashes % 2 === 0 : slashes === depth || slashes === 0;
			if (closes)
				return { start, end: close - slashes * +(depth > 0), quoted: true };
		}
		return { start, end: lineEnd, quoted: true };
	}
	const kind = `${stops.enclosing ?? ""}${stops.query ? "q" : ""}${stops.list ? "l" : ""}`;
	const last = scan.walked.get(kind);
	let end = from;
	if (last && from >= last.from && from <= last.stop) end = last.stop;
	else {
		for (; end < text.length; end++) {
			const char = text[end] as string;
			if (isSpace(char)) break;
			if (char === stops.enclosing) break;
			if (
				stops.query &&
				(/[&#"'`<>]/.test(char) || text.startsWith("%26", end))
			)
				break;
			if (stops.list && at(NEXT_PAIR, text, end)) break;
		}
		scan.walked.set(kind, { from, stop: end });
	}
	return { start: from, end: trimmed(scan, from, end), quoted: false };
}

/** The end of the line, or of the part of a line before a written-out newline, without trailing space. */
function restOfLine(scan: Scan, from: number): number {
	const line = scan.text.slice(from, scan.lineEnd(from));
	const written = line.search(/\\[rn"]/);
	return from + (written < 0 ? line : line.slice(0, written)).trimEnd().length;
}

// ---------------------------------------------------------------------------------------------------------------------
// Labelled values: `NAME=value`, `"name": "value"`, `--name value`, `Passwort: value`.

/** The last part of a name that says it holds something about a secret, not the secret. */
const ABOUT = new Set(
	`file path dir name type length len count expiry expires ttl timeout age policy field required enabled endpoint stdin
	rotation prompt label placeholder hint input error regex pattern url_pattern in at kind state status mode method
	scheme strategy provider algorithm store source format bytes max min limit size ms seconds digits`.split(
		/\s+/,
	),
);

const PASSWORD_WORD =
	/passwor|passwör|passwd|kennwort|kennwör|passphrase|passcode|zugangsdaten|zugangscode|contraseña|contrasena|wachtwoord|motdepasse|hasło/;
const TOKEN_WORD =
	/token(?!iz)|secret|pre[_.-]?shared[_.-]?key|api[_.-]?key|api[_.-]?schlüssel|access[_.-]?key|private[_.-]?key|account[_.-]?key|auth[_.-]?key|client[_.-]?key|credential|authorization|session[_.-]?(?:id|key)|connection[_.-]?string|webhook|geheimnis/;
const COOKIE_WORD = /cookie|neo_(?:session|device|svc)|jsessionid|phpsessid/;
const KEY_OF =
	/(?:api|secret|access|private|app|encryption|signing|master|session|client|auth|jwt|admin|deploy|license|cookie|hmac|crypt)[_.-]?key$/;

/** Nothing without one of these can be a label. */
const MAYBE_LABEL =
	/pas|pw|kenn|zugang|contrase|wachtwoord|hasło|cookie|neo_|sess|token|secret|key|cred|author|webhook|geheim|schlüssel|pin|psk|otp|auth|pat|dsn|connect/i;

function labelOf(name: string): Label | null {
	if (!MAYBE_LABEL.test(name)) return null;
	const short = name.length > 100 ? name.slice(-100) : name;
	const lower = short.toLowerCase();
	const parts = short
		.replace(/([a-z\d])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[\s_.-]+/)
		.filter(Boolean);
	if (parts.length > 1 && ABOUT.has(parts[parts.length - 1] as string))
		return null;
	if (PASSWORD_WORD.test(lower)) return "password";
	if (COOKIE_WORD.test(lower)) return "cookie";
	if (TOKEN_WORD.test(lower)) return "token";
	if (parts.some((part) => /^(?:pass|pwd|pw|pin|psk|otp|totp)$/.test(part)))
		return "password";
	if (/^(?:pgpass|sshpass|rootpw|dbpass|userpass|smtppass)$/.test(lower))
		return "password";
	if (parts.some((part) => /^(?:auth|pat|dsn|apikey)$/.test(part)))
		return "token";
	if (KEY_OF.test(lower)) return "token";
	if (
		/^[A-Z0-9_]+_KEY$/.test(short) &&
		!/(?:PUBLIC|PUBLISHABLE|PRIMARY|FOREIGN|SORT|CACHE|PARTITION)/.test(short)
	)
		return "token";
	return null;
}

const NAME = /[\p{L}\p{N}_.-]+/gu;
const LIST_ITEM = /\s{0,40}(["'])((?:(?!\1)[^\\\r\n])*)\1\s{0,40},?/y;
const AS_THE = /[ \t]+(?:as|als)[ \t]+(?:(?:the|a|my|your|das|mein)[ \t]+)?$/;
/** `name: DB_PASSWORD` on the line before `value:`, or before it in one object. */
const NAMED =
	/(?:name|key)["']?[ \t]{0,4}[:=][ \t]{0,4}["']?([\w.-]{1,80})["']?[ \t]{0,4},?[\s]{0,40}["']?$/i;
/** What may stand between a name and its separator: closing quotes, brackets, Markdown signs, a note in brackets. */
const AFTER_NAME =
	/(?:\\{0,8}["'`]|&quot;|&#34;|&#39;|%22|\*{1,3}|\]|\?(?=:)|[ \t]{1,4}\([^()\r\n]{0,40}\)|[ \t]{1,4}(?:for|für|of|von)(?:[ \t]{1,4}[\p{L}\p{N}_.@-]{1,30}){1,4}(?=[ \t]*:|[ \t]+(?:is|ist|lautet)\b))*/uy;
const SEPARATOR =
	/[ \t\u00a0]*(===|!==|==|!=|:=|=>|\?=|\+=|=|:(?!\/\/)|：|%3[DdAa]|⇒|→)/y;
const GAP = /(?:[ \t\u00a0]|\\\r?\n|\*{1,3}(?=\s|$))*/y;
const BLOCK_SIGN = /[|>][+-]?\d?[ \t]*(?=[\r\n]|$)/y;
/** Only marks of a list, a quote or a diff stand before the name on its line. */
const LEADING = /^[ \t+\-*>#|"'`\d.)]{0,24}$/;
const PROSE =
	/[ \t]+(is|ist|lautet|war|was|to)\b(?:[ \t]+(?:now|still|jetzt|nun|set to)\b)?[ \t]*:?[ \t]*/y;
const SPACES = /[ \t]+(?:\\\r?\n[ \t]*|[-–—][ \t]+)?/y;
/** `"a" + "b"`, `process.env.X ?? "b"`, `: string = "b"`: a literal that goes on or stands in for what came first. */
const FOLLOWING =
	/["'`]?[ \t]{0,8}(?:\+|\?\?|\|\||\bor\b|=)[ \t]{0,8}(?=\\{0,8}["'`])/y;

function textBefore(text: string, index: number, length: number): string {
	const from = Math.max(0, index - length);
	// The mark at the front keeps `^` from matching in the middle of the text.
	return (from > 0 ? "…" : "") + text.slice(from, index);
}

/** The value on the lines below a label: a YAML block, or a value alone on the next line. */
function below(
	scan: Scan,
	labelAt: number,
	from: number,
	block: boolean,
	context: Context,
	kind: SecretKind,
): number {
	const { text } = scan;
	const indentOf = (start: number, end: number) => {
		let i = start;
		while (i < end && (text[i] === " " || text[i] === "\t")) i++;
		return i - start;
	};
	const labelStart = scan.lineStart(labelAt);
	const own = indentOf(labelStart, scan.lineEnd(labelAt));
	let first = -1;
	let last = -1;
	let line = scan.lineEnd(from) + 1;
	while (line < text.length) {
		const end = scan.lineEnd(line);
		const indent = indentOf(line, end);
		const content = text.slice(line + indent, end).trimEnd();
		if (content === "" || /^```\w*$/.test(content)) {
			line = end + 1;
			continue;
		}
		const item = /^- +(["'`]?)([^"'`\s]+)\1,?$/.exec(content)?.[2];
		if (!block && item && secretish(item)) {
			const found = line + indent + content.indexOf(item);
			add(scan, found, found + item.length, kind);
			last = found + item.length;
			line = end + 1;
			continue;
		}
		if (block) {
			if (indent <= own) break;
		} else {
			const bare = /^(["'`])([^"'`\s]+)\1$/.exec(content)?.[2];
			if (bare && !harmless(bare, context)) {
				first = line + indent + 1;
				last = first + bare.length;
				break;
			}
			const another =
				/^(?:[-#{}[\]<]|[\p{L}\p{N}_."'-]{1,80}[ \t]*[:=](?:\s|$))/u.test(
					content,
				);
			if (another || /\s/.test(content) || harmless(content, context)) break;
			if (indent <= own && !secretish(content)) break;
		}
		if (first < 0) first = line + indent;
		last = line + indent + content.length;
		if (!block) break;
		line = end + 1;
	}
	if (first < 0) return Math.max(from, last);
	if (harmless(text.slice(first, last), { ...context, quoted: true }))
		return from;
	add(scan, first, last, kind);
	return last;
}

function labelled(scan: Scan) {
	const { text } = scan;
	/** Names before this are inside a value that is already removed. */
	let done = 0;
	let codeLine = -1;
	let codeEnd = false;
	let listed = false;
	let previous = { word: "", end: -1 };
	const nextTag = finder(text, "<");

	for (const match of text.matchAll(NAME)) {
		let name = match[0];
		let start = match.index;
		// `%3Fpassword`: the two hex digits belong to the percent sign.
		if (text[start - 1] === "%" && /^[0-9A-Fa-f]{2}/.test(name)) {
			name = name.slice(2);
			start += 2;
		}
		let length = name.length;
		while (length > 0 && /[.-]/.test(name[length - 1] as string)) length--;
		name = name.slice(0, length);
		const end = start + length;
		const before = previous;
		previous = { word: name, end };
		// (a name at the very end of a removed value still has its own value behind it)
		if (end < done || length < 2) continue;

		const lead = text[start - 1] ?? "";
		const inQuery =
			lead === "?" ||
			lead === "&" ||
			(text[start - 3] === "%" &&
				/^(?:3F|26)$/i.test(text.slice(start - 2, start)));
		let label = scan.label(name);
		let atLeast = 0;
		let random = false;
		if (!label) {
			const word = name.toLowerCase();
			const prior = before.word.toLowerCase();
			const paired =
				word === "value"
					? NAMED.exec(textBefore(text, start, 120))?.[1]
					: undefined;
			if (paired) label = labelOf(paired);
			// SQL: `IDENTIFIED BY '…'`
			else if (word === "by" && prior === "identified") label = "password";
			// "mot de passe"
			else if (word === "passe" && prior === "de") label = "password";
			else if (
				/^codes?$/.test(word) &&
				/^(?:login|access|recovery|backup|security|auth|verification|invite|2fa)$/.test(
					prior,
				)
			)
				label = "token";
			// A bare `key` only with a value that looks random.
			else if (word === "key") {
				label = "token";
				atLeast = 16;
				random = true;
			}
			// "API key", "secret key", "access key"
			if (label) {
				// found by the words before it
			} else if (
				/^(?:key|schlüssel)$/i.test(name) &&
				/^(?:api|secret|access|private|client|encryption|signing)$/i.test(
					before.word,
				) &&
				start - before.end <= 2
			)
				label = "token";
			else if (
				inQuery &&
				/^(?:key|code|sig|signature|jwt|x-amz-signature)$/i.test(name)
			) {
				label = "token";
				atLeast = 12;
			} else continue;
		}
		if (inQuery && /signature$/i.test(name)) label = "token";
		const kind: SecretKind = label;

		const lineStart = scan.lineStart(start);
		if (codeLine !== lineStart) {
			codeLine = lineStart;
			const line = text.slice(lineStart, scan.lineEnd(start)).trimEnd();
			codeEnd = /[;,){}\]]$/.test(line);
			listed = /[,;({[]$/.test(line);
		}
		const context: Context = {
			quoted: false,
			label,
			name: scan.plain(name),
			declared:
				(lead === " " || lead === "\t") &&
				/(?:const|let|var|val|final|readonly)[ \t]+$/.test(
					textBefore(text, start, 12),
				),
			code: codeEnd,
		};

		const decoration = at(AFTER_NAME, text, end)?.[0] ?? "";
		const afterName = end + decoration.length;
		const separator = at(SEPARATOR, text, afterName);
		const flag = name.startsWith("-");
		// `<password>value</password>`, not the placeholder `<password>`.
		let close = -1;
		if (lead === "<" && text[afterName] === ">") {
			close = nextTag(afterName + 1);
			if (!text.startsWith("</", close) || close >= scan.lineEnd(afterName))
				close = -1;
		}

		const take = (value: Value, extra: Partial<Context> = {}): boolean => {
			const found = text.slice(value.start, value.end);
			if (found.length < atLeast) return false;
			if (random && !(secretish(found) && /\d/.test(found))) return false;
			const full: Context = {
				...context,
				...extra,
				quoted: value.quoted,
				sign: separator?.[1],
				after: text.slice(value.end, value.end + 12),
			};
			if (harmless(found, full)) return false;
			let { end: to } = value;
			// `"first half" + "second half"`
			for (let part = 0; part < 20; part++) {
				const joined = at(FOLLOWING, text, to);
				if (!joined?.[0].includes("+")) break;
				to = readValue(scan, to + joined[0].length).end;
			}
			add(scan, value.start, to, kind);
			done = to;
			return true;
		};

		if (close >= 0) {
			take({ start: afterName + 1, end: close, quoted: true });
			continue;
		}

		// `ok ? "pass" : "fail"`
		if (
			/["'`]/.test(lead) &&
			decoration.startsWith(lead) &&
			/\?[ \t]*$/.test(text.slice(Math.max(0, start - 6), start - 1))
		)
			continue;

		if (separator) {
			const sign = separator[1] as string;
			const signEnd = afterName + separator[0].length;
			const gap = at(GAP, text, signEnd)?.[0] ?? "";
			const from = signEnd + gap.length;
			const spaced = /[ \t]/.test(separator[0]) && gap.length > 0;
			// A colon says nothing: YAML has plenty of `password: Ab.cd`.
			context.code ||= spaced && sign !== ":" && sign !== "：";
			// (a written-out `\n` starts a line too)
			const head = text.slice(Math.max(lineStart, start - 32), start);
			const written = Math.max(
				head.lastIndexOf("\\n"),
				head.lastIndexOf("\\r"),
			);
			const leading =
				(written >= 0 || start - lineStart <= 24) &&
				LEADING.test(written < 0 ? head : head.slice(written + 2));
			// `NAME=value`, `--name=value` and the lines of a settings file are not code.
			context.literal =
				sign === "=" &&
				!spaced &&
				// `password={password}` is an attribute in JSX.
				text[from] !== "{" &&
				(flag || /^[A-Z][A-Z0-9_]*$/.test(name) || (leading && !listed));

			const block = at(BLOCK_SIGN, text, from);
			if (block || from >= scan.lineEnd(from)) {
				done = Math.max(
					done,
					below(scan, start, from, block !== null, context, kind),
				);
				continue;
			}
			const enclosing =
				/["'`]/.test(lead) && !decoration.includes(lead) ? lead : undefined;
			let value = readValue(scan, from, {
				enclosing,
				query: inQuery || /^%3/.test(sign),
				list: /[;&?,]/.test(lead),
			});
			if (sign === "=" && gap === "") {
				const quote = enclosing ?? text[from] ?? "";
				const next = scan.quote[quote];
				if (next && enclosing) {
					// `-e "PASSWORD=two words"`: up to the quote the pair stands in.
					const close = next(from);
					if (close > from && close < scan.lineEnd(from))
						value = { start: from, end: close, quoted: true };
				} else if (next && value.quoted && value.end === scan.lineEnd(from)) {
					// A quoted value that goes on over lines.
					const close = next(from + 1);
					if (close < text.length && close - from <= 4000)
						value = { start: from + 1, end: close, quoted: true };
				}
			}
			// `["a", "b"]`: every literal in the list.
			if (text[from] === "[") {
				let item = at(LIST_ITEM, text, from + 1);
				while (item) {
					const to = item.index + item[0].length;
					const end = item.index + item[0].lastIndexOf(item[1] as string);
					take({ start: end - (item[2] as string).length, end, quoted: true });
					done = to;
					item = at(LIST_ITEM, text, to);
				}
				continue;
			}
			const found = text.slice(value.start, value.end);
			// `'Password: ' NAME`: that quote closes the text the label stands in.
			const opening = text[from] ?? "";
			if (
				value.quoted &&
				/^[ \t]/.test(found) &&
				scan.quote[opening] !== undefined &&
				(scan.quote[opening] as (from: number) => number)(lineStart) < start
			)
				continue;
			// "Second pass: down."
			if (
				name === "pass" &&
				sign === ":" &&
				!leading &&
				!value.quoted &&
				/[\p{L}\p{N}] $/u.test(text.slice(Math.max(0, start - 2), start)) &&
				!secretish(found)
			)
				continue;
			if (
				label === "cookie" &&
				!found.includes("=") &&
				!secretish(found) &&
				!value.quoted
			)
				continue;
			// "Passwort: correct horse battery" and "Zugangsdaten: name / word": the whole rest of the line.
			const whole =
				!value.quoted &&
				(/zugangsdaten/i.test(name) ||
					(label === "password" && leading && gap.length > 0 && !codeEnd));
			if (whole) {
				const rest = restOfLine(scan, value.start);
				if (
					rest > value.end &&
					(/zugangsdaten/i.test(name) || !harmless(found, context))
				) {
					take({ start: value.start, end: rest, quoted: true });
					continue;
				}
			}
			if (!take(value)) {
				const other = found.includes(DONE)
					? null
					: at(FOLLOWING, text, value.end);
				if (other) take(readValue(scan, value.end + other[0].length));
			} else if (context.literal && label === "password") {
				// `DB_PASSWORD=two words`
				const second = at(
					/[ \t]+([^\s=]{6,200})(?=[ \t]*(?:[\r\n]|$))/y,
					text,
					done,
				);
				if (second && secretish(second[1] as string)) {
					add(scan, value.start, done + second[0].length, kind);
					done += second[0].length;
				}
			}
			continue;
		}

		// `getenv("API_KEY", "…")`, `define('DB_PASSWORD', '…')`, `setPassword("…")`
		const call =
			/["'`]/.test(lead) && decoration.startsWith(lead)
				? at(/[ \t]*,[ \t]*(?=["'`])/y, text, afterName)
				: at(/\((?=["'`])/y, text, end);
		if (call) {
			const value = readValue(scan, call.index + call[0].length);
			if (secretish(text.slice(value.start, value.end))) take(value);
			continue;
		}
		// "use … as the password"
		const as = AS_THE.exec(text.slice(Math.max(0, start - 24), start));
		if (as) {
			const to = start - as[0].length;
			let from = to;
			while (from > 0 && to - from <= 200 && !isSpace(text[from - 1] as string))
				from--;
			if (secretish(text.slice(from, to)))
				take({ start: from, end: to, quoted: true });
		}
		// A heading of its own, with the value below it.
		if (
			start >= done &&
			afterName >= scan.lineEnd(afterName) &&
			/^[ \t]{0,8}#{1,6} /.test(text.slice(lineStart, lineStart + 16))
		) {
			done = Math.max(
				done,
				below(scan, start, afterName, false, context, kind),
			);
			continue;
		}

		// No separator: a flag, a netrc line, a sentence.
		if (flag && !/[*\]]/.test(decoration)) {
			const space = at(SPACES, text, afterName);
			const from = afterName + (space?.[0].length ?? 0);
			if (space && text[from] !== "-") take(readValue(scan, from));
			continue;
		}
		const prose = at(PROSE, text, afterName);
		if (prose) {
			const value = readValue(scan, afterName + prose[0].length);
			const found = text.slice(value.start, value.end);
			// "the password is swordfish": one last word after "password is".
			const lastWord =
				label === "password" &&
				prose[1] !== "to" &&
				/^\p{L}{5,}$/u.test(found) &&
				/^[.!,"'`]?[ \t]*(?=[\r\n]|$)/.test(
					text.slice(value.end, value.end + 8),
				);
			if ((value.quoted && found.length >= 6) || secretish(found) || lastWord)
				take(value);
			continue;
		}
		const space = at(SPACES, text, afterName);
		if (!space || /["'`%]/.test(decoration)) continue;
		const value = readValue(scan, afterName + space[0].length);
		const netrc =
			name.toLowerCase() === "password" &&
			/\b(?:machine|login)[ \t]+\S{1,100}\s{1,40}$/.test(
				textBefore(text, start, 200),
			);
		if (netrc || secretish(text.slice(value.start, value.end)))
			take(value, { code: false });
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// HTTP headers, addresses with a user in them.

const AUTHORIZATION = /authorization(?:\\{0,8}["'])?[ \t]*[:=][ \t]*/gi;
const SCHEME =
	/(?:(Bearer|Basic|Token|Digest|Bot|ApiKey|Key|OAuth|JWT|SSWS|AWS4-HMAC-SHA256)[ \t]+)?/iy;
const COOKIE_HEADER = /cookie2?(?:\\{0,8}["'])?[ \t]*:[ \t]*(?:\\{0,8}["'])?/gi;
const BEARER = /bearer[ \t]+([A-Za-z0-9._~+/=-]{8,})/gi;

const HEADER: Context = {
	quoted: false,
	label: "token",
	name: "authorization",
	declared: false,
	code: false,
};

/** The quote a header stands in (`-H "Authorization: …"`), looking back over its name. */
function quoteBefore(text: string, index: number): string | undefined {
	return /(["'`])(?:set-|proxy-|x-)?$/i.exec(
		text.slice(Math.max(0, index - 7), index),
	)?.[1];
}

function headers(scan: Scan) {
	const { text } = scan;
	let done = 0;
	for (const match of text.matchAll(AUTHORIZATION)) {
		if (match.index < done) continue;
		let from = match.index + match[0].length;
		if (/["'`]/.test(text[from] ?? "")) from++;
		else if (text[from] === "\\" && /["']/.test(text[from + 1] ?? ""))
			from += 2;
		const scheme = at(SCHEME, text, from) as RegExpExecArray;
		from += scheme[0].length;
		if (/^(?:digest|aws4)/i.test(scheme[1] ?? "")) {
			const enclosing = quoteBefore(text, match.index);
			let end = restOfLine(scan, from);
			if (enclosing) {
				const close = (scan.quote[enclosing] as (from: number) => number)(from);
				end = Math.min(close, scan.lineEnd(from));
			}
			if (!text.slice(from, end).includes(DONE)) add(scan, from, end, "token");
			done = end;
			continue;
		}
		let end = from;
		while (end < text.length && !/[\s"'`,;\\]/.test(text[end] as string)) end++;
		done = end;
		if (!harmless(text.slice(from, end), HEADER)) add(scan, from, end, "token");
		// A scheme nobody listed: `Authorization: Word secret`.
		const second = at(/[ \t]+([^\s"'`,;\\]{8,200})/y, text, end);
		if (
			!scheme[1] &&
			second &&
			/^[A-Za-z][A-Za-z0-9-]{1,20}$/.test(text.slice(from, end)) &&
			secretish(second[1] as string)
		)
			add(
				scan,
				end + second[0].indexOf(second[1] as string),
				end + second[0].length,
				"token",
			);
	}

	for (const match of text.matchAll(BEARER)) {
		const value = match[1] as string;
		// "Bearer authentication", "Bearer token-based …"
		if (/^[A-Za-z]?[a-z]+(?:-[a-z]+)*[.]?$/.test(value) && value.length < 24)
			continue;
		const end = match.index + match[0].length;
		add(scan, end - value.length, end, "token");
	}

	for (const match of text.matchAll(
		/\bBasic[ \t]+([A-Za-z0-9+/]{12,}={0,2})/gi,
	)) {
		const value = match[1] as string;
		if (
			!/[0-9+=]/.test(value) &&
			!(value.length >= 16 && /[a-z][A-Z]/.test(value))
		)
			continue;
		const end = match.index + match[0].length;
		add(scan, end - value.length, end, "token");
	}

	done = 0;
	for (const match of text.matchAll(COOKIE_HEADER)) {
		if (match.index < done) continue;
		const from = match.index + match[0].length;
		const opened =
			/["'`]$/.exec(match[0])?.[0] ?? quoteBefore(text, match.index);
		let end = restOfLine(scan, from);
		if (opened) {
			const close = (scan.quote[opened] as (from: number) => number)(from);
			end = Math.min(close, end);
		}
		done = end;
		const value = text.slice(from, end);
		if (value.includes(DONE) || !/^[^=;,\s"']{1,200}=[^\s;]/.test(value))
			continue;
		add(scan, from, end, "cookie");
	}
}

/** `scheme%3A%2F%2Fuser%3Apassword%40host` */
function encodedAddress(scan: Scan, word: string, start: number) {
	const marks = /%3A%2F%2F|%40|%3A|%2F|[&#]/gi;
	let from = -1;
	let colon = false;
	for (const mark of word.matchAll(marks)) {
		const sign = mark[0].toUpperCase();
		if (sign === "%3A%2F%2F") {
			from = mark.index + mark[0].length;
			colon = false;
		} else if (sign === "%3A") colon = true;
		else {
			if (sign === "%40" && from >= 0 && colon)
				add(scan, start + from, start + mark.index, "connection");
			from = -1;
		}
	}
}

function addresses(scan: Scan) {
	if (!scan.text.includes("://") && !scan.text.includes("%40")) return;
	for (const match of scan.text.matchAll(/\S+/g)) {
		const word = match[0];
		if (word.includes("%40")) encodedAddress(scan, word, match.index);
		const last = word.lastIndexOf("@");
		if (last < 0) continue;
		for (
			let mark = word.indexOf("://");
			mark >= 0 && mark < last;
			mark = word.indexOf("://", mark + 3)
		) {
			const from = mark + 3;
			let stop = from;
			while (stop < last && !"/@:".includes(word[stop] as string)) stop++;
			const sign = word[stop];
			let end = -1;
			if (sign === ":") {
				// `host:8080/path@x` has a port, not a password.
				const after = word.slice(stop + 1, stop + 9);
				if (!/^\d{1,5}(?:$|[/?#]|["'`)\]}>](?=$|[,;}\]\s)]))/.test(after))
					end = last;
			} else if (sign === "@") {
				// A user name with an `@` in it (`me@example.com:password@host`), or a token as the whole user.
				const colon = word.indexOf(":", stop);
				const slash = word.indexOf("/", stop);
				if (colon >= 0 && colon < last && (slash < 0 || slash > colon))
					end = last;
				else if (stop - from >= 8) end = stop;
			}
			if (end < 0) continue;
			const info = word.slice(from, end);
			const password = info.slice(info.indexOf(":") + 1);
			const context: Context = { ...HEADER, quoted: true, label: "password" };
			if (!info.includes(DONE) && !harmless(password, context)) {
				add(scan, match.index + from, match.index + end, "connection");
				break;
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Commands that take a secret as an argument, and files with a fixed layout.

/** Removes the argument behind every match of `flag`; `keep` says how many characters in front of it may stay. */
function argument(
	scan: Scan,
	from: number,
	line: string,
	flag: RegExp,
	kind: SecretKind,
	keep: (value: string) => number = () => 0,
) {
	for (const match of line.matchAll(flag)) {
		const value = readValue(scan, from + match.index + match[0].length);
		const found = scan.text.slice(value.start, value.end);
		const skip = keep(found);
		if (skip < 0) continue;
		const context: Context = {
			...HEADER,
			quoted: true,
			label: "password",
			name: "",
		};
		if (!harmless(found.slice(skip), context))
			add(scan, value.start + skip, value.end, kind);
	}
}

/** Where the password of `user:password` starts; an empty password means the user part is the key. */
const afterColon = (value: string) => {
	const colon = value.indexOf(":");
	if (colon < 0) return -1;
	return colon === value.length - 1 ? 0 : colon + 1;
};

/** A word of every command the rules below know. */
const COMMAND_WORD =
	/mysql|mariadb|mycli|sshpass|login|redis-cli|curl|wget|sudo|passwd|ConvertTo|useradd|usermod|zip|smbclient|rpcclient|openssl|net[ \t]+use|wpa_passphrase|set|echo|printf/i;

function commandLine(scan: Scan, from: number, line: string) {
	if (!COMMAND_WORD.test(line)) return;
	const has = (pattern: RegExp) => pattern.test(line);
	if (has(/\b(?:mysql(?:dump|admin|sh)?|mariadb(?:-dump)?|mycli)\b/))
		argument(scan, from, line, /(?<=\s)-p(?=[^\s-])/g, "password");
	if (has(/\bsshpass\b/))
		argument(scan, from, line, /(?<=\s)-p[ \t]*/g, "password");
	if (has(/\b(?:docker|podman|helm|skopeo|buildah)\b.{0,200}?\blogin\b/))
		argument(scan, from, line, /(?<=\s)-p(?:[ \t]+|=)/g, "password");
	if (has(/\bredis-cli\b/))
		argument(scan, from, line, /(?<=\s)-a[ \t]+/g, "password");
	if (has(/\bcurl\b|\bwget\b/)) {
		argument(
			scan,
			from,
			line,
			/(?<=\s)(?:-[uU][ \t]*|--(?:proxy-)?user(?:[ \t]+|=))/g,
			"password",
			afterColon,
		);
		argument(
			scan,
			from,
			line,
			/(?<=\s)(?:-b|--cookie)(?:[ \t]+|=)/g,
			"cookie",
			(value) => (value.includes("=") ? 0 : -1),
		);
	}
	const piped =
		/\|[^|]{0,200}?(?:\bsudo\b[^|]{0,100}?\s-[A-Za-z]*S|\bchpasswd\b|--password-stdin|\bpasswd\b)/;
	if (has(piped)) {
		const chpasswd = has(/\bchpasswd\b/);
		argument(
			scan,
			from,
			line,
			/\b(?:echo|printf)[ \t]+(?:-\w+[ \t]+|["']%s(?:\\n)?["'][ \t]+)*/g,
			"password",
			chpasswd ? (value) => Math.max(0, afterColon(value)) : undefined,
		);
	}
	if (has(/\b(?:useradd|usermod)\b/))
		argument(scan, from, line, /(?<=\s)(?:-p|--password)[ \t]+/g, "password");
	if (has(/\b(?:un)?zip\b/))
		argument(scan, from, line, /(?<=\s)-P[ \t]*/g, "password");
	if (has(/\bsmbclient\b|\brpcclient\b/))
		argument(scan, from, line, /(?<=\s)-U[ \t]*/g, "password", (value) => {
			const percent = value.indexOf("%");
			return percent < 0 ? -1 : percent + 1;
		});
	if (has(/\bopenssl\b/))
		argument(scan, from, line, /(?<=\s)-[kK][ \t]+/g, "password");
	if (has(/\bnet[ \t]+use\b/i))
		argument(
			scan,
			from,
			line,
			/(?<!\\)\\\\[^\s]+[ \t]+(?![/*\s])/g,
			"password",
		);
	if (has(/\bwpa_passphrase\b/))
		argument(
			scan,
			from,
			line,
			/\bwpa_passphrase[ \t]+(?:"[^"]*"|'[^']*'|\S+)[ \t]+/g,
			"password",
		);
	if (has(/\bvault[ \t]+login\b/))
		argument(
			scan,
			from,
			line,
			/\bvault[ \t]+login[ \t]+(?![-\w]+=)(?!-)/g,
			"password",
		);
	if (has(/\b(?:secret|variable)[ \t]+set\b/))
		argument(scan, from, line, /(?<=\s)(?:-b|--body)(?:[ \t]+|=)/g, "password");
	// `echo value > ~/.token`
	const intoSecret = () =>
		[...line.matchAll(/(?<!>)>{1,2}[ \t]*["']?([^\s"'>;|&]{1,300})/g)].some(
			([, target = ""]) =>
				isSecretFile(target) ||
				labelOf(target.slice(target.lastIndexOf("/") + 1)) !== null,
		);
	if (has(/\b(?:echo|printf)\b/) && intoSecret())
		argument(
			scan,
			from,
			line,
			/\b(?:echo|printf)[ \t]+(?:-\w+[ \t]+|["']%s(?:\\n)?["'][ \t]+)*/g,
			"password",
		);
	if (has(/ConvertTo-SecureString/i))
		argument(
			scan,
			from,
			line,
			/ConvertTo-SecureString[ \t]+(?:-String[ \t]+)?(?!-)/gi,
			"password",
		);
	if (has(/\bhtpasswd\b[ \t]+-[A-Za-z]*b/))
		argument(
			scan,
			from,
			line,
			/[ \t](?=(?:"[^"]*"|'[^']*'|[^\s"']+)[ \t]*$)/g,
			"password",
		);
}

function commands(scan: Scan) {
	// A command goes on over lines that end in a backslash.
	const { text } = scan;
	let from = 0;
	while (from < text.length) {
		let end = scan.lineEnd(from);
		while (end < text.length) {
			const last =
				text[end] === "\n" && text[end - 1] === "\r" ? end - 2 : end - 1;
			if (text[last] !== "\\") break;
			end = scan.lineEnd(end + 1);
		}
		if (end - from > 4)
			commandLine(scan, from, text.slice(from, end).replace(/[\r\n]/g, " "));
		from = end + 1;
	}
}

/** `host:port:database:user:password` (.pgpass) and the lines of a Netscape cookie file. */
function fixedLayouts(scan: Scan) {
	const pgpass =
		/^[ \t+-]*(?![ \t+-])[^\s:/]+:(?:\d{4,5}|\*):[^\s:]+:[^\s:]+:(\S+)[ \t]*$/gm;
	for (const match of scan.text.matchAll(pgpass)) {
		const value = match[1] as string;
		if (value.includes(DONE)) continue;
		const from = match.index + match[0].lastIndexOf(value);
		add(scan, from, from + value.length, "password");
	}
	const cookie =
		/\t(?:TRUE|FALSE)\t[^\t\r\n]{0,1024}\t(?:TRUE|FALSE)\t\d{1,12}\t[^\t\r\n]{1,256}\t([^\r\n]+)/g;
	for (const match of scan.text.matchAll(cookie)) {
		const value = match[1] as string;
		const end = match.index + match[0].length;
		if (!value.includes(DONE)) add(scan, end - value.length, end, "cookie");
	}
}

/** Markdown tables: `| Password | x |`, and a column under a heading that says so. */
function tables(scan: Scan) {
	const { text } = scan;
	// `|`, and the lines that terminal programs draw
	if (!/[|│┃]/.test(text)) return;
	let columns: Map<number, Label> | null = null;
	let from = 0;
	while (from < text.length) {
		const end = scan.lineEnd(from);
		const line = text.slice(from, end);
		const start = from;
		from = end + 1;
		const next = text.slice(from, Math.min(scan.lineEnd(from), from + 200));
		// the line under a table's head: Markdown, psql (`---+---`), mysql (`+---+`), lines that are drawn
		// (each part of these starts with a character the one before cannot take: a line of 64,000 dashes is read once)
		const heading =
			/^[ \t+]*(?:-(?!-)[ \t]*)?(?:\|[ \t]*)?:?-{2,}:?[ \t]*[|+]/.test(next) ||
			/^[ \t]*[├╞┝][─━═┼╪╡┤┥]/.test(next);
		// such a line holds nothing and ends nothing
		if (
			/^[ \t]*(?:\+[-=+ \t]*|--[-+ \t]*|[─━═┄┈┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬╭╮╰╯╞╪╡][─━═┄┈┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬╭╮╰╯╞╪╡ \t]*)?$/.test(
				line,
			) &&
			line !== ""
		)
			continue;
		if (
			!/^[ \t+-]*[|│┃]/.test(line) &&
			!(line.includes("|") && (heading || columns))
		) {
			if (line.trim() !== "") columns = null;
			continue;
		}
		// A row of signs only has nothing to read.
		if (!/[^|│┃\s:+-]/.test(line)) continue;
		const cells: { at: number; value: string }[] = [];
		let offset = start;
		for (const cell of line.split(/[|│┃]/)) {
			let first = 0;
			let last = cell.length;
			while (first < last && " \t*_`".includes(cell[first] as string)) first++;
			while (last > first && " \t*_`".includes(cell[last - 1] as string))
				last--;
			cells.push({ at: offset + first, value: cell.slice(first, last) });
			offset += cell.length + 1;
		}
		const labels = new Map<number, Label>();
		cells.forEach((cell, i) => {
			if (cell.value.length > 40 || !MAYBE_LABEL.test(cell.value)) return;
			if (cell.value.split(" ").length > 3) return;
			const words = cell.value.replace(/[ -]key$/i, "_key").replace(/:$/, "");
			const label = scan.label(words.replace(/ /g, "_"));
			if (label) labels.set(i, label);
		});
		const hide = (i: number, label: Label) => {
			const cell = cells[i];
			if (!cell || /^:?-+:?$/.test(cell.value) || labels.has(i)) return;
			const context: Context = { ...HEADER, quoted: true, label, name: "" };
			if (!harmless(cell.value, context))
				add(scan, cell.at, cell.at + cell.value.length, label);
		};
		// the last row of a drawn table has a line under it too
		if (heading && (labels.size > 0 || !columns)) columns = labels;
		else {
			for (const [i, label] of columns ?? []) hide(i, label);
			for (const [i, label] of labels) hide(i + 1, label);
		}
	}
}

/** `name,password` and the rows below it. */
function separated(scan: Scan) {
	const { text } = scan;
	if (!/[,;\t|]/.test(text)) return;
	let columns: { at: number[]; count: number; sign: string } | null = null;
	let from = 0;
	while (from < text.length) {
		const end = scan.lineEnd(from);
		const line = text.slice(from, end);
		const start = from;
		from = end + 1;
		if (line === "") continue;
		if (columns) {
			const cells = line.split(columns.sign);
			if (cells.length === columns.count) {
				let offset = start;
				for (const [i, cell] of cells.entries()) {
					const value = cell.replace(/^[\s"']+|(?<![\s"'])[\s"']+$/g, "");
					if (
						columns.at.includes(i) &&
						!harmless(value, { ...HEADER, quoted: true, label: "password" })
					) {
						const found = offset + cell.indexOf(value);
						add(scan, found, found + value.length, "password");
					}
					offset += cell.length + 1;
				}
				continue;
			}
			columns = null;
		}
		if (line.length > 400) continue;
		const sign = [";", "\t", "|"].find((s) => line.includes(s)) ?? ",";
		const cells = line.split(sign);
		if (
			cells.length < 2 ||
			!cells.every((c) => /^"?[\p{L}\p{N}_ -]{1,30}"?$/u.test(c))
		)
			continue;
		const at = cells.flatMap((c, i) =>
			labelOf(c.replaceAll('"', "").trim().replaceAll(" ", "_")) ? [i] : [],
		);
		if (at.length > 0) columns = { at, count: cells.length, sign };
	}
}

/** `INSERT INTO users (name, password) VALUES (…)`: every literal behind `VALUES`. */
function inserts(scan: Scan) {
	const insert =
		/\bINSERT[ \t\r\n]{1,8}INTO[ \t\r\n]{1,8}[\w."`]{1,80}[ \t\r\n]{0,8}\(([^()]{0,500})\)[ \t\r\n]{0,8}VALUES\b/gi;
	let done = 0;
	for (const match of scan.text.matchAll(insert)) {
		if (match.index < done) continue;
		const columns = (match[1] as string).split(",");
		if (!columns.some((c) => labelOf(c.replace(/[\s"`]/g, "")))) continue;
		const from = match.index + match[0].length;
		const values = scan.text.slice(from, from + 4000).split(";")[0] as string;
		done = from + values.length;
		for (const literal of values.matchAll(/'([^'\r\n]{6,})'/g)) {
			const value = literal[1] as string;
			const at = from + literal.index + 1;
			if (secretish(value)) add(scan, at, at + value.length, "password");
		}
	}
}

/** A Kubernetes `Secret`: every value below `data:` or `stringData:`, whatever its key is called. */
function kubernetes(scan: Scan) {
	const { text } = scan;
	if (!/\bkind["']?[ \t]*:[ \t]*["']?Secret\b/.test(text)) return;
	const context: Context = {
		...HEADER,
		quoted: true,
		label: "password",
		name: "",
	};
	let below = -1;
	let from = 0;
	while (from < text.length) {
		const end = scan.lineEnd(from);
		const line = text.slice(from, end);
		const start = from;
		from = end + 1;
		const indent = line.length - line.replace(/^[ \t+-]+/, "").length;
		if (below >= 0 && line.trim() !== "") {
			if (indent <= below) below = -1;
			else {
				const colon = line.indexOf(":");
				const value = line.slice(colon + 1).trim();
				const at = start + line.lastIndexOf(value);
				if (value && !harmless(value, context))
					add(scan, at, at + value.length, "token");
			}
		}
		if (/^[ \t+-]*(?:data|stringData):[ \t]*$/.test(line)) below = indent;
	}
	for (const object of text.matchAll(
		/"(?:data|stringData)"[ \t\r\n]{0,20}:[ \t\r\n]{0,20}\{[^{}]*\}/g,
	)) {
		const inner = object[0].indexOf("{");
		for (const pair of object[0]
			.slice(inner)
			.matchAll(/:[ \t\r\n]{0,20}"([^"\r\n]+)"/g)) {
			const value = pair[1] as string;
			const at =
				object.index + inner + pair.index + pair[0].length - 1 - value.length;
			if (!harmless(value, context)) add(scan, at, at + value.length, "token");
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------------

const RULES = [
	privateKeys,
	hashes,
	shapes,
	webTokens,
	pairs,
	headers,
	addresses,
	labelled,
	commands,
	fixedLayouts,
	tables,
	separated,
	inserts,
	kubernetes,
];

/** One walk of every rule over the text. */
function removeOnce(text: string): { text: string; removed: number } {
	const view = viewOf(text);
	const scan = scanOf(
		view.text.replace(MARK, (mark) => DONE.repeat(mark.length)),
	);
	for (const rule of RULES) rule(scan);

	const merged: Span[] = [];
	for (const span of scan.spans.sort(
		(a, b) => a.start - b.start || b.end - a.end,
	)) {
		const last = merged[merged.length - 1];
		if (last && span.start < last.end) {
			last.end = Math.max(last.end, span.end);
			if (RANK[span.kind] > RANK[last.kind]) last.kind = span.kind;
		} else merged.push({ ...span });
	}

	const parts: string[] = [];
	let done = 0;
	for (const span of merged) {
		const start = view.origin(span.start);
		parts.push(text.slice(done, start), `[secret removed: ${span.kind}]`);
		done = view.origin(span.end - 1) + 1;
	}
	parts.push(text.slice(done));
	return { text: parts.join(""), removed: merged.length };
}

/**
 * The text with every secret it can find replaced by `[secret removed: <kind>]`, and how many places were replaced.
 * Running it on its own result changes nothing: taking one value out can change how its neighbour reads (the `const`
 * in front of it is gone), so it walks again until there is nothing more.
 */
export function removeSecrets(text: string): { text: string; removed: number } {
	let result = removeOnce(text);
	let { removed } = result;
	// Each walk that finds something adds marks, which no rule reads again; four walks are far more than seen.
	for (let walk = 1; result.removed > 0 && walk < 4; walk++) {
		result = removeOnce(result.text);
		removed += result.removed;
	}
	return { text: result.text, removed };
}

// ---------------------------------------------------------------------------------------------------------------------
// Files and commands whose whole output the caller drops.

const SECRET_NAMES = new Set(
	`.envrc .netrc _netrc .pgpass pgpass.conf .npmrc .pypirc .git-credentials credentials credentials.json
	.credentials.json kubeconfig .htpasswd htpasswd .secrets .smbcredentials .s3cfg .boto .my.cnf .vault-token
	.vault_pass .vault-pass vault_pass vault-password .terraformrc credentials.tfrc.json .dockercfg .authinfo
	rclone.conf local.settings.json wp-config.php wpa_supplicant.conf private_key.json accesstokens.json
	msal_token_cache.json master.key .token .tokens token.txt tokens.txt password.txt passwords.txt`.split(
		/\s+/,
	),
);
const SECRET_FOLDERS = new Set([
	".ssh",
	".gnupg",
	".aws",
	".kube",
	".password-store",
]);
/** Files whose name says it by its end. */
const SECRET_ENDS =
	/\.(?:pem|key|p12|pfx|p8|jks|jceks|bks|keystore|keytab|kdb|kdbx|ppk|ovpn|tfstate|tfvars|tfplan|kubeconfig|agekey|secret|secrets|vault|nmconnection)$/;
const SECRET_PATTERNS = [
	/^\.env(?:$|[.\-_*?])/,
	// Cloudflare's `.env`
	/^\.dev\.vars(?:$|\.)/,
	/\.tfstate\./,
	/\.tfvars\.json$/,
	// keys for a machine to sign in with
	/^ssh_host_\w{0,20}_key$/,
	/service[-_]?account[\w.-]{0,60}\.json$/,
	/firebase-adminsdk[\w.-]{0,60}\.json$/,
	/^client_secret[\w.-]{0,200}\.json$/,
	/credentials\.json$/,
	/[-_]kubeconfig$|^kubeconfig\.ya?ml$/,
	/^(?:[\w-]{1,60}[._-])?vault\.ya?ml$/,
	// `db.secrets.yaml`
	/[-_.]secrets?\.(?:ya?ml|json|toml|properties|ini|txt|xml)$/,
	// WireGuard: `wg0.conf`, `wg-home.conf`
	/^wg(?:\d{1,3}|[-_][\w-]{1,40})?\.conf$/,
	// profiles of an application that runs for real
	/^application-(?:prod|production|staging|stage|live|secrets?|local)\.(?:properties|ya?ml)$/,
	/^appsettings\.(?:production|staging|live|secrets?|local)\.json$/,
];
/**
 * Settings files that often hold a password among much else: they count as ordinary files, and what in them is surely a secret
 * is cut by its value.
 */
const SETTINGS =
	/^(?:appsettings(?:\.[\w-]{1,40})?\.json|\.?mcp\.json|database\.ya?ml|(?:docker-)?compose(?:\.[\w-]{1,40})?\.ya?ml|application(?:-[\w-]{1,40})?\.(?:properties|ya?ml)|settings(?:\.local)?\.json|config\.(?:json|ya?ml|toml|ini|php)|wrangler\.(?:toml|jsonc?)|(?:local_)?settings\.py|parameters\.ya?ml|web\.config|\.yarnrc\.yml|pip\.conf|nuget\.config|gradle\.properties|values(?:-[\w-]{1,40})?\.ya?ml)$/;

/** Code and documents: a `secrets.ts` or a folder named `secrets` in a source tree is not a store of secrets. */
const CODE =
	/\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|scala|rb|php|swift|c|h|cc|cpp|hpp|cs|mdx?|html?|s?css|vue|svelte|astro|exs?|erl|hs|ml|cljs?|dart|lua|r|proto|graphql|gql|snap)$/;
/** Files that say how a source tree is built: in a folder named `secrets` they are a package's, not a store. */
const BUILD =
	/^(?:go\.(?:mod|sum|work)|cargo\.(?:toml|lock)|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[\w.-]{0,40}\.json|makefile|cmakelists\.txt|dockerfile|build\.(?:gradle|xml)|pom\.xml|setup\.(?:py|cfg)|pyproject\.toml|gemfile(?:\.lock)?|composer\.(?:json|lock))$/;
/** Folders of sources and translations, where an `auth.json` is text for people or for tests. */
const SOURCES = new Set(
	"src source lib app internal pkg cmd crates locales locale i18n l10n lang langs translations messages schemas schema components pages routes docs test tests __tests__ __mocks__ fixtures".split(
		" ",
	),
);
const BACKUP = /(?:-|~|\.(?:bak|old|orig|swp|save|backup))$/;

/** A file that holds secrets because of the folder it is in. */
function secretThere(base: string, parts: string[]): boolean {
	const parent = parts[parts.length - 1] ?? "";
	const above = parts[parts.length - 2] ?? "";
	// what a container or a deployment mounts as its secrets
	if (parts.includes("secrets") || parts.includes(".secrets"))
		return !CODE.test(base) && !BUILD.test(base);
	for (let i = 1; i < parts.length; i++)
		if (parts[i] === "secrets" && parts[i - 1] === "run") return true;
	switch (base) {
		case "config.json":
			return parent === ".docker";
		case "environ":
			return parts.includes("proc");
		case "shadow":
		case "gshadow":
			return parent === "etc";
		case "secrets":
		case "auth.json":
		case "token.json":
			return !SOURCES.has(parent) && !SOURCES.has(above);
		case "hosts.yml":
		case "hosts.yaml":
			return parent === "gh";
		case "config.yml":
			return parent === "glab-cli";
		case "keys.txt":
			return parent === "age";
		case "settings.xml":
			return parent === ".m2";
		case "gradle.properties":
			return parent === ".gradle";
	}
	if (parent === "private" && above === "ssl") return true;
	if (parts.includes("gcloud") && base.endsWith(".json")) return true;
	return parts.includes("wireguard") && base.endsWith(".conf");
}

/** Whether a file of this path holds secrets, going by its name. */
export function isSecretFile(path: string): boolean {
	let clean = path.trim().replace(/^["']|["']$/g, "");
	clean = clean.replaceAll("\\", "/").toLowerCase();
	// Go's way of writing every package below a folder
	if (clean.endsWith("/...")) return false;
	// Windows drops dots and spaces at the end of a name.
	let length = clean.length;
	while (length > 0 && " ./".includes(clean[length - 1] as string)) length--;
	const parts = clean.slice(0, length).split("/");
	// `file:12` or `file:12:3`
	let base = parts.pop() ?? "";
	base = base.replace(/(?<!:\d{0,9}):\d{1,9}(?::\d{1,9})?$/, "");
	if (parts.some((part) => SECRET_FOLDERS.has(part))) return true;
	if (SECRET_FOLDERS.has(base)) return true;
	if (base === "process.env" || base === "import.meta.env") return false;
	// `server.key.bak`, `.env~`, `shadow-`
	for (let i = 0; i < 4 && BACKUP.test(base); i++)
		base = base.replace(BACKUP, "");
	if (secretThere(base, parts)) return true;
	return (
		base.endsWith(".env") ||
		SECRET_ENDS.test(base) ||
		SECRET_PATTERNS.some((pattern) => pattern.test(base)) ||
		(/^id_(?:rsa|ed25519|ecdsa|dsa|xmss|[*?])/.test(base) &&
			!base.endsWith(".pub")) ||
		(base.startsWith("secrets.") && !CODE.test(base)) ||
		SECRET_NAMES.has(base)
	);
}

const baseOf = (path: string) =>
	path.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? "";

/** A settings file that may hold a secret among much else. */
export const isSettingsFile = (path: string): boolean =>
	SETTINGS.test(baseOf(path));

/** The file a project keeps its own secrets in: `.env`, `.env.local`, `prod.env`, `.envrc`, `.dev.vars`. */
export const isEnvFile = (path: string): boolean =>
	/^\.env(?:rc)?(?:$|[.\-_])|\.env$|^\.dev\.vars(?:$|\.)/.test(baseOf(path));

/** Which of the files of secrets matter most when there are too many: accounts and tokens, then keys, then the rest. */
export const secretRank = (path: string): number => {
	const base = baseOf(path);
	if (isEnvFile(path)) return 0;
	if (SECRET_NAMES.has(base) || /secret|credential|token|password/.test(base))
		return 1;
	return /\.(?:pem|crt|key)$/.test(base) ? 3 : 2;
};

/** A filter of `jq` or `yq` that reads like a file's name: `.event.key`. `.env…` is never one. */
const PROPERTY =
	/^\.(?!env\b)[A-Za-z_]\w{0,60}(?:\.\w{1,60}|\[\d{0,9}\]){0,20}$/;

function namesFile(command: string): boolean {
	const filters = /(?:^|[|;&(]\s{0,20})(?:jq|yq)\s/.test(command);
	for (const piece of command.split(/[\s;|&<>()=,{}:`"']+/)) {
		// Every name above has a dot, an underscore or a slash, or is one of two words.
		if (!/[._/\\]|^(?:credentials|kubeconfig|htpasswd)$/i.test(piece)) continue;
		// `-d @file`, `-i~/.ssh/key`
		const word = piece.replace(/^@/, "").replace(/^-[A-Za-z](?=[~./$])/, "");
		if (filters && PROPERTY.test(word)) continue;
		if (isSecretFile(word)) return true;
		if (/[*?[]/.test(word) && isSecretFile(word.replace(/[*?[\]]/g, "")))
			return true;
	}
	return false;
}

const WRAPPERS = new Set(
	"sudo doas nohup time timeout exec command builtin xargs nice stdbuf watch then do else".split(
		" ",
	),
);
const SHELLS = new Set("bash sh zsh dash ash fish pwsh powershell".split(" "));
const CONTAINERS = new Set(
	"docker docker-compose podman kubectl oc ssh lxc nsenter".split(" "),
);

/** Whether the words stand in this order, with anything between them. */
function inOrder(words: string[], ...wanted: (string | RegExp)[]): boolean {
	let next = 0;
	for (const word of words) {
		const want = wanted[next];
		if (want === undefined) break;
		if (typeof want === "string" ? word === want : want.test(word)) next++;
	}
	return next === wanted.length;
}

function printsSecrets(part: string): boolean {
	const words: string[] = [];
	let redirected = false;
	for (const word of part.trim().split(/\s+/)) {
		// `env > file`, `set 2>&1`
		if (redirected) redirected = false;
		else if (/^\d?[<>]/.test(word)) redirected = /[<>]$/.test(word);
		else if (word) words.push(word.slice(word.lastIndexOf("/") + 1));
	}
	let first = 0;
	while (first < words.length) {
		const word = words[first] as string;
		if (WRAPPERS.has(word) || /^[A-Za-z_]\w*=/.test(word)) first++;
		// `sudo -u name`, `timeout 5`
		else if (first > 0 && /^-[ug]$|^--(?:user|group)$/.test(word)) first += 2;
		else if (first > 0 && (word.startsWith("-") || /^\d+[smhd]?$/.test(word)))
			first++;
		else if (SHELLS.has(word) && words[first + 1] === "-c") first += 2;
		else break;
	}
	const program = words[first];
	if (program === undefined) return false;
	const rest = words.slice(first + 1);
	const has = (flag: RegExp) => rest.some((word) => flag.test(word));
	if (program === "printenv") return true;
	if (program === "env") {
		// `env` alone prints; `env A=1 program` runs a program.
		return rest.every(
			(word, i) =>
				word.startsWith("-") || word.includes("=") || rest[i - 1] === "-u",
		);
	}
	if (program === "export" || program === "readonly")
		return rest.every((word) => word === "-p");
	if (program === "set") return rest.length === 0;
	if (program === "declare" || program === "typeset")
		return rest.every((word) => word.startsWith("-")) || rest.includes("-p");
	if (program === "compgen") return has(/^-[ev]$/);
	// `ps e` shows each process's environment
	if (program === "ps") return has(/^[auxwf]*e[auxwfe]*$/);
	const all = words.slice(first);
	if (CONTAINERS.has(program)) {
		const last = rest[rest.length - 1];
		if (last === "env" || last === "printenv" || rest.includes("printenv"))
			return true;
	}
	switch (program) {
		case "gh":
			return (
				inOrder(rest, "auth", "token") ||
				inOrder(rest, "auth", "status", /^(?:-t|--show-token)$/)
			);
		case "security":
			return inOrder(rest, /^find-(?:generic|internet)-password$/);
		case "pass":
		case "gopass":
			return inOrder(rest, "show");
		case "op":
			return inOrder(rest, "read") || inOrder(rest, "item", "get");
		case "vault":
			return inOrder(rest, "kv", "get") || rest[0] === "read";
		case "kubectl":
		case "oc":
			return (
				inOrder(rest, "get", /(?:^|,)secrets?(?:$|[,/.])/) ||
				inOrder(rest, "config", "view", "--raw") ||
				inOrder(rest, "kustomize") ||
				// an object written out in full holds what was filled into it
				(inOrder(rest, "get") &&
					has(
						/^(?:-o=?|--output=?)(?:yaml|json|jsonpath|go-template|template)/,
					)) ||
				(inOrder(rest, "get") &&
					has(/^(?:-o|--output)$/) &&
					has(/^(?:yaml|json|jsonpath|go-template|template)/))
			);
		case "docker":
		case "podman":
			return (
				inOrder(all, "inspect") ||
				inOrder(all, "compose", /^(?:config|convert)$/)
			);
		case "docker-compose":
		case "podman-compose":
			return has(/^(?:config|convert)$/);
		case "gcloud":
			return (
				inOrder(rest, "auth", /^print-(?:access|identity)-token$/) ||
				inOrder(rest, "secrets", "versions", "access")
			);
		case "aws":
			return (
				inOrder(rest, "configure", "get") ||
				inOrder(rest, "configure", "export-credentials") ||
				inOrder(rest, "secretsmanager", "get-secret-value") ||
				inOrder(rest, "ssm", /^get-parameters?(?:-by-path)?$/) ||
				inOrder(rest, "sts", /^(?:get-session-token|assume-role)/)
			);
		case "az":
			return (
				inOrder(rest, "account", "get-access-token") ||
				inOrder(rest, "keyvault", "secret", "show")
			);
		case "systemctl":
			return has(/^(?:show-environment|show|cat)$/);
		case "kustomize":
			return inOrder(rest, "build");
		case "helm":
			return inOrder(rest, "template") || inOrder(rest, "get");
		case "terraform":
		case "tofu":
			return has(/^(?:output|show)$/) || inOrder(rest, "state", "show");
		case "pulumi":
			return has(/^--show-secrets$/);
		case "heroku":
			return has(/^config(?::get)?$/);
		case "vercel":
		case "netlify":
			return has(/^env(?::\w+)?$/);
		case "railway":
			return has(/^variables$/);
		case "doppler":
			return has(/^secrets$/);
		case "sops":
			return has(/^(?:-d|--decrypt|decrypt|exec-env|exec-file)$/);
		case "ansible-vault":
			return has(/^(?:view|decrypt)$/);
		case "gpg":
			return has(/^(?:-d|--decrypt|--export-secret-(?:sub)?keys)$/);
		case "age":
			return has(/^(?:-d|--decrypt)$/);
		case "age-keygen":
		case "pwgen":
		case "mkpasswd":
			return true;
		case "openssl":
			return rest[0] === "rand";
		case "wg":
			return has(/^(?:show|showconf|genkey|genpsk)$/);
		case "nmcli":
			return has(/^(?:-s|--show-secrets)$/);
		case "bw":
			return inOrder(rest, "get");
		case "secret-tool":
			return inOrder(rest, "lookup");
		case "keyring":
			return inOrder(rest, "get");
		case "git":
			return inOrder(rest, "config") && has(/^(?:-l|--list|--get-regexp)$/);
		case "npm":
		case "pnpm":
		case "yarn":
			return inOrder(rest, "config", /^(?:list|get|ls)$/);
		default:
			return false;
	}
}

/** A program's own code, given on the line, that reads the environment. */
const INLINE =
	/(?:^|[\s;|&(])(?:node|nodejs|deno|bun|python[0-9.]*|ruby|perl|php)\s[^;|&\n]{0,200}?(?:-[cepr]\b|--eval\b|--print\b|\beval\b)[^\n]{0,400}?(?:process\.env|os\.environ|\$_ENV|\$_SERVER|%ENV|\bENV\b|getenv|phpinfo)/;

/** The two ways a command's words are read: as written (Windows paths), and as a shell takes quotes away. */
const unquotedOf = (command: string) =>
	command.replace(/["']/g, "").replace(/\\(?=[^\\\s])/g, "");

/** Whether this shell command names a file that holds secrets, as written. */
export function namesSecretPath(command: string): boolean {
	const unquoted = unquotedOf(command);
	return namesFile(command) || (unquoted !== command && namesFile(unquoted));
}

/** Whether this shell command prints the environment, a filled-in configuration or a secret by its nature. */
export function printsEnvironment(command: string): boolean {
	return (
		INLINE.test(command) ||
		unquotedOf(command)
			.replace(/^#!.*$/gm, "")
			.split(/[;|\n\r()`{}]|&&|(?<![<>])&|\$\(/)
			.some(printsSecrets)
	);
}

/**
 * Whether the output of this shell command should be dropped whole: it names a file that holds secrets, or it prints
 * secrets by its nature (`env`, `gh auth token`, `docker inspect` …).
 */
export function namesSecretFile(command: string): boolean {
	return namesSecretPath(command) || printsEnvironment(command);
}
