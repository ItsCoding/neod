import { Refused } from "./chat.js";

// Splits a JSON list of objects into the text of each object as the bytes arrive, so that a file of gigabytes is read with one
// chat in memory at a time. It checks the list around them; each object is checked by `JSON.parse` afterwards.

const NOT_UTF8 =
	"This file holds text that is not UTF-8. Nothing was imported.";
const NOT_A_LIST =
	"The conversations in this file are not a list neod can read. Nothing was imported.";
const CUT_OFF = "This file is cut off. Nothing was imported.";
const TOO_LARGE =
	"A chat in this file is too large to read. Nothing was imported.";

/** Where the list is: before `[`, before the first object, inside one, after one, after a comma, after `]`. */
type State = "start" | "first" | "inside" | "after-item" | "next" | "end";

const STRING_STOP = /["\\]/g;
const STOP = /["{}[\]]/g;
const NOT_SPACE = /[^ \t\r\n]/g;

export async function* listElements(
	chunks: AsyncIterable<Buffer>,
	maxChars: number,
): AsyncGenerator<string> {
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

	function* scan(text: string): Generator<string> {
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
				else if (c === "{" || c === "[") depth++;
				else if (--depth === 0) done = true;
			}
			parts.push(text.slice(from, at));
			held += at - from;
			if (held > maxChars) throw new Refused(TOO_LARGE);
			if (done) {
				const element = parts.join("");
				parts = [];
				held = 0;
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
