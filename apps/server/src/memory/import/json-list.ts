import { Refused } from "./chat.js";

// Splits a JSON list of objects into the text of each object as the bytes arrive, so that a file of gigabytes is read with one
// chat in memory at a time. It checks the list around them; each object is checked by `JSON.parse` afterwards. What one object
// would take as parsed values is bounded here, before it is parsed: its length, how deeply it nests and how many objects and
// lists it holds. An object over a limit is passed over and said as one that was left out.

const NOT_UTF8 =
	"This file holds text that is not UTF-8. Nothing was imported.";
const NOT_A_LIST =
	"The conversations in this file are not a list neod can read. Nothing was imported.";
const CUT_OFF = "This file is cut off. Nothing was imported.";

/** The most one object of the list may hold. */
export interface ElementLimits {
	/** Characters. */
	chars: number;
	/** Objects and lists inside one another, itself counted. */
	depth: number;
	/** Objects and lists in all. */
	containers: number;
}

/** Where the list is: before `[`, before the first object, inside one, after one, after a comma, after `]`. */
type State = "start" | "first" | "inside" | "after-item" | "next" | "end";

const STRING_STOP = /["\\]/g;
const STOP = /["{}[\]]/g;
const NOT_SPACE = /[^ \t\r\n]/g;

/** The text of each object, or null for one that is over a limit. */
export async function* listElements(
	chunks: AsyncIterable<Buffer>,
	limits: ElementLimits,
): AsyncGenerator<string | null> {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const decode = (chunk?: Buffer) => {
		try {
			return decoder.decode(chunk, { stream: chunk !== undefined });
		} catch {
			throw new Refused(NOT_UTF8);
		}
	};
	let state: State = "start";
	let depth = 0;
	let inString = false;
	let escaped = false;
	let parts: string[] = [];
	let held = 0;
	let containers = 0;
	/** Over a limit: nothing of the object is kept, only its end is looked for. */
	let over = false;

	function* scan(text: string): Generator<string | null> {
		let at = 0;
		while (at < text.length) {
			if (state !== "inside") {
				NOT_SPACE.lastIndex = at;
				const found = NOT_SPACE.exec(text);
				if (!found) return;
				at = found.index;
				const c = found[0];
				if (state === "start" && c === "[") state = "first";
				else if ((state === "first" || state === "next") && c === "{") {
					state = "inside";
					continue;
				} else if (state === "after-item" && c === ",") state = "next";
				else if ((state === "first" || state === "after-item") && c === "]")
					state = "end";
				else throw new Refused(NOT_A_LIST);
				at++;
				continue;
			}
			// inside an object
			const from = at;
			let done = false;
			while (at < text.length && !done) {
				if (escaped) {
					escaped = false;
					at++;
					continue;
				}
				const stop = inString ? STRING_STOP : STOP;
				stop.lastIndex = at;
				const found = stop.exec(text);
				if (!found) {
					at = text.length;
					break;
				}
				at = found.index + 1;
				const c = found[0];
				if (c === "\\") escaped = true;
				else if (c === '"') inString = !inString;
				else if (c === "{" || c === "[") {
					depth++;
					containers++;
					if (depth > limits.depth || containers > limits.containers)
						over = true;
				} else if (--depth === 0) done = true;
			}
			held += at - from;
			if (held > limits.chars) over = true;
			if (over) parts = [];
			else parts.push(text.slice(from, at));
			if (done) {
				const element = over ? null : parts.join("");
				parts = [];
				held = 0;
				containers = 0;
				over = false;
				state = "after-item";
				yield element;
			}
		}
	}

	for await (const chunk of chunks) yield* scan(decode(chunk));
	yield* scan(decode());
	if ((state as State) !== "end")
		throw new Refused((state as State) === "start" ? NOT_A_LIST : CUT_OFF);
}
