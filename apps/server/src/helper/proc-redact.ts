import {
	PROC_BRIEF_CHARS,
	PROC_COMMAND_CHARS,
	PROC_SUBCOMMAND_PROGRAMS,
} from "@neo/shared";
import { redact } from "../jobs/redact.js";

/**
 * What `proc.top` shows of a process's command line (4.1m, spec 2026-11-07 component 3). The helper reads the bytes as
 * root, so this runs before anything leaves it: a secret that reaches the answer reaches the browser, the audit and any
 * log. It is BEST EFFORT: it knows the usual shapes (a flag that names a secret, `NAME=value` words, credentials in URLs,
 * Authorization headers, well-known token formats), the secret options of some programs and a short list of programs
 * whose arguments are hidden whole. A secret passed as a bare positional argument to a program it does not know is not
 * recognised; `environ` is never read.
 *
 * The process history keeps less of it (`briefCommandLine`): the program and, where it is plain which word that is, its
 * script, or its sub-command when the program is one of `PROC_SUBCOMMAND_PROGRAMS`.
 */

const PLACEHOLDER = "[redacted]";
/** The name (`$0`) neod gives the shell of a deploy hook: its script is a stored text and is not shown. */
export const HOOK_ARGV0 = "neod-hook";
const HIDDEN = "[arguments hidden]";

/** Only so much of a command line is looked at: the patterns run on the helper's one thread. */
const INPUT_CHARS = 1024;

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
	"lftp",
	"sqlplus",
	"wpa_passphrase",
]);
/** MinIO's client, hidden like those above; `mc` is also a file manager and a folder's name, so only as the client. */
const isMinioClient = (name: string, index: number, next: string | undefined) =>
	name === "mc" && (index === 0 || next === "alias" || next === "config");

/** The names (of flags and of `NAME=value` words) whose value is a secret. Deliberately wide: hiding too much is the safe error. */
const SENSITIVE_NAME =
	/(?:pass|pwd|secret|token|credential|auth|bearer|cookie|signature|psk|jwt|api[-_]?key|access[-_]?key|private[-_]?key|encryption[-_]?key|master[-_]?key|(?:^|[-_.])key$)/i;

const FLAG = /^-{1,2}[A-Za-z0-9_.-]+$/;
/** Flags of one program whose next word is a secret (`redis-cli -a pw`, `openssl enc -k pw`, `ldapsearch -w pw`). */
const PROGRAM_SECRET_FLAGS = new Map<string, ReadonlySet<string>>(
	Object.entries({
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
		ipmitool: new Set(["-P"]),
		mosquitto_pub: new Set(["-P"]),
		mosquitto_sub: new Set(["-P"]),
		mosquitto_rr: new Set(["-P"]),
	}),
);
const SNMP_FLAGS = new Set(["-c", "-A", "-X"]);
/** Programs with a `login` that takes `-p <password>`; elsewhere their `-p` is a port. */
const LOGIN_PROGRAMS = new Set([
	"docker",
	"podman",
	"nerdctl",
	"buildah",
	"skopeo",
	"helm",
	"oras",
	"crane",
]);
const LOGIN_FLAGS = new Set(["-p"]);
const REDIS = new Set(["redis-cli", "valkey-cli"]);
/** The programs above whose short option may have its value stuck to it (`-Psecret`). */
const STUCK_PROGRAMS =
	/^(?:snmp|mosquitto_|ldap|ipmitool$|zip$|unzip$|sqlcmd$)/;

const isKnown = (name: string): boolean =>
	PROGRAM_SECRET_FLAGS.has(name) ||
	LOGIN_PROGRAMS.has(name) ||
	REDIS.has(name) ||
	STUCK_PROGRAMS.test(name) ||
	name.includes("freerdp") ||
	name === "rar" ||
	name === "unrar";

/** The options of `program` whose next word is a secret, after the words `before`. */
function secretFlags(
	program: string,
	before: readonly string[],
): ReadonlySet<string> | undefined {
	if (program.startsWith("snmp")) return SNMP_FLAGS;
	if (LOGIN_PROGRAMS.has(program))
		return before.includes("login") ? LOGIN_FLAGS : undefined;
	return PROGRAM_SECRET_FLAGS.get(program);
}

/** A JSON member whose name hints at a secret: `"pass": "x"`. */
const JSON_SECRET =
	/("[\w.-]{0,40}(?:pass|pwd|secret|token|auth|key|psk|jwt)[\w.-]{0,40}"\s*:\s*)"[^"]*"/gi;
/** `--user`, `-u` and friends take `name:password` (curl) or `name%password` (Samba); only that shape is cut. */
const USER_FLAGS = new Set(["-u", "--user", "--proxy-user", "-U"]);
/** OpenSSL style single-dash flags that start with `-p` and take a secret as the next word. */
const SINGLE_DASH_SECRET_FLAGS = new Set([
	"-pass",
	"-passin",
	"-passout",
	"-password",
	"-passwd",
	"-psk",
]);
/** A word whose next one is a secret: `nmcli ... password x`, `wifi-sec.psk x`. */
const SECRET_WORD = /(?:^|\.)(?:password|psk)$/i;
/** Programs whose single-dash words are long options (`-proto`, `-port`), not `-p<password>`. */
const LONG_SINGLE_DASH = new Set(["docker-proxy"]);

const TOKEN_SHAPES =
	/(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
/** `?access_token=x&a=1`: the value of a query or matrix parameter whose name hints at a secret. */
const QUERY_SECRET =
	/([?&;][\w.-]{0,40}(?:token|key|secret|pass(?:word)?|sig(?:nature)?|auth|credential|psk|jwt)[\w.-]{0,40}=)[^&\s"']*/gi;
/** A flag that names a secret followed by its value in a command line that is one string (a program that rewrote its title). */
const FLAG_THEN_VALUE =
	/(^|\s)(--?[\w.-]{0,40}(?:pass|pwd|secret|token|credential|auth|psk|jwt)[\w.-]{0,40})(\s+|=)(?!-)\S+/gi;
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

/** `NAME=value` with the value hidden; a name alone takes its value from the environment and stays. */
function hideArgument(word: string): string {
	const at = word.indexOf("=");
	return at < 0 ? word : `${word.slice(0, at + 1)}${PLACEHOLDER}`;
}

/** Headers whose value is a secret, as one word: `Authorization: Bearer x`, `Cookie: sid=x; a=b`, `X-Plex-Token:x`. */
const SECRET_HEADER =
	/^\s*((?:proxy-)?authorization|(?:set-)?cookie|x-[\w-]{0,60}?(?:token|secret|key|auth)[\w-]{0,40})\s*:/i;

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

/** A header given to `-H` whose name hints at a secret, with any name. */
function secretHeader(word: string, before: string | undefined): boolean {
	if (SECRET_HEADER.test(word)) return true;
	const name = /^([\w-]{1,80}):/.exec(word)?.[1];
	return (
		name !== undefined &&
		(before === "-H" || before === "--header") &&
		sensitive(name)
	);
}

/**
 * The words of one command (or of one argument that held a whole command, as `sh -c "..."` and a rewritten process title
 * do) after the per-word rules: a flag's secret value, `NAME=value`, `-p<password>`, `user:password`, secret headers, and
 * the arguments of a program that is hidden whole wherever it appears (`env sshpass -p x`).
 */
function redactWords(words: string[], program: string): string[] {
	const out: string[] = [];
	// the program whose options these are: one behind `sudo`, `env` and the like brings its own
	let current = program;
	// The previous word was a flag whose value is a secret (or `name:password`); `rest`: everything that follows is.
	let next: "secret" | "userpass" | "rest" | "argument" | null = null;
	for (const [index, word] of words.entries()) {
		if (next === "rest") {
			out.push(PLACEHOLDER);
			continue;
		}
		if (next === "argument") {
			out.push(hideArgument(word));
			next = null;
			continue;
		}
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
		// a build argument is a stored value of an image project: hidden whatever its name
		if (word === "--build-arg") {
			out.push(word);
			next = "argument";
			continue;
		}
		if (word.startsWith("--build-arg=")) {
			out.push(
				`--build-arg=${hideArgument(word.slice("--build-arg=".length))}`,
			);
			continue;
		}
		if (!word.startsWith("-") && !/\s/.test(word)) {
			const name = baseName(word);
			if (
				HIDDEN_ARGUMENTS.has(name) ||
				isMinioClient(name, index, words[index + 1])
			) {
				out.push(word);
				if (index < words.length - 1) out.push(HIDDEN);
				break;
			}
			if (isKnown(name)) current = name;
		}
		if (secretHeader(word, words[index - 1])) {
			out.push(`${word.slice(0, word.indexOf(":") + 1)} ${PLACEHOLDER}`);
			// a name of its own: its value is the next word
			if (word.endsWith(":")) next = "secret";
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
		const own = secretFlags(current, words.slice(0, index));
		if (SINGLE_DASH_SECRET_FLAGS.has(word) || own?.has(word)) {
			out.push(word);
			next = "secret";
			continue;
		}
		// the value stuck to the option: `-Psecret`
		if (
			word.length > 2 &&
			STUCK_PROGRAMS.test(current) &&
			own?.has(word.slice(0, 2))
		) {
			out.push(`${word.slice(0, 2)}${PLACEHOLDER}`);
			continue;
		}
		if ((current === "rar" || current === "unrar") && /^-hp./.test(word)) {
			out.push(`-hp${PLACEHOLDER}`);
			continue;
		}
		// freerdp's `/p:secret`, also inside `/gateway:...,p:secret`
		if (current.includes("freerdp") && word.startsWith("/")) {
			out.push(
				word.replace(
					/^(\/(?:p|gp|pth|password):|\/.*?,p:).+/i,
					`$1${PLACEHOLDER}`,
				),
			);
			continue;
		}
		if (REDIS.has(current) && /^auth$/i.test(word)) {
			out.push(word);
			// `AUTH password` and `AUTH user password`
			next = "rest";
			continue;
		}
		if (word === "AUTH" || SECRET_WORD.test(word)) {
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
 * The arguments that are looked at: without controls and direction marks (they must not split `--pass<newline>word=x`
 * into something the rules miss), the first `INPUT_CHARS` of them. The word the cut falls into keeps its beginning when
 * that is where the answer shows it anyway, and goes when it is far behind: half a secret has no known shape.
 */
function inputOf(args: readonly string[]): { args: string[]; cut: boolean } {
	const kept: string[] = [];
	let used = 0;
	for (const raw of args) {
		const arg = raw.replace(UNSAFE, "");
		const left = INPUT_CHARS - used;
		if (arg.length <= left) {
			kept.push(arg);
			used += arg.length + 1;
			continue;
		}
		const piece = arg.slice(0, Math.max(0, left));
		// -1: the argument is one word
		const space = piece.search(/\s\S*$/);
		if (used + space + 1 < PROC_COMMAND_CHARS) kept.push(piece);
		else if (space > 0) kept.push(piece.slice(0, space));
		return { args: kept, cut: true };
	}
	return { args: kept, cut: false };
}

/**
 * The command line of a process as shown: redacted, cleaned and cut to 200 characters. `args` are the NUL-separated
 * arguments, already decoded; an empty list gives an empty string (the caller shows the kernel name instead).
 */
export function redactCommandLine(
	args: string[],
	max = PROC_COMMAND_CHARS,
	/** The line was longer than what was read of it. */
	cut = false,
): string {
	// a deploy hook (`stacks/hooks.ts`): read on the arguments as they are, before a long script cuts the mark off
	const marked =
		args.length === 5 && args[2] === "-c" && args[4] === HOOK_ARGV0;
	// the mark stands behind the script: when the read ended before it, a shell started that way may be a hook
	const unread =
		cut && args[0] === "/bin/sh" && args[1] === "-e" && args[2] === "-c";
	const input = inputOf(
		marked || unread
			? [...args.slice(0, 3), PLACEHOLDER, ...(marked ? [HOOK_ARGV0] : [])]
			: args,
	);
	if (input.args.length === 0) return "";
	const words = redactWords(input.args, baseName(input.args[0] ?? ""));
	const text = redactText(words.join(" "));
	return cleanText(input.cut ? `${text} …` : text, max);
}

/** Programs whose first argument is an address, which can hold a token in its path. */
const ADDRESS_PROGRAMS = /^(?:curl|wget|http|https|xh)$|freerdp/;

/** Programs that run another one: which of the words behind them is whose is not known. */
const WRAPPERS =
	/^(?:sudo|doas|su|runuser|setpriv|gosu|su-exec|s6-setuidgid|setuidgid|chpst|env|envdir|nice|ionice|chrt|taskset|timeout|time|nohup|setsid|stdbuf|xargs|watch|flock|unshare|nsenter|chroot|strace|ltrace|systemd-run|tini|tini-static|dumb-init|docker-init|catatonit|busybox)$/;

/**
 * A word that reads as a sub-command: `backup`, `add-authtoken`. A password can look the same (`maple-river-stone`), so
 * it is kept only after a program of `PROC_SUBCOMMAND_PROGRAMS`.
 */
const SUBCOMMAND = /^(?=.{1,20}$)[a-z]+(?:-[a-z]+)*$/;
/** A script, by the ending of its name. */
const SCRIPT = /^[\w./+-]+\.(?:py|js|mjs|cjs|ts|sh|pl|rb|php|lua|jar)$/;

/**
 * Where the program's first plain argument stands; null when another word could be meant. An option without `=` before
 * it may take the next word as its value, or none, so that the word after that one is a later argument: then none is
 * taken. In a command line that is one string (`title`) it is not known where a value ends, so any option does that.
 */
function firstArgument(
	words: readonly string[],
	title: boolean,
): number | null {
	for (let i = 1; i < words.length; i += 1) {
		const word = words[i] as string;
		if (word === "--") return i + 1 < words.length ? i + 1 : null;
		if (!word.startsWith("-")) return i;
		if (title || !word.includes("=")) return null;
	}
	return null;
}

/**
 * What the process history keeps of a command line, in at most 80 characters: the program, and its first argument when
 * that is a script, or a plain word after a program known to take sub-commands. The program alone in every case of
 * doubt: an option stands before the argument, the program runs another one, the argument is anything else (a word after
 * an unknown program, an address, a path without a script's ending), or the masking changes or hides it.
 */
export function briefCommandLine(
	args: string[],
	max = PROC_BRIEF_CHARS,
): string {
	const input = inputOf(args).args;
	// a program that rewrote its title has one string for all of it, at times with more behind it
	const title = input.length === 1 || /\s/.test(input[0] ?? "");
	const words = title
		? (input[0] ?? "").split(/\s+/).filter((w) => w !== "")
		: input;
	if (words[0] === undefined) return "";
	const program = baseName(words[0]);
	const masked = redactWords(words, program);
	const name = baseName(redactText(masked[0] ?? ""));
	const at =
		(title && input.length > 1) || WRAPPERS.test(program)
			? null
			: firstArgument(words, title);
	const arg = at === null ? undefined : words[at];
	const kept =
		at !== null &&
		arg !== undefined &&
		(SCRIPT.test(arg) ||
			(PROC_SUBCOMMAND_PROGRAMS.has(program) && SUBCOMMAND.test(arg))) &&
		!ADDRESS_PROGRAMS.test(program) &&
		masked[at] === arg &&
		redactText(arg) === arg;
	return cleanText(kept ? `${name} ${arg}` : name, max);
}
