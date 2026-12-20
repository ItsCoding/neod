import { PROC_COMMAND_CHARS } from "@neo/shared";
import { redact } from "../jobs/redact.js";

/**
 * What `proc.top` shows of a process's command line (4.1m, spec 2026-11-07 component 3). The helper reads the bytes as
 * root, so this runs before anything leaves it: a secret that reaches the answer reaches the browser, the audit and any
 * log. It is BEST EFFORT: it knows the usual shapes (a flag that names a secret, `NAME=value` words, credentials in URLs,
 * Authorization headers, well-known token formats) and a short list of programs whose arguments are hidden whole. A
 * secret passed as a bare positional argument to a program it does not know is not recognised; `environ` is never read.
 */

const PLACEHOLDER = "[redacted]";

/** Programs whose arguments are mostly secrets (or whose point is to take one): only the program is shown. */
const HIDDEN_ARGUMENTS = new Set([
	"sshpass",
	"chpasswd",
	"passwd",
	"htpasswd",
	"smbpasswd",
	"mount.cifs",
	"ldappasswd",
	"mysqladmin",
]);

/** The names (of flags and of `NAME=value` words) whose value is a secret. Deliberately wide: hiding too much is the safe error. */
const SENSITIVE_NAME =
	/(?:pass|pwd|secret|token|credential|auth|bearer|cookie|signature|api[-_]?key|access[-_]?key|private[-_]?key|encryption[-_]?key|master[-_]?key|(?:^|[-_.])key$)/i;

const FLAG = /^-{1,2}[A-Za-z0-9_.-]+$/;
/** Flags of one program whose next word is a secret (`redis-cli -a pw`, `openssl enc -k pw`, `ldapsearch -w pw`). */
const PROGRAM_SECRET_FLAGS: Record<string, Set<string>> = {
	"redis-cli": new Set(["-a"]),
	curl: new Set(["-b"]),
	openssl: new Set(["-k"]),
	ldapsearch: new Set(["-w"]),
	ldapadd: new Set(["-w"]),
	ldapmodify: new Set(["-w"]),
	ldapdelete: new Set(["-w"]),
	ldapwhoami: new Set(["-w"]),
	ldapcompare: new Set(["-w"]),
	mongo: new Set(["-p"]),
	mongosh: new Set(["-p"]),
	mongodump: new Set(["-p"]),
	mongorestore: new Set(["-p"]),
	sqlcmd: new Set(["-P"]),
	zip: new Set(["-P"]),
	unzip: new Set(["-P"]),
};
/** A JSON member whose name hints at a secret: `"pass": "x"`. */
const JSON_SECRET =
	/("[\w.-]{0,40}(?:pass|pwd|secret|token|auth|key)[\w.-]{0,40}"\s*:\s*)"[^"]*"/gi;
/** `--user`, `-u` and friends take `name:password` (curl) or `name%password` (Samba); only that shape is cut. */
const USER_FLAGS = new Set(["-u", "--user", "--proxy-user", "-U"]);
/** OpenSSL style single-dash flags that start with `-p` and take a secret as the next word. */
const SINGLE_DASH_SECRET_FLAGS = new Set([
	"-pass",
	"-passin",
	"-passout",
	"-password",
]);
/** Programs whose single-dash words are long options (`-proto`, `-port`), not `-p<password>`. */
const LONG_SINGLE_DASH = new Set(["docker-proxy"]);

const TOKEN_SHAPES =
	/(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
/** `?access_token=x&a=1`: the value of a query or matrix parameter whose name hints at a secret. */
const QUERY_SECRET =
	/([?&;][\w.-]{0,40}(?:token|key|secret|pass(?:word)?|sig(?:nature)?|auth|credential)[\w.-]{0,40}=)[^&\s"']*/gi;
/** A flag that names a secret followed by its value in a command line that is one string (a program that rewrote its title). */
const FLAG_THEN_VALUE =
	/(^|\s)(--?[\w.-]{0,40}(?:pass|pwd|secret|token|credential|auth)[\w.-]{0,40})(\s+|=)(?!-)\S+/gi;
/** `--user=name:password`. */
const USER_EQUALS = /(--(?:proxy-)?user=[^:%\s]{1,64}[:%])\S+/gi;

// C0 and C1 controls, line and paragraph separators, zero-width and direction-changing characters (a name must not be
// able to reorder what is shown next to it), the byte order mark.
const UNSAFE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/**
 * Text that is safe to show in a monospace row: no controls or direction marks, invalid UTF-8 (already U+FFFD from the
 * decoder) as a question mark, runs of white space as one space, at most `max` UTF-16 units with an ellipsis when cut.
 */
export function cleanText(text: string, max: number): string {
	const flat = text
		.replace(UNSAFE, " ")
		.replace(/�/g, "?")
		.replace(/\s+/g, " ")
		.trim();
	if (flat.length <= max) return flat;
	let cut = flat.slice(0, max - 1);
	// Never end on half of a surrogate pair.
	const last = cut.charCodeAt(cut.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
	return `${cut}…`;
}

function baseName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

const sensitive = (name: string): boolean => SENSITIVE_NAME.test(name);

/** The name in front of an `=`: at the start of the word or right after another `=` or a `,` (`--env=A_PASS=x`, `user=u,password=p`). */
const NAME_BEFORE_EQUALS = /(?<=^|[=,])[A-Za-z0-9_.-]{1,64}(?==)/g;

/** The word with everything after the first `name=` whose name hints at a secret hidden; null when no name does. */
function redactAssignment(word: string): string | null {
	for (const m of word.matchAll(NAME_BEFORE_EQUALS))
		if (sensitive(m[0]))
			return `${word.slice(0, m.index + m[0].length + 1)}${PLACEHOLDER}`;
	return null;
}

/** Headers whose value is a secret, as one word: `Authorization: Bearer x`, `Cookie: sid=x; a=b`. */
const SECRET_HEADER =
	/^\s*((?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-auth-token|x-csrf-token)\s*:/i;

/** A flag that looks like a flag (a following word that is one means the flag had no value). */
const LOOKS_LIKE_FLAG = /^(?:--[A-Za-z][\w-]*(?:=|$)|-[A-Za-z]$)/;

/** First of `:` and `%` (curl's `user:password`, Samba's `user%password`) in a word, or -1. */
function userPassSeparator(word: string): number {
	const colon = word.indexOf(":");
	const percent = word.indexOf("%");
	if (colon < 0) return percent;
	if (percent < 0) return colon;
	return Math.min(colon, percent);
}

/**
 * The words of one command (or of one argument that held a whole command, as `sh -c "..."` and a rewritten process title
 * do) after the per-word rules: a flag's secret value, `NAME=value`, `-p<password>`, `user:password`, secret headers, and
 * the arguments of a program that is hidden whole wherever it appears (`env sshpass -p x`).
 */
function redactWords(words: string[], program: string): string[] {
	const out: string[] = [];
	const own = PROGRAM_SECRET_FLAGS[program];
	// The previous word was a flag whose value is a secret (or `name:password`).
	let next: "secret" | "userpass" | null = null;
	for (const [index, word] of words.entries()) {
		if (next && !LOOKS_LIKE_FLAG.test(word)) {
			// The value of the flag before it, even when it holds spaces.
			const at = next === "userpass" ? userPassSeparator(word) : -1;
			out.push(
				next === "secret"
					? PLACEHOLDER
					: at > 0
						? `${word.slice(0, at + 1)}${PLACEHOLDER}`
						: word,
			);
			next = null;
			continue;
		}
		next = null;
		if (HIDDEN_ARGUMENTS.has(baseName(word)) && !/\s/.test(word)) {
			out.push(word);
			if (index < words.length - 1) out.push("[arguments hidden]");
			break;
		}
		if (SECRET_HEADER.test(word)) {
			out.push(`${word.slice(0, word.indexOf(":") + 1)} ${PLACEHOLDER}`);
			continue;
		}
		// A word that holds a whole command (`sh -c "mysqladmin ping -pS3cret"`): its own words get the same rules.
		if (/\s/.test(word)) {
			const inner = word.split(/\s+/).filter((w) => w !== "");
			if (inner.length > 1) {
				out.push(redactWords(inner, baseName(inner[0] ?? "")).join(" "));
				continue;
			}
		}
		const assigned = redactAssignment(word);
		if (assigned !== null) {
			out.push(assigned);
			continue;
		}
		if (USER_FLAGS.has(word)) {
			out.push(word);
			next = "userpass";
			continue;
		}
		// curl's stuck form: `-uadmin:password`.
		const stuck = /^(-[uU])([^:%\s][^:%]*)[:%].+$/.exec(word);
		if (stuck) {
			out.push(`${stuck[1]}${stuck[2]}:${PLACEHOLDER}`);
			continue;
		}
		if (SINGLE_DASH_SECRET_FLAGS.has(word) || own?.has(word)) {
			out.push(word);
			next = "secret";
			continue;
		}
		// `-psecret` (mysql): a single dash, a `p`, and a value stuck to it. Before the generic rule, which would take
		// `-psecret` for a flag that names a secret and hide the word after it.
		if (!LONG_SINGLE_DASH.has(program) && /^-p[^\s-]/.test(word)) {
			out.push(`-p${PLACEHOLDER}`);
			continue;
		}
		if (FLAG.test(word) && sensitive(word)) {
			out.push(word);
			next = "secret";
			continue;
		}
		out.push(word);
	}
	return out;
}

/** The text-level patterns, which also catch what sits inside a word or in a command line that is one string. */
function redactText(text: string): string {
	return redact(
		text
			.replace(TOKEN_SHAPES, PLACEHOLDER)
			.replace(QUERY_SECRET, `$1${PLACEHOLDER}`)
			.replace(JSON_SECRET, `$1"${PLACEHOLDER}"`)
			.replace(USER_EQUALS, `$1${PLACEHOLDER}`)
			.replace(FLAG_THEN_VALUE, `$1$2$3${PLACEHOLDER}`),
	);
}

/**
 * The command line of a process as shown: redacted, cleaned and cut to 200 characters. `args` are the NUL-separated
 * arguments, already decoded; an empty list gives an empty string (the caller shows the kernel name instead).
 */
export function redactCommandLine(
	args: string[],
	max = PROC_COMMAND_CHARS,
): string {
	if (args.length === 0) return "";
	// Controls and direction marks go first: they must not split `--pass<newline>word=x` into something the rules miss.
	const clean = args.map((a) => a.replace(UNSAFE, ""));
	const words = redactWords(clean, baseName(clean[0] ?? ""));
	return cleanText(redactText(words.join(" ")), max);
}
