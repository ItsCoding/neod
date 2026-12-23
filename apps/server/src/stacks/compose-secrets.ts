// The passwords a compose file holds by where they stand, for whoever may read the file but not them (the Assistant).
import {
	hideAddress,
	hideMountOptions,
	hideUserinfo,
	SECRET_HIDDEN,
	SECRET_KEY_RE,
} from "@neo/shared";
import { parse as parseYaml } from "yaml";

/** Shorter than this, a value is only found by where it stands: replacing it everywhere would shred the text. */
const MIN_LENGTH = 4;

/** The password of `//user:password@` and of a `password=` mount option. */
const PASSWORD_IN_STRING =
	/(?:\/\/[^/\s"',:@]*:(?=[^\s"',]*@)|(?<![\w-])(?:password2?|passwd|pass)=)([^\s"',@]+)/g;

/** `..._FILE` names a path, not a secret. */
const secretName = (key: string): boolean =>
	SECRET_KEY_RE.test(key) && !/_FILE$/i.test(key);

/**
 * `text` with the passwords of the compose file replaced: values under a name of a secret, the password of a share or a
 * URL, hidden mount options and the token of a log address. Read from the parsed file, so the way it is written (flow
 * maps, quotes) does not matter. A file that is no YAML is returned as it is.
 */
export function hideComposeSecrets(text: string): string {
	let file: unknown;
	try {
		// no warnings: the parser would print the line they are about, password and all
		file = parseYaml(text, { merge: true, logLevel: "error" });
	} catch {
		return text;
	}
	const found = new Map<string, string>();
	const hide = (value: string, shown = SECRET_HIDDEN) => {
		// a reference is not the secret
		if (value.length >= MIN_LENGTH && !value.startsWith("$") && value !== shown)
			found.set(value, shown);
	};
	const seen = new Set<object>();
	const walk = (value: unknown, path: string[]): void => {
		const key = path.at(-1) ?? "";
		if (typeof value === "string" || typeof value === "number") {
			const string = String(value);
			if (secretName(key)) {
				hide(string);
				return;
			}
			// `- NAME=value`
			const assigned = /^([\w.-]+)=([\s\S]*)$/.exec(string);
			if (assigned && secretName(assigned[1] as string))
				hide(assigned[2] as string);
			if (key === "o") hide(string, hideMountOptions(string));
			else if (path.includes("logging") && /url|address|endpoint/i.test(key))
				hide(string, hideAddress(string));
			else hide(string, hideUserinfo(string));
			// the password by itself too: a folded or escaped string is not found in the text as it was read
			for (const [, password] of string.matchAll(PASSWORD_IN_STRING))
				hide(password as string);
			return;
		}
		if (typeof value !== "object" || value === null || seen.has(value)) return;
		seen.add(value);
		for (const [name, inner] of Object.entries(value))
			walk(inner, Array.isArray(value) ? path : [...path, name]);
	};
	walk(file, []);
	let out = text;
	for (const [value, shown] of [...found].sort(
		([a], [b]) => b.length - a.length,
	))
		out = out.split(value).join(shown);
	return out;
}
