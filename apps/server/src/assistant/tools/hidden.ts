import { posix } from "node:path";
import { isEnvFileName } from "../../files/ops.js";
import { type Keeps, redact, redactFinding } from "../../jobs/redact.js";
import { hideSecretsByLine } from "../../stacks/compose-secrets.js";
import { ToolFailure } from "../registry.js";
import { MASK, maskAssignments } from "./docker.js";

/** The word that says the name holds a secret: a whole word of it, or the end of one. */
const SECRET_WORD =
	/(?:password|passwd|passphrase|secret|token|credentials?|apikey|privatekey|secretkey)$/;
/** Short words that mean it only when they are all of the word (`DB_PASS`, `dbpass`), not part of one (`bypass`). */
const SHORT_WORD =
	/^(?:psk|(?:db|mysql|pg|ftp|smtp|redis|mqtt|rcon|ssh|root|admin|user)?(?:pass|pwd))$/;
/** `api_key`, `privateKey` and their kin. */
const BEFORE_KEY = /^(?:api|private|preshared|encryption|access)$/;

/** Whether a number behind the name is the secret itself (`password=1234`), not a setting about it (`password_max_age=90`). */
const NUMBER_IS_SECRET =
	/(?:password|passwd|passphrase|secret|token|pass|pwd|psk|key|id)\d*$/i;

/** Values that only say whether something is on. */
const SWITCH = /^["']?(?:true|false|yes|no|on|off|null|none)["']?$/i;
/** Plain words behind a colon, as a message says them (`Permission denied`, `files systemd`). */
const PROSE = /^[A-Za-z]+(?:[ \t]+[A-Za-z]+)+(?:[ \t]*\([^()]*\))?[.!]?$/;

function secretName(name: string): boolean {
	// the shell's own: the folder it stands in
	if (name === "PWD") return false;
	const words = name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^a-z]+/)
		.filter(Boolean);
	// `..._FILE` names where the value lies
	if (/^(?:file|path|dir)$/.test(words.at(-1) ?? "")) return false;
	return words.some(
		(word, at) =>
			SECRET_WORD.test(word) ||
			SHORT_WORD.test(word) ||
			(words[at + 1] === "key" && BEFORE_KEY.test(word)),
	);
}

/** Whether what stands behind `name` on this line is a secret, in a text that is read as ordinary text. */
function secretBy(name: string, sign: string, rest: string): boolean {
	if (!secretName(name)) return false;
	const value = rest.replace(/[ \t]+#.*$/, "").trim();
	if (SWITCH.test(value)) return false;
	if (/^\d+$/.test(value) && !NUMBER_IS_SECRET.test(name)) return false;
	// `PASS: test_login` of a test run, and a sentence behind a colon
	if (sign.includes(":") && (name === "PASS" || PROSE.test(value)))
		return false;
	return true;
}

// a name that ends a path (`/etc/passwd: ...`) is a file that a message speaks of
const keeps: Keeps = (name, sign, rest, before) =>
	(before === "/" && sign.includes(":")) || !secretBy(name, sign, rest);

/** A compose or env file, by its name or by what it holds. */
const isSettingsFile = (text: string, path: string | undefined): boolean =>
	/^services:/m.test(text) ||
	(path !== undefined &&
		(isEnvFileName(posix.basename(path)) ||
			/^(?:docker-)?compose(?:\.[\w.-]+)?\.ya?ml$/.test(posix.basename(path))));

/**
 * What was read inside a machine, a container or on the host, with its passwords and keys hidden. It goes through this once,
 * before the model, the store and the card get it: by the name before a value and by shape. A compose or env file is read as
 * `files_read` reads one; in any other text a value is hidden only where it stands, so that messages stay readable.
 */
export function hidden(text: string, path?: string): string {
	if (isSettingsFile(text, path)) return redact(maskAssignments(text));
	const byLine = hideSecretsByLine(text, (name, sign, rest) =>
		secretBy(name, sign ?? "=", rest ?? ""),
	);
	return redactFinding(byLine, keeps).text;
}

/**
 * Refuses a command that holds neod's own mark: written from a text that was read, it would replace the value it stands for.
 */
export function assertNoMark(...parts: (string | undefined)[]): void {
	if (parts.some((part) => part?.includes(MASK)))
		throw new ToolFailure(
			`Not run: the command holds ${MASK}, the word neod puts where it hides a value. Leave the hidden value alone; change only the other lines. To search for the word itself, leave out the brackets.`,
		);
}
