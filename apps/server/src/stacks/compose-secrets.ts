// The passwords a compose file holds by where they stand, for whoever may read the file but not them (the Assistant).
import {
	hideAddress,
	hideDevice,
	hideMountOptions,
	hideUserinfo,
	SECRET_HIDDEN,
	SECRET_KEY_RE,
} from "@neo/shared";
import {
	type Document,
	isAlias,
	isMap,
	isScalar,
	isSeq,
	parseAllDocuments,
	visit,
} from "yaml";
import { hideSecretLines, type SecretName } from "./compose-secret-lines.js";

/** Shorter than this, a value is only found by where it stands: replacing it everywhere would shred the text. */
const MIN_LENGTH = 4;

/** Characters read to replace the values of one text (a fraction of a second). */
const MAX_WORK = 200_000_000;
const TOO_MANY = `${SECRET_HIDDEN} (this file holds too many passwords to show the rest)\n`;

/** The password of `//user:password@` in a word that ends with an "@", and of a `password=` mount option. */
const URL_PASSWORD = /\/\/[^/\s"',:@]*:([^\s"',@]+)@/g;
const OPTION_PASSWORD = /(?<![\w-])(?:password2?|passwd|pass)=([^\s"',@]+)/g;

/** The passwords that stand in the middle of a string. */
function passwordsIn(text: string): string[] {
	const out: string[] = [];
	const add = (part: string, pattern: RegExp) => {
		for (const match of part.matchAll(pattern)) out.push(match[1] as string);
	};
	add(text, OPTION_PASSWORD);
	// looked for up to the last "@" of a word only: without one ahead, every "//" would be read to the end of the text
	for (const word of text.split(/[\s"',]+/))
		if (word.includes("@"))
			add(word.slice(0, word.lastIndexOf("@") + 1), URL_PASSWORD);
	return out;
}

/** `..._FILE` names a path, not a secret. */
const secretName = (key: string): boolean =>
	SECRET_KEY_RE.test(key) && !/_FILE$/i.test(key);

/** An option whose value is a `${NAME}` alone holds no secret. */
const REFERENCE_OPTION = /^[^=]*=\$(?:\{\w+\}|\w+)$/;

/** Mount options as they are shown here: a reference stays, so the file can be saved as it was read. */
function hideOptions(options: string): string {
	const written = options.split(",");
	return hideMountOptions(options)
		.split(",")
		.map((shown, i) =>
			REFERENCE_OPTION.test(written[i] ?? "") ? (written[i] as string) : shown,
		)
		.join(",");
}

/** The values of every document the parser makes something of, errors or not, with the keys they stand under. */
function walkValues(
	text: string,
	see: (value: string, path: string[]) => void,
): void {
	// no warnings: the parser would print the line they are about, password and all. No check for a key written twice:
	// it ends nothing, and both of its values are read.
	const documents = parseAllDocuments(text, {
		merge: true,
		uniqueKeys: false,
		logLevel: "silent",
		// with them every mistake of a broken file is looked up in the whole text
		prettyErrors: false,
	});
	if (!Array.isArray(documents)) return;
	for (const document of documents as Document[]) {
		// where each alias leads, found in one walk: the library's own look-up walks the document once for every alias
		const anchors = new Map<string, unknown>();
		const targets = new Map<unknown, unknown>();
		visit(document, {
			Node: (_key, node) => {
				if (isAlias(node)) targets.set(node, anchors.get(node.source));
				else if (node.anchor) anchors.set(node.anchor, node);
			},
		});
		// a node is read once under each name: an alias may lead back to where it stands
		const seen = new Map<unknown, Set<string>>();
		const walk = (node: unknown, path: string[]): void => {
			const found = isAlias(node) ? targets.get(node) : node;
			if (isScalar(found)) {
				if (typeof found.value === "string" || typeof found.value === "number")
					see(String(found.value), path);
				return;
			}
			if (!isMap(found) && !isSeq(found)) return;
			const under = `${path.at(-1) ?? ""} ${path.includes("logging")}`;
			const names = seen.get(found) ?? new Set<string>();
			if (names.has(under)) return;
			seen.set(found, names.add(under));
			if (isSeq(found)) for (const item of found.items) walk(item, path);
			else
				for (const pair of found.items)
					walk(pair.value, [
						...path,
						isScalar(pair.key) ? String(pair.key.value) : "",
					]);
		};
		walk(document.contents, []);
	}
}

/**
 * The line pass alone, for a text that is no compose file: a value is hidden where it stands, and nothing that was found is
 * looked for elsewhere in the text.
 */
export const hideSecretsByLine = (text: string, secret: SecretName): string =>
	hideSecretLines(text, hideOptions, secret);

/** Passwords that are words of everyday text too: hidden where they stand, not looked for elsewhere in a file. */
const COMMON = new Set(
	"root admin administrator user guest test password passwd secret changeme postgres mysql mariadb redis example default".split(
		" ",
	),
);

/**
 * `text` with the passwords of the compose file replaced: values under a name of a secret, the password of a share or a
 * URL, hidden mount options and the token of a log address. Read from what the parser makes of the file, so the way it is
 * written (flow maps, quotes, aliases) does not matter, and then line by line, so that a file with a mistake in it says
 * no more than a good one. `keys` are names of secrets besides those that sound like one.
 */
export function hideComposeSecrets(
	text: string,
	keys: ReadonlySet<string> = new Set(),
): string {
	const secret = (name: string) => keys.has(name) || secretName(name);
	const found = new Map<string, string>();
	const hide = (value: string, shown = SECRET_HIDDEN) => {
		// a reference is not the secret, and `[redacted]` read as YAML is a list that holds the word, not a password
		if (
			value.length >= MIN_LENGTH &&
			!COMMON.has(value.toLowerCase()) &&
			!value.startsWith("$") &&
			value !== shown &&
			value !== "redacted"
		)
			found.set(value, shown);
	};
	try {
		walkValues(text, (string, path) => {
			const key = path.at(-1) ?? "";
			if (secret(key)) {
				hide(string);
				return;
			}
			// `- NAME=value`
			const assigned = /^([\w.-]+)=([\s\S]*)$/.exec(string);
			if (assigned && secret(assigned[1] as string))
				hide(assigned[2] as string);
			if (key === "o") hide(string, hideOptions(string));
			else if (key === "device") hide(string, hideDevice(string));
			else if (path.includes("logging") && /url|address|endpoint/i.test(key))
				hide(string, hideAddress(string));
			else hide(string, hideUserinfo(string));
			// the password by itself too: a folded or escaped string is not found in the text as it was read
			for (const password of passwordsIn(string)) hide(password);
		});
	} catch {
		// too deep, or nothing the parser can hold: the lines are still read
	}
	// every value is looked for in the whole text: no real compose file comes near this
	if (found.size * text.length > MAX_WORK) return TOO_MANY;
	let out = text;
	for (const [value, shown] of [...found].sort(
		([a], [b]) => b.length - a.length,
	))
		out = out.split(value).join(shown);
	return hideSecretLines(out, hideOptions, secret);
}
