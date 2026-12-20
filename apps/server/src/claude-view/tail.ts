import { open, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { MAX_LINE } from "./parse.js";

// Following a growing JSONL file without a restart of anything: a line splitter that survives a partial last line (and a
// multi-byte character cut in half), a pure planner that decides what to read next from (previous state, stat), and a thin
// reader on node:fs. Polling is the primary mechanism (fs.watch is unreliable on macOS network mounts and over ssh, and a
// VM target has no inotify to neo at all: there it is `stat` + `tail -c +N` over the same ssh as the terminal).

export interface LineSplitter {
	/** Feeds bytes; returns the complete lines (without the newline) and how many oversize lines were dropped. */
	push(chunk: Buffer | string): { lines: string[]; oversize: number };
	/** Bytes of a partial line that are waiting for their newline. */
	readonly pending: number;
}

export function createLineSplitter(maxLine = MAX_LINE): LineSplitter {
	const decoder = new StringDecoder("utf8");
	let partial = "";
	let dropping = false;
	return {
		push(chunk) {
			const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
			const lines: string[] = [];
			let oversize = 0;
			let rest = text;
			for (;;) {
				const nl = rest.indexOf("\n");
				if (nl < 0) {
					if (dropping) break;
					partial += rest;
					if (partial.length > maxLine) {
						// A line that long is dropped up to its newline (an inline image, or damage).
						partial = "";
						dropping = true;
						oversize += 1;
					}
					break;
				}
				const head = rest.slice(0, nl);
				rest = rest.slice(nl + 1);
				if (dropping) {
					dropping = false;
					continue;
				}
				const line = partial + head;
				partial = "";
				if (line.length > maxLine) oversize += 1;
				else lines.push(line);
			}
			return { lines, oversize };
		},
		get pending() {
			return partial.length;
		},
	};
}

export interface OffsetLine {
	/** Byte offset of the first byte of the line in the file. */
	offset: number;
	text: string;
}

/** How much of the start of a dropped oversize line is kept (decoded) so the parser can still name its tool calls. */
export const OVERSIZE_HEAD_BYTES = 64 * 1024;

export interface OversizeHead {
	/** Byte offset of the first byte of the dropped line. */
	offset: number;
	/** The whole length of the line in bytes (without its newline). */
	bytes: number;
	/** The first `OVERSIZE_HEAD_BYTES` of the line, decoded as UTF-8. */
	head: string;
}

export interface OffsetSplitter {
	/**
	 * Feeds bytes; returns the complete lines with their offsets, and how many oversize lines were dropped (counted when their
	 * newline arrived) with the offset, size and head of each.
	 */
	push(chunk: Buffer): {
		lines: OffsetLine[];
		oversize: number;
		heads: OversizeHead[];
	};
	/** Bytes of a partial line that are waiting for their newline. */
	readonly pending: number;
}

/**
 * Like `createLineSplitter`, but on bytes and with the file offset of every line (a decoder that replaces a broken byte would
 * make string lengths drift from byte offsets). `start` is the file offset of the first byte that will be pushed. Only a
 * complete line is decoded, so a multi-byte character cut between two chunks is never torn. A line over `maxLine` is not
 * buffered past that: its first `OVERSIZE_HEAD_BYTES` are kept and the rest is counted and skipped up to its newline.
 */
export function createOffsetSplitter(
	start: number,
	maxLine = MAX_LINE,
): OffsetSplitter {
	let position = start;
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	/** The line being dropped: where it began, how long it is so far, and its head. */
	let dropping: { offset: number; bytes: number; head: Buffer } | null = null;
	return {
		push(chunk) {
			const lines: OffsetLine[] = [];
			const heads: OversizeHead[] = [];
			let from = 0;
			for (;;) {
				const nl = chunk.indexOf(0x0a, from);
				if (nl < 0) {
					const rest = chunk.subarray(from);
					if (dropping) {
						dropping.bytes += rest.length;
						position += rest.length;
					} else {
						pending.push(rest);
						pendingBytes += rest.length;
						if (pendingBytes > maxLine) {
							// a line that long is dropped up to its newline (an inline image, or damage)
							dropping = {
								offset: position,
								bytes: pendingBytes,
								head: Buffer.concat(pending).subarray(0, OVERSIZE_HEAD_BYTES),
							};
							position += pendingBytes;
							pending = [];
							pendingBytes = 0;
						}
					}
					break;
				}
				const part = chunk.subarray(from, nl);
				from = nl + 1;
				if (dropping) {
					position += part.length + 1;
					heads.push({
						offset: dropping.offset,
						bytes: dropping.bytes + part.length,
						head: dropping.head.toString("utf8"),
					});
					dropping = null;
					continue;
				}
				const line =
					pending.length > 0 ? Buffer.concat([...pending, part]) : part;
				pending = [];
				pendingBytes = 0;
				if (line.length > maxLine)
					heads.push({
						offset: position,
						bytes: line.length,
						head: line.subarray(0, OVERSIZE_HEAD_BYTES).toString("utf8"),
					});
				else lines.push({ offset: position, text: line.toString("utf8") });
				position += line.length + 1;
			}
			return { lines, oversize: heads.length, heads };
		},
		get pending() {
			return pendingBytes;
		},
	};
}

/** A window that starts in the middle of the file begins with the end of a line: skip to its newline. */
export function dropPartialFirstLine(bytes: Buffer): {
	rest: Buffer;
	dropped: number;
} {
	const nl = bytes.indexOf(0x0a);
	if (nl < 0)
		return { rest: bytes.subarray(bytes.length), dropped: bytes.length };
	return { rest: bytes.subarray(nl + 1), dropped: nl + 1 };
}

export interface TailState {
	/** Inode (or any file identity, a decimal string over ssh) of the file the offset belongs to. */
	ino: number | bigint | string;
	/** Bytes already consumed (always at the end of a complete line, or at the start for a windowed first read). */
	offset: number;
}

export type TailPlan =
	| { action: "idle" }
	/** Read from `from` to `to`. `replaced`: the file is a different file or shrank; the consumer starts its view over. */
	| {
			action: "read";
			from: number;
			to: number;
			replaced: boolean;
			dropFirstPartialLine: boolean;
	  };

export interface TailOptions {
	/** First read of a big file: only the last this many bytes (the first partial line is dropped). Default 4 MiB. */
	initialWindowBytes?: number;
	/** Largest range per read, so a 22 MB file is not one 22 MB string. Default 1 MiB. */
	maxChunkBytes?: number;
}

export function planTail(
	previous: TailState | null,
	current: { ino: number | bigint | string; size: number },
	options: TailOptions = {},
): TailPlan {
	const window = options.initialWindowBytes ?? 4 * 1024 * 1024;
	if (previous === null) {
		if (current.size === 0) return { action: "idle" };
		const from = Math.max(0, current.size - window);
		return {
			action: "read",
			from,
			to: current.size,
			replaced: false,
			dropFirstPartialLine: from > 0,
		};
	}
	// /clear starts a NEW file (new session id), but a rewrite in place, a restore from backup or a size that went down are
	// all "the file is not what the offset was about": start over.
	if (previous.ino !== current.ino || current.size < previous.offset)
		return {
			action: "read",
			from: 0,
			to: current.size,
			replaced: true,
			dropFirstPartialLine: false,
		};
	if (current.size === previous.offset) return { action: "idle" };
	return {
		action: "read",
		from: previous.offset,
		to: current.size,
		replaced: false,
		dropFirstPartialLine: false,
	};
}

export interface TailResult {
	state: TailState;
	lines: string[];
	replaced: boolean;
	oversize: number;
}

/**
 * Reads what was appended since `previous`. The splitter persists between calls (it holds a partial last line); the returned
 * offset is the file size read so far, so the splitter's pending bytes are re-read only if the caller makes a new splitter.
 */
export async function readAppended(
	path: string,
	previous: TailState | null,
	holder: { splitter: LineSplitter },
	options: TailOptions = {},
): Promise<TailResult | null> {
	const info = await stat(path, { bigint: false }).catch(() => null);
	if (!info) return null;
	const plan = planTail(previous, { ino: info.ino, size: info.size }, options);
	if (plan.action === "idle")
		return previous
			? { state: previous, lines: [], replaced: false, oversize: 0 }
			: null;
	// a replaced file starts over: the old partial line is not part of it
	if (plan.replaced) holder.splitter = createLineSplitter();
	const chunk = options.maxChunkBytes ?? 1024 * 1024;
	const handle = await open(path, "r");
	try {
		const lines: string[] = [];
		let oversize = 0;
		let position = plan.from;
		// the first line of a windowed read is cut in the middle: skip to its newline, even when that is in a later chunk
		let skipping = plan.dropFirstPartialLine;
		while (position < plan.to) {
			const length = Math.min(chunk, plan.to - position);
			const buffer = Buffer.allocUnsafe(length);
			const { bytesRead } = await handle.read(buffer, 0, length, position);
			if (bytesRead === 0) break;
			position += bytesRead;
			let slice = buffer.subarray(0, bytesRead);
			if (skipping) {
				const nl = slice.indexOf(0x0a);
				if (nl < 0) continue;
				slice = slice.subarray(nl + 1);
				skipping = false;
			}
			const out = holder.splitter.push(slice);
			lines.push(...out.lines);
			oversize += out.oversize;
		}
		return {
			state: { ino: info.ino, offset: position },
			lines,
			replaced: plan.replaced,
			oversize,
		};
	} finally {
		await handle.close();
	}
}
