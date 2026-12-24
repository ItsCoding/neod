import { createHash } from "node:crypto";
import { type Readable, Transform } from "node:stream";
import { finished } from "node:stream/promises";
import { NeoError } from "@neo/shared";
import {
	type ResticStream,
	resticStream,
	type StreamSetup,
} from "./browse/stream.js";
import { parseSummary, resticFailure } from "./docker/restic.js";
import { SNAPSHOT_ID } from "./vm-restic.js";

// A disk goes into the restic repository and comes back out without a local copy. `streamDiskToRestic` pipes the bytes of a
// source (the driver's `readVolume` of a frozen base volume) through a SHA-256 and a byte counter into `restic backup` in the
// pinned container. A truncated disk must never become a snapshot. restic cannot tell whether its input is complete, and a killed
// neod job would close the pipe like a finished one, so two things hold it: the input is closed (EOF) only when the source ended
// cleanly AND exactly the number of bytes the source said it carries went through (anything else kills the container and the
// source); and restic reads through `--stdin-from-command`, a command in the container that exits non-zero unless it saw exactly
// that number of bytes, in which case restic writes no snapshot, whatever happened to neod. `streamDiskFromRestic` is the other
// way: `restic dump` through the same counter, with a look at the first bytes before anything is written to the sink.
//
// neod mounts shares `hard`, so a NAS that goes away fails nothing by itself: restic waits for ever, and a running machine
// would stay on its layer for as long. Both ways therefore fail when no byte moved for `STALL_MS`.

/**
 * The files of a streamed backup are named after the disk's target, `vda.qcow2`, or they are the archive of Memory's conversations
 * (`neo-self/conversations-stream.ts`). Nothing else reaches restic's argv.
 */
const FILENAME =
	/^(?:(?:vd|sd|nvme|hd)[a-z0-9]{1,4}\.qcow2|conversations\.tar)$/;
/** A tag as neod makes them (`vm:<uuid>`, `backup:<id>`, `item:<…>`, `part:disk`, `disk:vda`): no space, comma or control character. */
const TAG = /^[A-Za-z0-9][A-Za-z0-9:._@+=-]{0,199}$/;
/** What `inspect` is given of a restored disk: enough for a qcow2 header with its extensions. */
export const INSPECT_BYTES = 2 * 1024 * 1024;
const PROGRESS_MS = 1000;
/**
 * How long a failed run waits for the container to be gone, so that its env file is removed. Longer than the time a writer
 * gets after SIGTERM to drop restic's lock (15 s, `runOnceStream`).
 */
const REAP_MS = 30_000;
/** Longer than restic's wait for the repository's lock (`RETRY_LOCK.backup`, 5 minutes). */
export const STALL_MS = 15 * 60_000;
const STDERR_LINES = 20;

function filenameOf(filename: string): string {
	if (!FILENAME.test(filename))
		throw new NeoError("INVALID", "That is not a disk file name");
	return filename;
}

/**
 * Passes the container's input (file descriptor 3, see `STDIN_ON_FD3`) on to restic and counts it: exit 0 only when it was
 * exactly `$1` bytes. `$n` is unquoted on purpose (`wc` may pad it).
 */
export const COUNTED_INPUT =
	'set -o pipefail; exec 4>&1; n=$(tee /dev/fd/4 <&3 | wc -c) && [ $n -eq "$1" ]';

/** `restic backup` of exactly `bytes` bytes of the container's input, as the file `filename`. */
export function stdinBackupArgs(
	bytes: number,
	filename: string,
	tags: string[],
): string[] {
	return [
		"--json",
		"backup",
		"--host",
		"neo",
		"--tag",
		"neo",
		...tags.flatMap((t) => ["--tag", t]),
		"--stdin-filename",
		filenameOf(filename),
		"--stdin-from-command",
		"--",
		"sh",
		"-c",
		COUNTED_INPUT,
		"sh",
		String(bytes),
	];
}

/** The text of a restic failure, without the password and without the path of the env file. */
function safeText(text: string, secret: string): string {
	let out = text;
	if (secret !== "") out = out.split(secret).join("[password]");
	return out.replace(/\S*restic\.env\S*/g, "[env file]").slice(0, 400);
}

function reasonOf(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new NeoError("UNAVAILABLE", "The transfer was stopped");
}

/** Reads a stream of lines (restic's JSON output) as they come. */
async function readLines(
	source: AsyncIterable<Buffer>,
	onLine: (line: string) => void,
): Promise<void> {
	let rest = "";
	for await (const chunk of source) {
		rest += chunk.toString("utf8");
		const parts = rest.split("\n");
		rest = parts.pop() ?? "";
		for (const part of parts) if (part.trim() !== "") onLine(part);
	}
	if (rest.trim() !== "") onLine(rest);
}

/** Waits for the container to be gone (its env file is removed with it), but not for ever. */
async function reaped(restic: ResticStream): Promise<void> {
	await Promise.race([
		restic.done.catch(() => undefined),
		new Promise<void>((resolve) => setTimeout(resolve, REAP_MS).unref()),
	]);
}

/** Calls `stalled` when `moved` was not called for `ms`. */
function standstill(ms: number, stalled: () => void) {
	let timer = setTimeout(stalled, ms);
	return {
		moved() {
			clearTimeout(timer);
			timer = setTimeout(stalled, ms);
		},
		stop: () => clearTimeout(timer),
	};
}

/** Calls `onBytes` at most once a second, and `flush` at the end. */
function progressOf(onBytes: ((bytes: number) => void) | undefined) {
	let last = 0;
	return {
		tick(bytes: number) {
			const now = Date.now();
			if (onBytes && now - last >= PROGRESS_MS) {
				last = now;
				onBytes(bytes);
			}
		},
		flush(bytes: number) {
			onBytes?.(bytes);
		},
	};
}

export interface StreamToResticOptions {
	setup: StreamSetup;
	/** What `readVolume` gives: the bytes, and how many there must be. */
	source: { bytes: number; stream: Readable };
	/** `vda.qcow2`: the name of the file inside the snapshot. */
	filename: string;
	tags: string[];
	signal: AbortSignal;
	onBytes?: (bytes: number) => void;
	/** No byte taken, or no end after the last one, for this long fails the run (a seam: tests make it short). */
	stallMs?: number;
}

/** One restic snapshot ("part") of the bytes the source delivers. Never a snapshot of fewer or more bytes than `source.bytes`. */
export async function streamDiskToRestic(
	opts: StreamToResticOptions,
): Promise<{ snapshotId: string; sha256: string; bytes: number }> {
	const { source, signal } = opts;
	// an error of the source before anything listens is this function's to report, not an unhandled one
	source.stream.on("error", () => {});
	try {
		const filename = filenameOf(opts.filename);
		for (const tag of opts.tags)
			if (!TAG.test(tag)) throw new NeoError("INVALID", "That is not a tag");
		if (!Number.isSafeInteger(source.bytes) || source.bytes < 0)
			throw new NeoError("INVALID", "The expected size is not valid");
		if (signal.aborted) throw reasonOf(signal);
		return await run(opts, filename);
	} catch (error) {
		// nothing was started that could take the source with it
		source.stream.destroy();
		throw error;
	}
}

async function run(
	opts: StreamToResticOptions,
	filename: string,
): Promise<{ snapshotId: string; sha256: string; bytes: number }> {
	const { source, signal } = opts;
	const expectedBytes = source.bytes;
	const secret = opts.setup.password;
	const restic = await resticStream(
		opts.setup,
		stdinBackupArgs(expectedBytes, filename, opts.tags),
		undefined,
		{ write: true, stdin: true, stdinOnFd3: true },
	);
	const stdin = restic.stdin;
	if (!stdin) {
		restic.kill();
		throw new NeoError("INTERNAL", "restic has no input to write to");
	}

	// what restic says: its JSON lines on stdout, its complaints on stderr (cut)
	const lines: string[] = [];
	const reading = readLines(restic.stdout, (line) => {
		lines.push(line);
		if (lines.length > 400) lines.splice(0, lines.length - 200);
	}).catch(() => undefined);
	const said = (stderr: string) => [
		...lines,
		...stderr.split("\n").slice(-STDERR_LINES),
	];

	let failure: Error | null = null;
	let rejectFailed: (error: Error) => void = () => {};
	const failed = new Promise<never>((_, reject) => {
		rejectFailed = reject;
	});
	failed.catch(() => undefined);
	/** The first failure wins; it stops both ends, so that nothing keeps running or gets saved. */
	const fail = (error: Error) => {
		if (failure) return;
		failure = error;
		rejectFailed(error);
		source.stream.destroy();
		restic.kill();
	};
	const onAbort = () => fail(reasonOf(signal));
	signal.addEventListener("abort", onAbort, { once: true });
	const watch = standstill(opts.stallMs ?? STALL_MS, () =>
		fail(
			new NeoError(
				"UNAVAILABLE",
				"The repository did not take any data for 15 minutes (is the NAS still there?); nothing was kept",
			),
		),
	);

	let inputEnded = false;
	// restic ending before its input did is a failure of the whole run, whatever the source is doing
	const resticEnded = restic.done.then(async (end) => {
		await reading;
		if (!inputEnded)
			fail(
				new NeoError(
					"UNAVAILABLE",
					safeText(resticFailure(said(end.stderr), end.code ?? 1), secret),
				),
			);
		return end;
	});
	resticEnded.catch(() => undefined);

	const hash = createHash("sha256");
	let bytes = 0;
	const progress = progressOf(opts.onBytes);
	const counter = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			// called only while restic takes what came before: a full pipe stops it
			watch.moved();
			hash.update(chunk);
			bytes += chunk.length;
			progress.tick(bytes);
			callback(null, chunk);
		},
	});
	const through = new Promise<void>((resolve, reject) => {
		counter.once("end", resolve);
		counter.once("error", reject);
		stdin.once("error", reject);
	});
	through.catch(() => undefined);
	// resolves only for a source that ended by itself: an error or a destroyed stream (virsh failed, a short read) rejects
	const read = finished(source.stream);
	read.catch(() => undefined);
	source.stream.pipe(counter);
	// the end of the data is NOT the end of restic's input: that is decided below
	counter.pipe(stdin, { end: false });

	try {
		try {
			await Promise.race([Promise.all([through, read]), failed]);
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
		}
		if (!failure && bytes !== expectedBytes)
			fail(
				new NeoError(
					"UNAVAILABLE",
					bytes < expectedBytes
						? `The disk ${filename} was read short (${bytes} of ${expectedBytes} bytes); nothing was kept`
						: `The disk ${filename} delivered ${bytes} bytes where ${expectedBytes} were expected; nothing was kept`,
				),
			);
		if (failure) throw failure;
		// exactly the file, read to its end by a source that ended cleanly: now (and only now) restic may finish its snapshot
		progress.flush(bytes);
		inputEnded = true;
		watch.moved();
		await Promise.race([
			new Promise<void>((resolve, reject) => {
				stdin.once("error", reject);
				stdin.end(() => resolve());
			}),
			failed,
		]);
		const end = await Promise.race([resticEnded, failed]);
		if (failure) throw failure;
		if (end.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				safeText(resticFailure(said(end.stderr), end.code ?? 1), secret),
			);
		const snapshotId = parseSummary(lines).snapshotId;
		if (!snapshotId || !SNAPSHOT_ID.test(snapshotId))
			throw new NeoError(
				"UNAVAILABLE",
				"restic did not report the snapshot it made",
			);
		return { snapshotId, sha256: hash.digest("hex"), bytes };
	} catch (error) {
		// whatever went wrong: no half-fed container and no reader of the volume left behind
		if (!failure)
			fail(error instanceof Error ? error : new Error(String(error)));
		await reaped(restic);
		throw failure ?? error;
	} finally {
		watch.stop();
		signal.removeEventListener("abort", onAbort);
	}
}

export interface StreamFromResticOptions {
	setup: StreamSetup;
	snapshotId: string;
	filename: string;
	/** Where the bytes go (a volume being uploaded). Without one they are only hashed (verify). Ended after a clean dump. */
	sink?: NodeJS.WritableStream;
	signal: AbortSignal;
	onBytes?: (bytes: number) => void;
	/** Gets the first 2 MiB (or all, when shorter) before the first byte reaches the sink. Throws to refuse the disk. */
	inspect?: (head: Buffer) => void;
	/** No byte delivered and taken for this long fails the call (a seam: tests make it short). */
	stallMs?: number;
}

const stopped = () =>
	new NeoError("UNAVAILABLE", "The disk transfer was stopped");
/** A sink that was destroyed says nothing any more: whoever waits for it would wait for ever. */
const gone = (sink: NodeJS.WritableStream): boolean =>
	(sink as { destroyed?: boolean }).destroyed === true;

/** Writes with back-pressure; rejects when the sink breaks or closes before it took the chunk. */
function writeTo(sink: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
	if (gone(sink)) return Promise.reject(stopped());
	if (sink.write(chunk)) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const done = () => {
			sink.off("drain", onDrain);
			sink.off("error", onError);
			sink.off("close", onClose);
		};
		const onDrain = () => {
			done();
			resolve();
		};
		const onError = (error: Error) => {
			done();
			reject(error);
		};
		const onClose = () => {
			done();
			reject(stopped());
		};
		sink.on("drain", onDrain);
		sink.on("error", onError);
		sink.on("close", onClose);
	});
}

/** The bytes of one part, through a hash and a counter. A refusal by `inspect`, a failing restic or an abort stops it all. */
export async function streamDiskFromRestic(
	opts: StreamFromResticOptions,
): Promise<{ sha256: string; bytes: number }> {
	const filename = filenameOf(opts.filename);
	if (!SNAPSHOT_ID.test(opts.snapshotId))
		throw new NeoError("INVALID", "That is not a snapshot id");
	const { sink, signal } = opts;
	if (signal.aborted) throw reasonOf(signal);
	const secret = opts.setup.password;
	const restic = await resticStream(opts.setup, [
		"dump",
		opts.snapshotId,
		`/${filename}`,
	]);
	let abortError: Error | null = null;
	const onAbort = () => {
		abortError = reasonOf(signal);
		restic.kill();
	};
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	const watch = standstill(opts.stallMs ?? STALL_MS, () => {
		abortError = new NeoError(
			"UNAVAILABLE",
			"The repository did not deliver any data for 15 minutes (is the NAS still there?)",
		);
		restic.kill();
		// a write that waits for the sink is waited for no longer
		(sink as { destroy?: () => void } | undefined)?.destroy?.();
	});
	const hash = createHash("sha256");
	let bytes = 0;
	const progress = progressOf(opts.onBytes);
	const head: Buffer[] = [];
	let headBytes = 0;
	let inspected = opts.inspect === undefined;
	const write = async (chunk: Buffer) => {
		if (sink) await writeTo(sink, chunk);
	};
	try {
		for await (const chunk of restic.stdout) {
			watch.moved();
			hash.update(chunk);
			bytes += chunk.length;
			progress.tick(bytes);
			if (inspected) {
				await write(chunk);
				continue;
			}
			head.push(chunk);
			headBytes += chunk.length;
			if (headBytes < INSPECT_BYTES) continue;
			// the first 2 MiB exactly, before any byte is written
			const first = Buffer.concat(head);
			opts.inspect?.(first.subarray(0, INSPECT_BYTES));
			inspected = true;
			await write(first);
			head.length = 0;
		}
		if (abortError) throw abortError;
		const end = await restic.done;
		if (end.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				safeText(
					resticFailure(
						end.stderr.split("\n").slice(-STDERR_LINES),
						end.code ?? 1,
					),
					secret,
				),
			);
		if (!inspected) {
			// a disk shorter than 2 MiB: all of it is the head
			opts.inspect?.(Buffer.concat(head));
			for (const piece of head) await write(piece);
			head.length = 0;
		}
		progress.flush(bytes);
		// only a dump that ended cleanly ends the sink: a sink that is ended is a disk that is complete
		if (sink) {
			const target = sink;
			if (gone(target)) throw stopped();
			await new Promise<void>((resolve, reject) => {
				target.once("error", reject);
				target.end(() => resolve());
			});
		}
		return { sha256: hash.digest("hex"), bytes };
	} catch (error) {
		restic.kill();
		await reaped(restic);
		throw abortError ?? error;
	} finally {
		watch.stop();
		signal.removeEventListener("abort", onAbort);
	}
}
