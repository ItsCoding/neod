import { spawn } from "node:child_process";
import { NeoError } from "@neo/shared";

// Runs `journalctl` and keeps what it printed until a limit ended it: a search over a large log is slow, and its first lines are
// still an answer. What a program wrote to the log decides how long a line is, so a line past the limit is not kept, only the place
// it has in the log.

/** One entry as `journalctl --output=json` prints it. */
export interface JournalLine {
	/** Null: longer than the limit. */
	text: string | null;
	cursor: string | null;
}

export interface JournalRun {
	lines: JournalLine[];
	code: number | null;
	/** It was ended here: by the time, or because it printed more than is read. */
	stopped: "time" | "size" | null;
	/** It wrote something to stderr. What that was is not kept: it can name files. */
	complained: boolean;
}

export interface JournalCall {
	file: string;
	args: string[];
	timeoutMs: number;
	maxLineBytes: number;
	/** All kept lines together. */
	maxKeptBytes: number;
	/** Everything it prints, the lines that are not kept too. */
	maxReadBytes: number;
	signal?: AbortSignal;
}
export type RunJournal = (call: JournalCall) => Promise<JournalRun>;

/**
 * A quote inside a value has a backslash, and a program cannot give a field a name with two underscores in front: this is found
 * only where journalctl wrote it.
 */
const CURSOR = /"__CURSOR"\s?:\s?"([a-z0-9=;]{1,200})"/;
const CURSOR_BYTES = 260;

/** Cuts the output into lines. Bytes come in pieces of any size. */
export function lineReader(limits: {
	maxLineBytes: number;
	maxKeptBytes: number;
}) {
	const lines: JournalLine[] = [];
	let parts: Buffer[] = [];
	let size = 0;
	let kept = 0;
	// of a line that is too long: the cursor, or the last bytes, in which it may have begun
	let skipping = false;
	let cursor: string | null = null;
	let tail = "";

	const look = (piece: Buffer) => {
		if (cursor !== null) return;
		const text = tail + piece.toString("latin1");
		cursor = CURSOR.exec(text)?.[1] ?? null;
		tail = text.slice(-CURSOR_BYTES);
	};
	const add = (piece: Buffer) => {
		if (piece.length === 0) return;
		if (skipping) return look(piece);
		parts.push(piece);
		size += piece.length;
		if (size <= limits.maxLineBytes) return;
		skipping = true;
		for (const part of parts) look(part);
		parts = [];
	};
	const end = () => {
		if (skipping) lines.push({ text: null, cursor });
		else if (size > 0) {
			const text = Buffer.concat(parts).toString("utf8");
			kept += size;
			lines.push({ text, cursor: CURSOR.exec(text)?.[1] ?? null });
		}
		parts = [];
		size = 0;
		skipping = false;
		cursor = null;
		tail = "";
	};
	return {
		lines,
		/** False once enough was kept. An unfinished line at the end is left out. */
		push(chunk: Buffer): boolean {
			let from = 0;
			for (
				let at = chunk.indexOf(10);
				at !== -1;
				at = chunk.indexOf(10, from)
			) {
				add(chunk.subarray(from, at));
				end();
				from = at + 1;
				if (kept > limits.maxKeptBytes) return false;
			}
			add(chunk.subarray(from));
			return true;
		},
	};
}

export const runJournal: RunJournal = (call) =>
	new Promise((resolve, reject) => {
		if (call.signal?.aborted)
			return reject(new NeoError("UNAVAILABLE", "The request was given up"));
		const child = spawn(call.file, call.args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
		});
		const reader = lineReader(call);
		let read = 0;
		let stopped: JournalRun["stopped"] = null;
		let gone = false;
		let complained = false;
		const stop = (why: NonNullable<JournalRun["stopped"]>) => {
			stopped ??= why;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(() => stop("time"), call.timeoutMs);
		const giveUp = () => {
			gone = true;
			child.kill("SIGKILL");
		};
		call.signal?.addEventListener("abort", giveUp, { once: true });
		const done = () => {
			clearTimeout(timer);
			call.signal?.removeEventListener("abort", giveUp);
		};
		child.stdout.on("data", (chunk: Buffer) => {
			if (stopped || gone) return;
			read += chunk.length;
			if (!reader.push(chunk) || read > call.maxReadBytes) stop("size");
		});
		child.stderr.on("data", () => {
			complained = true;
		});
		child.on("error", () => {
			done();
			reject(new NeoError("UNAVAILABLE", "The log cannot be read"));
		});
		child.on("close", (code) => {
			done();
			if (gone)
				return reject(new NeoError("UNAVAILABLE", "The request was given up"));
			resolve({ lines: reader.lines, code, stopped, complained });
		});
	});
