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
} from "yaml";

/** Shorter than this, a value is only found by where it stands: replacing it everywhere would shred the text. */
const MIN_LENGTH = 4;

/** The password of `//user:password@` and of a `password=` mount option. */
const PASSWORD_IN_STRING =
	/(?:\/\/[^/\s"',:@]*:(?=[^\s"',]*@)|(?<![\w-])(?:password2?|passwd|pass)=)([^\s"',@]+)/g;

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

/** A value written after a name: quoted, or a word. */
const VALUE = `(?:"([^"\\n]*)"|'([^'\\n]*)'|([^\\s"'{}\\[#|>&*][^\\n}]*?)(?=[ \\t]*(?:$|[#}\\n])))`;

/** `name: value` wherever it stands in a line, also in a flow map or in a line cut out of one. */
const named = (name: string) =>
	new RegExp(
		`((?<![\\w.-])["']?(?:${name})["']?[ \\t]*[:=][ \\t]*)${VALUE}`,
		"gm",
	);

const OPTIONS_LINE = named("o");
const DEVICE_LINE = named("device");
/** A log driver's address option (`loki-url`, `gelf-address`, ...). */
const ADDRESS_LINE = named(
	"[a-z][a-z0-9]*(?:-[a-z0-9]+)*-(?:url|address|endpoint)",
);
/** `pass=` and its kin: a mount option, wherever the line was cut. */
const PASSWORD_OPTION =
	/(?<![\w-])((?:password2?|passwd|pass)=)(?!\$|\[redacted\])([^,"'\n}]*[^,"'\n}\s])/gi;

/** Every value a line pattern finds, changed by `hide`; a reference stays. */
const inLines = (
	text: string,
	pattern: RegExp,
	hide: (value: string) => string,
): string =>
	text.replace(
		pattern,
		(found, head: string, double?: string, single?: string, plain?: string) => {
			const value = double ?? single ?? plain ?? "";
			if (value === "" || value.startsWith("$")) return found;
			const quote =
				double !== undefined ? '"' : single !== undefined ? "'" : "";
			return `${head}${quote}${hide(value)}${quote}`;
		},
	);

/** What is hidden by the text alone, so that it holds for a file, or a line of one, that no parser reads. */
function hideByLine(text: string): string {
	let out = inLines(text, OPTIONS_LINE, (value) =>
		value.includes("=") ? hideOptions(value) : value,
	);
	out = inLines(out, DEVICE_LINE, (value) =>
		value.includes("//") ? hideDevice(value) : value,
	);
	out = inLines(out, ADDRESS_LINE, hideAddress);
	out = out.replace(PASSWORD_OPTION, `$1${SECRET_HIDDEN}`);
	return hideUserinfo(out);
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
	});
	if (!Array.isArray(documents)) return;
	for (const document of documents as Document[]) {
		// a node is read once under each name: an alias may lead back to where it stands
		const seen = new Map<unknown, Set<string>>();
		const walk = (node: unknown, path: string[]): void => {
			const found = isAlias(node) ? node.resolve(document) : node;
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
 * `text` with the passwords of the compose file replaced: values under a name of a secret, the password of a share or a
 * URL, hidden mount options and the token of a log address. Read from what the parser makes of the file, so the way it is
 * written (flow maps, quotes, aliases) does not matter, and then line by line, so that a file with a mistake in it says
 * no more than a good one.
 */
export function hideComposeSecrets(text: string): string {
	const found = new Map<string, string>();
	const hide = (value: string, shown = SECRET_HIDDEN) => {
		// a reference is not the secret, and `[redacted]` read as YAML is a list that holds the word, not a password
		if (
			value.length >= MIN_LENGTH &&
			!value.startsWith("$") &&
			value !== shown &&
			value !== "redacted"
		)
			found.set(value, shown);
	};
	try {
		walkValues(text, (string, path) => {
			const key = path.at(-1) ?? "";
			if (secretName(key)) {
				hide(string);
				return;
			}
			// `- NAME=value`
			const assigned = /^([\w.-]+)=([\s\S]*)$/.exec(string);
			if (assigned && secretName(assigned[1] as string))
				hide(assigned[2] as string);
			if (key === "o") hide(string, hideOptions(string));
			else if (key === "device") hide(string, hideDevice(string));
			else if (path.includes("logging") && /url|address|endpoint/i.test(key))
				hide(string, hideAddress(string));
			else hide(string, hideUserinfo(string));
			// the password by itself too: a folded or escaped string is not found in the text as it was read
			for (const [, password] of string.matchAll(PASSWORD_IN_STRING))
				hide(password as string);
		});
	} catch {
		// too deep, or nothing the parser can hold: the lines are still read
	}
	let out = text;
	for (const [value, shown] of [...found].sort(
		([a], [b]) => b.length - a.length,
	))
		out = out.split(value).join(shown);
	return hideByLine(out);
}
