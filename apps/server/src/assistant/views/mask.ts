// The one place where the two texts of a change are masked. Both are looked at as whole texts, so that a secret over many
// lines is one, and what is found to be secret in either is hidden in both: a value renamed away from a secret name, or a
// key whose first line was taken off, stands beside its old self in the view.
import { redactFinding, ValueRedactor } from "../../jobs/redact.js";

/** The most lines of secrets that are looked for in the texts; with more, no line is shown. */
const MOST_LINES = 2_000;

/** What the masks put where a secret stood: neod's own, and the one of the memory's scrubber. */
const MARKS = /\[redacted\]|\[secret removed: [^\]\n]{1,40}\]/;

/**
 * What a mask took out of a text: the masked text is cut at its marks, the parts between them are found in the text in
 * order, and what lies between two of them is a secret. Whatever the mask did to the lines around it does not matter.
 * Undefined where the masked text is not the text with marks in it, so that what is secret in it cannot be told.
 */
function takenOut(text: string, masked: string): string[] | undefined {
	if (text === masked) return [];
	const parts = masked.split(new RegExp(MARKS, "g"));
	const first = parts[0] as string;
	const last = parts.at(-1) as string;
	if (parts.length < 2 || !text.startsWith(first) || !text.endsWith(last))
		return undefined;
	const out: string[] = [];
	const end = text.length - last.length;
	let at = first.length;
	for (const part of parts.slice(1, -1)) {
		// two marks side by side take out one stretch
		if (part === "") continue;
		const next = text.indexOf(part, at);
		if (next < 0 || next + part.length > end) return undefined;
		out.push(text.slice(at, next));
		at = next + part.length;
	}
	if (at > end) return undefined;
	out.push(text.slice(at, end));
	return out;
}

/** A value without the quotes around it and what closes the list or map it stood in: elsewhere it may stand bare. */
const bare = (value: string) => value.trim().replace(/^["']|["',})\]]+$/g, "");

/** A call or an index as code writes it, which may be cut at a quote or a comma; a password with brackets holds more. */
const CALL = /^[A-Za-z_][\w.]*[([][\w.()[\]$]*$/;
/** A shell's `$(…)`, `${…}` or `$NAME` names a value and is none. */
const REFERENCE = /^\$[({]|^\$\w+$/;

/**
 * Whether a word taken for the name before it is looked for elsewhere too: only one that looks like a secret, so that
 * `password: string` does not take every "string" out of both texts.
 */
function looksSecret(value: string): boolean {
	const word = value.replace(/[.,:;!?]+$/, "");
	return (
		word.length >= 8 &&
		// a digit or a symbol, where "-", "_" and "." also stand in ordinary words and names
		/[^A-Za-z_.-]/.test(word) &&
		!CALL.test(word) &&
		!REFERENCE.test(word)
	);
}

/**
 * Both texts with the secrets of both taken out, by the names `hide` knows (an env or compose file, a stack's own values)
 * and by their shape; undefined where what is secret cannot be told, or is too much to look for.
 */
export function maskBoth(
	before: string,
	after: string,
	hide: (text: string) => string = (text) => text,
): { before: string; after: string } | undefined {
	const carried: string[] = [];
	const masked: string[] = [];
	for (const text of [before, after]) {
		const named = hide(text);
		const taken = takenOut(text, named);
		if (!taken) return undefined;
		const shaped = redactFinding(named);
		masked.push(shaped.text);
		carried.push(
			...taken,
			...shaped.strong,
			// judged as found: without its closing bracket a call reads like a password
			...shaped.found.filter(looksSecret).map(bare),
		);
	}
	const values = new Set(carried.map(bare));
	// a value of many lines is looked for line by line too: that is what takes the time
	let lines = 0;
	for (const value of values) lines += value.split("\n", MOST_LINES + 1).length;
	if (lines > MOST_LINES) return undefined;
	const redactor = new ValueRedactor();
	redactor.learn([...values, ...carried.map((value) => value.trim())]);
	const [a, b] = masked.map((text) => redactor.apply(text)) as [string, string];
	return { before: a, after: b };
}
