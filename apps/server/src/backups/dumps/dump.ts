import { createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type TransformCallback, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { type DumpEngine, ServiceName } from "@neo/shared";
import { bytesWords, durationWords } from "../servers/run-log.js";
import { dumpFileName, dumpScript, shArgv } from "./scripts.js";
import type { DumpTransport } from "./transport.js";

// Taking the dump of one database (B5): a fixed script runs in the container (`scripts.ts`), its output is compressed here, as it
// comes, into a file in a private folder. Nothing is held in memory and no credential passes through here: the script reads them
// inside the container.

export interface DumpTarget {
	service: string;
	/** The container the script runs in. */
	container: string;
	engine: DumpEngine;
}

export interface DumpDone {
	service: string;
	/** The size of the compressed file. */
	bytes: number;
}

export interface DumpFailed {
	service: string;
	/** `The dump of <service> failed: …`, the sentence the run shows. */
	message: string;
}

const MESSAGE_MAX = 300;

/** The words of a failed command: its last two non-empty lines, on one line, without control characters. */
function words(stderr: string): string {
	const lines = stderr
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters of a command's output are removed
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	return lines.slice(-2).join("; ").slice(0, MESSAGE_MAX);
}

const failure = (service: string, why: string): Error =>
	new Error(`The dump of ${service} failed: ${why}`);

export interface DumpLimits {
	/** The most compressed bytes that may be written (the free disk space down to the reserve); the dump stops there. */
	budget?: number;
	/** The longest a dump may run. */
	timeoutMs?: number;
	/** The clock the log's durations are taken from (milliseconds); the system clock when absent. */
	clock?: () => number;
}

/** Two hours: a dump that runs longer than this is stuck (a locked table, a dead connection), not big. */
export const DUMP_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const NO_ROOM =
	"there is not enough free disk space here (the reserve is kept free)";
const TOO_LONG = "it ran past its time limit and was stopped";

/** Passes the compressed bytes on and fails once more than `budget` have gone by. */
class BudgetGuard extends Transform {
	used = 0;
	constructor(
		private readonly budget: number,
		private readonly onFull: () => void,
	) {
		super();
	}

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: TransformCallback,
	): void {
		this.used += chunk.length;
		if (this.used > this.budget) {
			this.onFull();
			done(new Error(NO_ROOM));
			return;
		}
		done(null, chunk);
	}
}

/** Takes one dump into `<dir>/<service>.sql.gz` (mode 0600); throws "The dump of <service> failed: …" and leaves no file. */
export async function takeDump(
	transport: DumpTransport,
	target: DumpTarget,
	dir: string,
	signal: AbortSignal,
	limits: DumpLimits = {},
): Promise<DumpDone> {
	const { service } = target;
	if (!ServiceName.safeParse(service).success)
		throw failure(service.slice(0, 64), "that is not a service name");
	const file = join(dir, dumpFileName(service));
	const gzip = createGzip();
	const inner = new AbortController();
	const timer = new AbortController();
	const timeout =
		limits.timeoutMs === undefined
			? null
			: setTimeout(() => timer.abort(), limits.timeoutMs);
	let full = false;
	const guard = new BudgetGuard(
		limits.budget ?? Number.POSITIVE_INFINITY,
		() => {
			full = true;
			inner.abort();
		},
	);
	const written = pipeline(
		gzip,
		guard,
		createWriteStream(file, { flags: "wx", mode: 0o600 }),
	);
	// a failed write must not become an unhandled rejection while the command still runs
	written.catch(() => {});
	let reason: string | null = null;
	let input = 0;
	const sink = new CountingSink(gzip, (n) => {
		input += n;
	});
	// a file that failed (or a budget that ran out) errors the sink; the reason is read from the file's side
	sink.on("error", () => {});
	try {
		const done = await transport.exec(
			target.container,
			shArgv(dumpScript(target.engine)),
			{
				stdout: sink,
				signal: AbortSignal.any([signal, inner.signal, timer.signal]),
			},
		);
		if (full) reason = NO_ROOM;
		else if (timer.signal.aborted && !signal.aborted) reason = TOO_LONG;
		else if (done.code === null) reason = "it was stopped";
		else if (done.code !== 0)
			reason =
				words(done.stderr) || `the command stopped with code ${done.code}`;
		else if (input === 0) reason = "the database printed nothing";
	} catch (error) {
		reason = words(error instanceof Error ? error.message : String(error));
		if (reason === "") reason = "the command could not be run";
	}
	if (timeout) clearTimeout(timeout);
	// The command is over, but its last output may still be queued in the sink (the transport returns once the pipe has been read,
	// not once this side has handled it): ending the compressor first would cut the dump off in the middle of a statement. A sink
	// that failed (the file or the budget) has already ended the wait through its error.
	sink.end();
	await finished(sink).catch(() => {});
	gzip.end();
	try {
		await written;
	} catch (error) {
		reason ??= full
			? NO_ROOM
			: `the file could not be written: ${words(error instanceof Error ? error.message : String(error))}`;
	}
	if (reason !== null) {
		await rm(file, { force: true });
		throw failure(service, reason);
	}
	return { service, bytes: (await stat(file)).size };
}

/** Takes each dump in turn. A failed one is reported and the rest go on; a stop ends them all. */
export async function takeDumps(
	transport: DumpTransport,
	targets: readonly DumpTarget[],
	dir: string,
	signal: AbortSignal,
	log: (line: string) => void,
	limits: DumpLimits = {},
): Promise<{ done: DumpDone[]; failed: DumpFailed[] }> {
	const done: DumpDone[] = [];
	const failed: DumpFailed[] = [];
	const now = limits.clock ?? Date.now;
	// the budget is for the whole run: each dump gets what the earlier ones left
	let left = limits.budget;
	for (const target of targets) {
		if (signal.aborted) {
			failed.push({
				service: target.service,
				message: `The dump of ${target.service} failed: it was stopped`,
			});
			continue;
		}
		log(
			`dumping ${target.service} (${target.engine}) from container ${target.container}`,
		);
		const began = now();
		try {
			const one = await takeDump(transport, target, dir, signal, {
				...limits,
				...(left === undefined ? {} : { budget: left }),
			});
			if (left !== undefined) left = Math.max(0, left - one.bytes);
			done.push(one);
			log(
				`${target.service}: ${bytesWords(one.bytes)} in ${durationWords(now() - began)}`,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			failed.push({ service: target.service, message });
			log(`${message} (after ${durationWords(now() - began)})`);
		}
	}
	return { done, failed };
}

/** A writable that passes what it gets on to the compressor and counts the bytes. */
class CountingSink extends Writable {
	constructor(
		private readonly next: Writable,
		private readonly count: (bytes: number) => void,
	) {
		super();
	}

	override _write(
		chunk: Buffer | string,
		encoding: BufferEncoding,
		done: (error?: Error | null) => void,
	): void {
		const size =
			typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
		this.count(size);
		if (this.next.destroyed) {
			done(new Error("the file was closed"));
			return;
		}
		if (this.next.write(chunk, encoding)) {
			done();
			return;
		}
		// a compressor whose file failed never drains: its close ends the wait
		const release = () => {
			this.next.off("drain", release);
			this.next.off("close", release);
			done(this.next.destroyed ? new Error("the file was closed") : null);
		};
		this.next.once("drain", release);
		this.next.once("close", release);
	}
}

/** The failures a run's error text tells of: the sentences `The dump of <service> failed: …`, joined by `; `. */
export function parseDumpFailures(text: string): DumpFailed[] {
	const out: DumpFailed[] = [];
	for (const part of text.split(/; (?=The dump of )/)) {
		const found = /^The dump of (\S+) failed: /.exec(part);
		const service = found?.[1];
		if (service && ServiceName.safeParse(service).success)
			out.push({ service, message: part });
	}
	return out;
}
