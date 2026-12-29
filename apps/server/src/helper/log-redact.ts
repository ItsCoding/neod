import { removeSecrets } from "@neo/shared";
import { redact } from "../jobs/redact.js";
import { redactCommandLine } from "./proc-redact.js";

// What a log is made of when it leaves the root side: the system's log (journal.ts) and the end of an apt log. Other programs write
// these lines, and so can anybody who gets one of them to log something (a user name at ssh, an address of a web server). So a text
// is first freed of what could move the cursor or the reading direction, then everything that looks like a secret goes, and only then
// is it cut to length: a cut before that could leave half of a secret that no pattern knows any more.

/** What stands where a secret was. */
export const HIDDEN = "[hidden]";
const MARK = "[redacted]";
const ANY_MARK =
	/\[(?:redacted|arguments hidden|hidden)\]|\[secret removed: [^\]\n]{1,40}\]/g;

// ---- control characters ----

const ESC = "\\u001b";
/** The sequences of a terminal: colours, titles, links; the last one is any other two-character one. */
const TERMINAL = new RegExp(
	`(?:${ESC}\\[|\\u009b)[0-?]{0,64}[ -/]{0,8}[@-~]?|${ESC}[\\]PX^_][^\\u0007\\u001b\\u009c\\n]{0,4096}(?:\\u0007|${ESC}\\\\|\\u009c)?|${ESC}[ -/]{0,4}[0-~]?`,
	"g",
);
/** Not seen, or they turn the reading direction round: gone without a trace, so that they do not split a word for the patterns. */
const UNSEEN =
	// biome-ignore lint/suspicious/noMisleadingCharacterClass: each of them is meant alone
	/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffc]|\udb40[\udc00-\udfff]/g;
const LINE_ENDS =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/\r\n?|[\u0085\u2028\u2029\u000b\u000c]/g;
const CONTROLS =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/[\u0000-\u0009\u000e-\u001f\u007f-\u009f]/g;
const HALF_CHARACTER =
	/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** The text without anything a terminal or a page would obey. Its lines stay lines. */
export function plainText(text: string): string {
	return text
		.replace(TERMINAL, "")
		.replace(UNSEEN, "")
		.replace(LINE_ENDS, "\n")
		.replace(CONTROLS, " ")
		.replace(HALF_CHARACTER, "\ufffd");
}

// ---- command lines ----

const COMMAND_CHARS = 2000;
const command = (line: string): string =>
	redactCommandLine(line.split(/\s+/).filter(Boolean), COMMAND_CHARS);

const COMMANDS: readonly [RegExp, (...parts: string[]) => string][] = [
	// sudo with an environment for the command: names and values of the caller's own
	[/(\bENV=)[^\n]*?( ; COMMAND=)/g, (_, a, b) => `${a}${MARK}${b}`],
	// sudo and pkexec
	[/(\bCOMMAND=)([^\n]+)/g, (_, a, line) => `${a}${command(line as string)}`],
	// the end of a command that sudo spread over several lines: which option its first word belongs to stands in the line before
	[/(\(command continued\) ?)[^\n]+/g, (_, a) => `${a}${MARK}`],
	// cron
	[
		/(\(\S{1,64}\) CMD \()([^\n]+)(\))/g,
		(_, a, line, b) => `${a}${command(line as string)}${b}`,
	],
	// systemd names a unit of systemd-run after its command
	[
		/(\[systemd-run\] )([^\n]+)/g,
		(_, a, line) => `${a}${command(line as string)}`,
	],
	[
		/(^(?:Start(?:ed|ing)|Stopp(?:ed|ing)|Finished|Failed to start) (?:\S{1,256} - )?)(\/[^\n]+)/gm,
		(_, a, line) => `${a}${command(line as string)}`,
	],
	// the audit log of the kernel: a command line in hex, and one argument after the other
	[/(\bproctitle=)(?:"[^"\n]*"|[0-9A-Fa-f]{2,})/g, (_, a) => `${a}${MARK}`],
	[
		/(\bEXECVE\b)([^\n]+)/g,
		(_, a, rest) =>
			`${a}${(rest as string).replace(
				/(\ba[1-9]\d{0,5}(?:\[\d{1,5}\])?=)(?:"[^"]*"|[0-9A-Fa-f]+)/g,
				(_all, name: string) => `${name}${MARK}`,
			)}`,
	],
];

// ---- what neod and its neighbours write ----

const after = (source: string, value: string, flags = "g") =>
	new RegExp(`(${source})(?!\\[(?:hidden|redacted)\\])${value}`, flags);
/** To the end of an address. */
const REST = String.raw`[^\s"'<>\\)\]]+`;

/** The first group stays, what follows goes. */
const VALUES: readonly RegExp[] = [
	// links that are the key themselves
	after(String.raw`\/api\/boxes\/setup\/`, REST),
	after(String.raw`\bneo-setup\.sh["']?[ \t]+["']?`, REST),
	after(String.raw`\/memory\/connect\/`, String.raw`(?!cli\b)${REST}`),
	after(String.raw`\/api\/(?:backups\/download|memory\/export)\/`, REST),
	after(
		String.raw`(?<![\w.-])\/[lr]\/|(?<=[\w-])\/[lr]\/`,
		String.raw`[\w-]{12,}`,
	),
	after(String.raw`\/invite\/?[#?]`, REST),
	after(String.raw`\blogin\.tailscale\.com\/(?:a|login|admin\/invite)\/`, REST),
	after(
		String.raw`https:\/\/(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[\w-]{1,63}\.){1,4}push\.apple\.com|(?:[\w-]{1,63}\.){1,4}notify\.windows\.com)\/`,
		REST,
	),
	after(String.raw`\botpauth:\/\/`, REST),
	// values in an address, whose names alone would say nothing in a sentence
	after(
		"[?&#;](?:code|state|ticket|nonce|invite|otp|sig|signature|session|sid|key)=",
		String.raw`[^\s&"'<>;\\)\]]+`,
		"gi",
	),
	// a mail server's client, and a key given to `wg` as plain words
	after(
		String.raw`\bAUTH[ \t]+(?:PLAIN|LOGIN|XOAUTH2|OAUTHBEARER)[ \t]+`,
		String.raw`[A-Za-z0-9+/=_-]{4,}`,
		"gi",
	),
	after(
		String.raw`\b(?:private|preshared)-key[ \t]+`,
		String.raw`[A-Za-z0-9+/]{40,}={0,2}`,
	),
	// cookies: the header with all of them, and neod's own by their names
	after(
		String.raw`\b(?:Set-)?Cookie["']?[ \t]*:[ \t]*`,
		String.raw`[^\n]+`,
		"gi",
	),
	after(
		String.raw`(?:__(?:Host|Secure)-[\w-]{1,64}|\bneo_(?:session|device))=`,
		String.raw`[^\s;,"']+`,
	),
];

/** Known by their shape alone. */
const SHAPES: readonly RegExp[] = [
	/\btskey-[A-Za-z0-9-]{8,}/g,
	/\bneo_[A-Za-z0-9_-]{24,}/g,
	// a tunnel's token is one long piece of JSON in base64
	/\beyJ[A-Za-z0-9+/_.-]{60,}={0,2}/g,
	// a recovery key: eight groups of seven, or enough of them to be the most of one
	/(?<![A-Za-z0-9-])(?:[A-Z2-7]{7}[- ]){3,}[A-Z2-7]{1,7}(?![A-Za-z0-9])/g,
	/(?<![A-Za-z0-9-])(?:[a-z2-7]{7}-){3,}[a-z2-7]{1,7}(?![A-Za-z0-9])/g,
	/(?<![A-Za-z0-9-])(?=[a-z ]{0,64}[2-7])(?:[a-z2-7]{7} ){4,}[a-z2-7]{1,7}(?![A-Za-z0-9])/g,
	/(?<![A-Za-z0-9])[A-Z2-7]{56}(?![A-Za-z0-9])/g,
];

const countMarks = (text: string): number => text.split(HIDDEN).length - 1;

/** The text with a mark for everything that looks like a secret, and how many marks are in it. Lines stay lines. */
export function hideSecrets(text: string): { text: string; hidden: number } {
	let out = text;
	for (const [pattern, by] of COMMANDS) out = out.replace(pattern, by);
	for (const pattern of VALUES)
		out = out.replace(pattern, (_, before: string) => `${before}${MARK}`);
	for (const pattern of SHAPES) out = out.replace(pattern, MARK);
	out = removeSecrets(redact(out)).text.replace(ANY_MARK, HIDDEN);
	return { text: out, hidden: countMarks(out) };
}

// ---- a private key that is spread over several entries ----

const KEY_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
/** A full line of a key file, with or without something in front. */
const KEY_LINE = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{60,76}={0,2}\s*$/;
const HEX_ONLY = /(?<![A-Za-z0-9+/])(?:[0-9a-f]{60,}|[0-9A-F]{60,})\s*$/;
/** The short last line of one, or a header line inside it. */
const KEY_REST =
	/^\s*(?:[A-Za-z0-9+/]{1,76}={0,2}|[A-Za-z-]{1,30}: [^\n]{0,200}|)\s*$/;

/** One word of base64 on a line of its own: the end of a key, or just a word. Only what stands before it tells. */
export const looksLikeKeyRest = (text: string): boolean =>
	/^[ \t]*[A-Za-z0-9+/]{1,76}={0,2}[ \t]*$/m.test(text);

/**
 * A program that prints a key file writes one entry per line, and a page can begin in the middle of it. This follows each program's
 * entries, oldest first, and takes the lines of a key out: from its header on, and also lines that only look like the body of one.
 */
export class KeysAcrossEntries {
	#inKey = new Set<string>();
	#seen = new Set<string>();
	#cutOff: boolean;

	/** `cutOff`: the first entries of each program may be the rest of a key whose beginning was not read. */
	constructor(cutOff = false) {
		this.#cutOff = cutOff;
	}

	/** `text` as `plainText` left it, from the program named by `stream`. */
	next(stream: string, text: string): string {
		const out: string[] = [];
		if (this.#cutOff && !this.#seen.has(stream)) {
			this.#seen.add(stream);
			if (looksLikeKeyRest(text)) this.#inKey.add(stream);
		}
		for (const line of text.split("\n")) {
			if (!this.#hides(stream, line)) out.push(line);
			else if (out.at(-1) !== MARK) out.push(MARK);
		}
		return out.join("\n");
	}

	#hides(stream: string, line: string): boolean {
		const inside = this.#inKey.has(stream);
		const begins = KEY_BEGIN.exec(line);
		if (begins) {
			const end = KEY_END.exec(line);
			// the whole key on one line is for the patterns of a text
			if (end && end.index > begins.index) return false;
			this.#inKey.add(stream);
			return true;
		}
		if (KEY_END.test(line)) {
			this.#inKey.delete(stream);
			return inside;
		}
		if (KEY_LINE.test(line) && (inside || !HEX_ONLY.test(line))) {
			this.#inKey.add(stream);
			return true;
		}
		if (!inside) return false;
		if (KEY_REST.test(line)) return true;
		this.#inKey.delete(stream);
		return false;
	}
}
