import { CLIPBOARD_MAX_ENTRY_BYTES } from "@neo/shared";

/**
 * What one OSC 52 sequence turned out to be. Only `copy` (a clipboard WRITE) is ever acted on. A read query (`?`) is
 * reported as ignored and nothing answers it: the clipboard never goes back into the session (exfiltration rule).
 */
export type Osc52Result =
	| { kind: "copy"; text: string }
	| {
			kind: "ignored";
			/** `query`: a read request. `empty`: "clear the clipboard". `oversize`: too big. `malformed`: anything else wrong. */
			reason: "query" | "empty" | "oversize" | "malformed";
	  };

/** Base64 of the largest entry, plus the targets field and the separators. Beyond this the sequence is dropped unread. */
export const MAX_BODY_BYTES = 4 * Math.ceil(CLIPBOARD_MAX_ENTRY_BYTES / 3) + 32;

const ESC = 0x1b;
const BEL = 0x07;
const BACKSLASH = 0x5c;
const RIGHT_BRACKET = 0x5d;
const CAN = 0x18;
const SUB = 0x1a;
/** `52;` after `ESC ]`. */
const PREFIX = [0x35, 0x32, 0x3b];

const TARGETS = /^[cpqs0-7]*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type Mode =
	/** Outside any sequence. */
	| "ground"
	/** Saw ESC. */
	| "esc"
	/** Inside an OSC, still matching `52;`. */
	| "sniff"
	/** Inside OSC 52: collecting the body. */
	| "collect"
	/** Inside an OSC to throw away (another number, or too big). */
	| "skip";

/**
 * A streaming parser for OSC 52 (`ESC ] 52 ; <targets> ; <base64> BEL|ST`) in a terminal's output. It only observes: the
 * caller forwards every byte unchanged, so nothing is ever corrupted or dropped from the stream. State survives chunk
 * boundaries; any other OSC is skipped without being buffered; an OSC 52 longer than `MAX_BODY_BYTES` is dropped at
 * once (memory stays bounded) and the discard ends at the next terminator or escape sequence.
 *
 * ST is `ESC \`, the 7-bit form (the output is UTF-8; the 8-bit C1 forms would be ordinary continuation bytes). CAN and
 * SUB cancel a sequence, as in a terminal. Any other ESC inside a sequence ends it without a copy (`ESC ]` starts a new one).
 */
export class Osc52Parser {
	#mode: Mode = "ground";
	/** An ESC seen inside an OSC: the next byte decides whether it was ST. */
	#escInOsc = false;
	#sniffed = 0;
	#parts: Uint8Array[] = [];
	#length = 0;

	/** Bytes held for the sequence in progress. Never more than `MAX_BODY_BYTES`. */
	get buffered(): number {
		return this.#length;
	}

	push(chunk: Uint8Array): Osc52Result[] {
		const results: Osc52Result[] = [];
		let i = 0;
		while (i < chunk.length) {
			if (this.#mode === "ground") {
				const at = chunk.indexOf(ESC, i);
				if (at < 0) break;
				this.#mode = "esc";
				i = at + 1;
				continue;
			}
			const byte = chunk[i] as number;
			if (this.#mode === "esc") {
				if (byte === RIGHT_BRACKET) this.#start();
				else if (byte !== ESC) this.#mode = "ground";
				i += 1;
				continue;
			}
			// Inside an OSC.
			if (this.#escInOsc) {
				this.#escInOsc = false;
				if (byte === BACKSLASH) this.#end(results);
				else if (byte === RIGHT_BRACKET) this.#start();
				else if (byte === ESC) this.#escInOsc = true;
				else this.#reset();
				i += 1;
				continue;
			}
			if (byte === BEL) {
				this.#end(results);
				i += 1;
			} else if (byte === ESC) {
				this.#escInOsc = true;
				i += 1;
			} else if (byte === CAN || byte === SUB) {
				this.#reset();
				i += 1;
			} else if (this.#mode === "sniff") {
				if (byte === PREFIX[this.#sniffed]) {
					this.#sniffed += 1;
					if (this.#sniffed === PREFIX.length) this.#mode = "collect";
				} else {
					this.#mode = "skip";
				}
				i += 1;
			} else if (this.#mode === "skip") {
				i = this.#next(chunk, i);
			} else {
				i = this.#collect(chunk, i, results);
			}
		}
		return results;
	}

	/** The index of the next byte that ends or changes an OSC, or the end of the chunk. */
	#next(chunk: Uint8Array, from: number): number {
		let i = from;
		while (i < chunk.length) {
			const byte = chunk[i];
			if (byte === BEL || byte === ESC || byte === CAN || byte === SUB) break;
			i += 1;
		}
		return i;
	}

	#collect(chunk: Uint8Array, from: number, results: Osc52Result[]): number {
		const to = this.#next(chunk, from);
		this.#length += to - from;
		if (this.#length > MAX_BODY_BYTES) {
			// Dropped unread: the rest of the sequence is skipped.
			this.#parts = [];
			this.#length = 0;
			this.#mode = "skip";
			results.push({ kind: "ignored", reason: "oversize" });
		} else {
			this.#parts.push(chunk.slice(from, to));
		}
		return to;
	}

	#start(): void {
		this.#parts = [];
		this.#length = 0;
		this.#sniffed = 0;
		this.#escInOsc = false;
		this.#mode = "sniff";
	}

	#reset(): void {
		this.#parts = [];
		this.#length = 0;
		this.#escInOsc = false;
		this.#mode = "ground";
	}

	#end(results: Osc52Result[]): void {
		const wasCollecting = this.#mode === "collect";
		const body = Buffer.concat(this.#parts).toString("latin1");
		this.#reset();
		if (wasCollecting) results.push(interpret(body));
	}
}

/** `<targets>;<data>` of one complete OSC 52. */
function interpret(body: string): Osc52Result {
	const split = body.indexOf(";");
	if (split < 0) return { kind: "ignored", reason: "malformed" };
	const targets = body.slice(0, split);
	const data = body.slice(split + 1);
	if (!TARGETS.test(targets)) return { kind: "ignored", reason: "malformed" };
	// A query asks the terminal to send the clipboard back. Never answered.
	if (data === "?") return { kind: "ignored", reason: "query" };
	if (data === "") return { kind: "ignored", reason: "empty" };
	if (!BASE64.test(data)) return { kind: "ignored", reason: "malformed" };
	const padded = data.endsWith("=");
	if (padded ? data.length % 4 !== 0 : data.length % 4 === 1) {
		return { kind: "ignored", reason: "malformed" };
	}
	const raw = Buffer.from(data, "base64");
	if (raw.length > CLIPBOARD_MAX_ENTRY_BYTES) {
		return { kind: "ignored", reason: "oversize" };
	}
	// Not UTF-8: invalid sequences become U+FFFD. A byte order mark is text, not a signal.
	const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw);
	return { kind: "copy", text };
}
