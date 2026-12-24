import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { basename, dirname } from "node:path/posix";
import { PassThrough, Readable, Transform, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import {
	type RemoteExit,
	type RemoteProcess,
	SftpClient,
	SftpConnectionError,
	type SftpStat,
	SftpStatusError,
	type SftpWriteOptions,
} from "@neo/host";
import { FILES, NeoError } from "@neo/shared";
import {
	type FilesExecutor,
	type HelperCall,
	HelperUnavailable,
	HelperUnsettled,
} from "./executor.js";
import { PathLocks } from "./locks.js";
import {
	BINARY_SNIFF_BYTES,
	checkName,
	checkPath,
	LIST_MAX_BYTES,
	MAX_EDIT_BYTES,
	partOf,
} from "./ops.js";
import { FsError, type HelperHeader, type HelperRequest } from "./protocol.js";

// The files of a saved ssh server over SFTP (design D10): the file helper's requests answered with its result shapes, so that
// `FilesService` and everything above it work unchanged. One connection per server, shared by all calls and closed when idle.
// The server is somebody else's computer: the client (`@neo/host`) checks every answer, and nothing here retries a failed
// connection (a refused password must never be sent twice): a failed open fails the calls that wait for it, and the next call
// opens again.

const IDLE_MS = 2 * 60_000;
/** After the SFTP side ended, ssh has this long to leave by itself (its exit says why) before it is killed. */
const EXIT_WAIT_MS = 5000;
/** The most entries one delete takes. A larger folder is refused before anything is deleted. */
const REMOVE_MAX_ENTRIES = 100_000;
/** All the paths of one delete together: a server must not fill the memory with long names. */
const REMOVE_MAX_PATH_BYTES = 16 * 1024 * 1024;
/** Requests of one listing or delete that are on their way at once. */
const CONCURRENCY = 8;
/** Shown as the owner and group of a file whose server does not say. */
const NOBODY = 65534;
/** How long `close` waits for the calls it stopped, over the connection that is still there. */
const CLOSE_GRACE_MS = 2000;

const UNSUPPORTED = "Not available for files on servers yet.";

// A request that was sent cannot be taken back. These say, when a call ends before its change is known to be made or not,
// what the owner has to expect.
const MAY_BE_MADE = "It may still be made: look before you try again.";
const MAY_BE_RENAMED = "It may still be renamed: look before you try again.";
const MAY_BE_DELETED = "It may still be deleted: look before you try again.";
const MAY_BE_SAVED =
	"The file may or may not have been saved: look at it before you save again.";
const MAY_BE_UPLOADED =
	"It may or may not have been uploaded: look in the folder before you try again.";
const STILL_SAVING =
	"The save is still going on and may be completed: keep your text and look at the file before you save again.";
const WAS_SAVED = "The file was saved: reload it before you change it again.";
const PARTLY_DELETED = "The folder may be partly deleted.";

/** One sentence after another. */
const and = (first: string, then: string) =>
	`${first.replace(/\.$/, "")}. ${then}`;

export interface SftpExecutorOptions {
	/** Opens the sftp subsystem of the server (`TerminalDriver.openSftp`). Its errors are in the owner's words. */
	open: () => Promise<RemoteProcess>;
	/** What the owner calls the server, for messages. */
	name: string;
	/** The account on the server. */
	user: string;
	/** How long an unused connection is kept (2 minutes). */
	idleMs?: number;
	/** The SFTP client's silence limit (30 s; tests shorten it). */
	timeoutMs?: number;
	/** The most entries of one delete (100 000; tests shorten it). */
	removeMaxEntries?: number;
	/**
	 * Temporary files of neod's that a lost connection left on the server, removed over the next one. Given to the executor
	 * that follows this one for the same account of the same server.
	 */
	leftovers?: Set<string>;
}

export interface SftpExecutor extends FilesExecutor {
	/**
	 * Stops the calls that run, gives them a moment to take their temporary files away, and ends the connection. No call is
	 * taken any more. Resolves when ssh is gone.
	 */
	close(): Promise<void>;
	/** The server has another name. */
	renameServer(name: string): void;
}

interface Connection {
	client: SftpClient;
	remote: RemoteProcess;
}

interface Answer {
	result: Record<string, unknown>;
	body?: Buffer | Readable;
}

interface Job {
	client: SftpClient;
	signal: AbortSignal;
	/** The bytes that follow the request. */
	input: Readable;
	/** The body is on the server's disk: the request's input counts as written from here. */
	stored(): void;
	state: CallState;
}

interface CallState {
	/** What the owner has to be told if the call ends now: set while a change is on its way, or once part of it is made. */
	doubt?: string;
}

/** A promise with its two ends; a rejection nobody waits for is not an error. */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	promise.catch(() => {});
	return { promise, resolve, reject };
}

/** Waits for ssh to leave, and ends it when it does not. */
async function ended(remote: RemoteProcess): Promise<RemoteExit> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(resolve, EXIT_WAIT_MS, undefined);
	});
	const exit = await Promise.race([remote.exited, late]);
	clearTimeout(timer);
	if (exit) return exit;
	remote.kill();
	return remote.exited;
}

const childOf = (dir: string, name: string): string =>
	dir === "/" ? `/${name}` : `${dir}/${name}`;

/** A file of neod's own next to `target`: a random name, so that nothing of the owner's is ever in the way or written over. */
const temporary = (target: string, kind: "save" | "upload"): string =>
	childOf(
		dirname(target),
		`.neo-${kind}-${randomBytes(12).toString("hex")}.part`,
	);
/** The names `temporary` makes. Only these are ever removed later: any other path may be the owner's by then. */
const OWN_TEMPORARY = /\/\.neo-(?:save|upload)-[0-9a-f]{24}\.part$/;

const modeOf = (at: SftpStat): number => (at.permissions ?? 0) & 0o7777;
const mtimeOf = (at: SftpStat): number => (at.mtime ?? 0) * 1000;
const typeOf = (at: SftpStat): "file" | "dir" | "symlink" | "other" =>
	at.kind === "link"
		? "symlink"
		: at.kind === "file" || at.kind === "dir"
			? at.kind
			: "other";

/**
 * What an edit started from. SFTP tells the time in whole seconds, so the content is part of it: two saves within one second
 * that keep the size would otherwise look like none.
 */
const tokenOf = (at: SftpStat, content?: Buffer): string =>
	`${at.mtime ?? 0}:${at.size ?? 0}:${content ? createHash("sha256").update(content).digest("hex").slice(0, 32) : ""}`;

/** The answer when the server refused (a status), for calls that go on without what was asked. */
const without =
	<T>(fallback: T) =>
	(error: unknown): T => {
		if (error instanceof SftpStatusError) return fallback;
		throw error;
	};

/** `lstat`, or with `follow` `stat`; undefined when there is nothing. */
const find = (
	client: SftpClient,
	path: string,
	follow = false,
): Promise<SftpStat | undefined> =>
	(follow ? client.stat(path) : client.lstat(path)).catch((error: unknown) => {
		if (error instanceof SftpStatusError && error.reason === "no-such-file")
			return undefined;
		throw error;
	});

/**
 * Takes away the file a failed "new file" made: only an empty regular file, so that nothing with content is lost (whatever
 * else is at the name by now is not that file). False when it may still be there.
 */
const takeBack = async (client: SftpClient, path: string): Promise<boolean> => {
	try {
		const at = await find(client, path);
		if (at?.kind === "file" && at.size === 0) await client.remove(path);
		return true;
	} catch {
		return false;
	}
};

function assertRegular(at: SftpStat): void {
	if (at.kind === "dir") throw new FsError("IS_DIR", "That is a folder");
	if (at.kind !== "file")
		throw new FsError("INVALID", "That is not a regular file");
}

/** Where a link leads, as the server resolves it. A change goes to that file, and the link stays a link. */
async function linkTarget(client: SftpClient, path: string): Promise<string> {
	const nothing = new FsError("NOT_FOUND", "The link points at nothing");
	const target = checkPath(
		await client.realpath(path).catch((error: unknown) => {
			throw error instanceof SftpStatusError ? nothing : error;
		}),
	);
	const at = await find(client, target);
	if (!at || at.kind === "link") throw nothing;
	return target;
}

async function entryOf(
	client: SftpClient,
	name: string,
	path: string,
	at: SftpStat,
) {
	let link: { target: string; kind: string } | null = null;
	if (at.kind === "link") {
		const target = await client.readlink(path).catch(without(""));
		const through = await client.stat(path).catch(without(undefined));
		link = {
			target,
			kind: !through
				? "broken"
				: through.kind === "dir" || through.kind === "file"
					? through.kind
					: "other",
		};
	}
	return {
		name,
		type: typeOf(at),
		size: at.size ?? 0,
		mtime: mtimeOf(at),
		mode: modeOf(at),
		link,
	};
}

/**
 * Writes `content` as the whole file and waits until the server has it. `opened` is told once the server has the file open:
 * from then on the file is changed. False when the server would not give it the owner and group of `like`.
 */
async function put(
	client: SftpClient,
	path: string,
	content: Buffer,
	options: SftpWriteOptions,
	opened?: () => void,
): Promise<boolean> {
	const file = client.createWriteStream(path, options);
	// an empty write is taken up as soon as the file is open
	if (opened)
		file.write(Buffer.alloc(0), (error) => {
			if (!error) opened();
		});
	file.end(content);
	await finished(file);
	return file.ownerKept;
}

/** What a new file takes over from the one it replaces. */
const likeOf = (at: SftpStat) => ({
	uid: at.uid,
	gid: at.gid,
	mode: modeOf(at),
});

/**
 * `stream`, with its failure told in neod's words. Whoever reads a body logs its error, and a pipeline hands the error of its
 * first stream on as it is: a server's own words must not get that far.
 */
function reworded(
	stream: Readable,
	words: (error: unknown) => Error,
): Readable {
	const out = new PassThrough();
	finished(stream).catch((error: unknown) => out.destroy(words(error)));
	// whoever stops reading stops the transfer
	out.once("close", () => stream.destroy());
	stream.pipe(out);
	return out;
}

/**
 * Resolves when the stream has something to say: the server has opened the file and answered the first read, so that a file
 * that may not be read is refused before anything is answered.
 */
async function firstAnswer(
	stream: Readable,
	signal: AbortSignal,
): Promise<void> {
	// stays: an error between this wait and the pipe must not be thrown at nobody
	stream.on("error", () => {});
	try {
		await once(stream, "readable", { signal });
	} catch (error) {
		stream.destroy();
		throw error;
	}
	// the listener of `readable` is taken off a tick later, and only then does a pipe let the stream flow
	await new Promise((resolve) => setImmediate(resolve));
}

/** A request body that counts as written only when the server has it: the service times the answer from then on. */
function heldInput(input: PassThrough, stored: Promise<void>): Writable {
	const cancelled = () => new HelperUnavailable("The upload was cancelled");
	const stdin = new Writable({
		write(chunk, _encoding, done) {
			if (input.destroyed) return done(cancelled());
			if (input.write(chunk)) return done();
			const go = () => {
				input.off("drain", go);
				input.off("close", go);
				done(input.destroyed ? cancelled() : null);
			};
			input.once("drain", go);
			input.once("close", go);
		},
		final(done) {
			input.end();
			stored.then(() => done(), done);
		},
		destroy(error, done) {
			if (!this.writableFinished) input.destroy(cancelled());
			done(error);
		},
	});
	stdin.on("error", () => {});
	return stdin;
}

export function createSftpExecutor(options: SftpExecutorOptions): SftpExecutor {
	const { user } = options;
	let name = options.name;
	const removeMax = options.removeMaxEntries ?? REMOVE_MAX_ENTRIES;
	let current: Promise<Connection> | undefined;
	let active = 0;
	let idle: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const leftovers = options.leftovers ?? new Set<string>();
	/** The calls that run, for `close`. */
	const running = new Set<{ stop: AbortController; over: Promise<unknown> }>();
	/** Saves of one file in line: a save that was answered as timed out may still be writing it. */
	const saves = new PathLocks();

	/** For the next connection to remove. Refuses every name neod did not make. */
	const remember = (path: string): void => {
		if (OWN_TEMPORARY.test(path)) leftovers.add(path);
	};

	/** Takes away a temporary file of neod's; one that cannot be reached now is remembered. */
	async function discard(client: SftpClient, path: string): Promise<void> {
		try {
			await client.remove(path);
		} catch (error) {
			// an answer (it is not there, it may not be removed) is the end of it
			if (!(error instanceof SftpStatusError)) remember(path);
		}
	}

	const unavailable = (error: unknown): HelperUnavailable =>
		error instanceof HelperUnavailable
			? error
			: new HelperUnavailable(
					error instanceof SftpConnectionError || error instanceof NeoError
						? error.message
						: `The operation failed on ${name}`,
				);

	async function connect(): Promise<Connection> {
		let remote: RemoteProcess;
		try {
			remote = await options.open();
		} catch (error) {
			throw unavailable(error);
		}
		try {
			const client = await SftpClient.open(remote, {
				name,
				timeoutMs: options.timeoutMs,
			});
			return { client, remote };
		} catch (error) {
			// what ssh itself says (no route, a refused key, another host key, no SFTP) tells more than a dropped stream
			const exit = await ended(remote);
			throw exit.failure
				? new HelperUnavailable(exit.failure.message)
				: unavailable(error);
		}
	}

	function connection(): Promise<Connection> {
		if (current) return current;
		const made = connect();
		current = made;
		const forget = () => {
			if (current === made) current = undefined;
		};
		made.then(({ client, remote }) => {
			client.once("close", () => {
				forget();
				void ended(remote);
			});
			for (const path of [...leftovers]) {
				leftovers.delete(path);
				void discard(client, path);
			}
		}, forget);
		return made;
	}

	function disconnect(): Promise<void> {
		clearTimeout(idle);
		const open = current;
		current = undefined;
		if (!open) return Promise.resolve();
		// A connection still being made is seen through: an ssh that is ended before its login counts a saved password as
		// refused (design D5b). Only the client's own limit for the server's hello (30 s) ends one that never gets there, and
		// that attempt then counts as refused: the safe side.
		return open.then(
			async ({ client, remote }) => {
				client.close();
				await ended(remote);
			},
			() => {},
		);
	}

	/** `work` with the connection, which is kept for as long as it runs. */
	async function lease<T>(
		work: (client: SftpClient) => Promise<T>,
	): Promise<T> {
		if (closed)
			throw new HelperUnavailable(`The connection to ${name} is closed`);
		active += 1;
		clearTimeout(idle);
		try {
			return await work((await connection()).client);
		} finally {
			active -= 1;
			if (active === 0 && current) {
				idle = setTimeout(disconnect, options.idleMs ?? IDLE_MS);
				idle.unref();
			}
		}
	}

	/** What a failed request is told as, when the server (or neod) said why; undefined when the connection failed. */
	function refusalOf(error: unknown): FsError | undefined {
		if (error instanceof FsError) return error;
		// the client refuses to send it: too long, or with a NUL
		if (error instanceof RangeError)
			return new FsError("INVALID", "That is not a valid path");
		if (!(error instanceof SftpStatusError)) return undefined;
		switch (error.reason) {
			case "no-such-file":
				return new FsError("NOT_FOUND", "Not found");
			case "permission-denied":
				return new FsError("PERMISSION", `Permission denied for ${user}`);
			case "exists":
				return new FsError("EXISTS", "Already exists");
			case "unsupported":
				// as below: only a sentence of the client's own is repeated
				return new FsError(
					"UNSUPPORTED",
					error.text === "" ? error.message : `${name} does not support that`,
				);
			case "too-large":
				return new FsError("TOO_LARGE", "That is too large");
			default:
				// what the server wrote is not repeated; a sentence of the client's own is
				return new FsError(
					"IO",
					error.text === "" ? error.message : `The operation failed on ${name}`,
				);
		}
	}

	/** Why it failed, in the words of neod. */
	const why = (error: unknown): string =>
		refusalOf(error)?.message ?? unavailable(error).message;

	/**
	 * One step that changes what the owner sees. It is not begun once the call is stopped. When it ends without the server's
	 * word (the connection is gone, the call timed out), the answer says that it may have been made all the same.
	 */
	async function change<T>(
		job: Job,
		doubt: string,
		step: () => Promise<T>,
	): Promise<T> {
		job.signal.throwIfAborted();
		job.state.doubt = doubt;
		try {
			const value = await step();
			job.state.doubt = undefined;
			return value;
		} catch (error) {
			// a refusal is an answer: nothing was changed
			if (refusalOf(error)) {
				job.state.doubt = undefined;
				throw error;
			}
			throw new HelperUnavailable(and(unavailable(error).message, doubt));
		}
	}

	async function list(job: Job, path: string): Promise<Answer> {
		const { client, signal } = job;
		const listing = await client
			.readdir(path, { maxEntries: FILES.LIST_MAX_ENTRIES, signal })
			.catch(async (error: unknown) => {
				// OpenSSH says "no such file" for a file too
				if (error instanceof SftpStatusError) {
					const at = await find(client, path, true);
					if (at && at.kind !== "dir")
						throw new FsError("NOT_DIR", "That is not a folder");
				}
				throw error;
			});
		const all = listing.complete ? listing.entries : listing.partialEntries;
		const skipped = listing.complete ? 0 : listing.skipped;
		let truncated = !listing.complete && listing.cut;
		const entries: Awaited<ReturnType<typeof entryOf>>[] = [];
		let bytes = 0;
		for (
			let i = 0;
			i < all.length && bytes <= LIST_MAX_BYTES;
			i += CONCURRENCY
		) {
			signal.throwIfAborted();
			const batch = await Promise.all(
				all
					.slice(i, i + CONCURRENCY)
					.map((e) => entryOf(client, e.name, childOf(path, e.name), e.attrs)),
			);
			for (const entry of batch) {
				// link targets make entries big: a folder is cut off by size as well as by count, as on a machine
				bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
				if (bytes > LIST_MAX_BYTES) {
					truncated = true;
					break;
				}
				entries.push(entry);
			}
		}
		return {
			result: {
				path,
				entries,
				truncated,
				...(skipped > 0 ? { skipped } : {}),
			},
		};
	}

	async function read(
		{ client }: Job,
		path: string,
		noFollow: boolean,
	): Promise<Answer> {
		const own = await client.lstat(path);
		if (noFollow && own.kind === "link")
			throw new FsError("INVALID", "That is a link");
		const at = own.kind === "link" ? await client.stat(path) : own;
		assertRegular(at);
		const size = at.size ?? 0;
		if (size > MAX_EDIT_BYTES) {
			// opened as well: one that may not be read is refused, not offered as a large file
			await contentOf(client, path, 1);
			return { result: { kind: "toolarge", size } };
		}
		const content = await contentOf(client, path, size);
		if (content.length !== size)
			throw new FsError("INCOMPLETE", "The file changed while it was read");
		if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0))
			return { result: { kind: "binary", size } };
		try {
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
				content,
			);
		} catch {
			return { result: { kind: "encoding", size } };
		}
		return {
			result: {
				kind: "text",
				token: tokenOf(at, content),
				size,
				mtime: mtimeOf(at),
				mode: modeOf(at),
			},
			body: content,
		};
	}

	/** The first `size` bytes of a file (fewer when it has become shorter). */
	async function contentOf(
		client: SftpClient,
		path: string,
		size: number,
	): Promise<Buffer> {
		const chunks: Buffer[] = [];
		// an empty file is opened too: one that may not be read is refused, not shown as empty
		const most = Math.max(size, 1);
		for await (const chunk of client.createReadStream(path, {
			end: most - 1,
			maxBytes: most,
		}))
			chunks.push(chunk as Buffer);
		// a file that says it is empty and is not (`/proc`) opens as empty
		return size === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
	}

	async function write(
		job: Job,
		request: Extract<HelperRequest, { op: "write" }>,
	): Promise<Answer> {
		const { client, input } = job;
		const path = checkPath(request.path);
		if (path === "/") throw new FsError("IS_DIR", "That is a folder");
		if (request.size > MAX_EDIT_BYTES)
			throw new FsError("TOO_LARGE", "That is too large");
		const parts: Buffer[] = [];
		let got = 0;
		for await (const chunk of input) {
			got += (chunk as Buffer).length;
			if (got > request.size)
				throw new FsError("INVALID", "More data than announced");
			parts.push(chunk as Buffer);
		}
		if (got !== request.size)
			throw new FsError(
				"INCOMPLETE",
				"The transfer ended before all data came",
			);
		const content = Buffer.concat(parts);
		try {
			new TextDecoder("utf-8", { fatal: true }).decode(content);
		} catch {
			throw new FsError("INVALID", "The text is not valid UTF-8");
		}
		const own = await find(client, path);
		const target = own?.kind === "link" ? await linkTarget(client, path) : path;
		return saves.run(target, () =>
			save(job, target, content, request.token, request.force === true),
		);
	}

	/** Writes `content` to the file at `target` (never a link), unless it is not what the edit started from. */
	async function save(
		job: Job,
		target: string,
		content: Buffer,
		token: string,
		force: boolean,
	): Promise<Answer> {
		const { client } = job;
		const before = await find(client, target, true);
		const conflict = (now: string | null): Answer => ({
			result: {
				status: "conflict",
				reason: now === null ? "deleted" : "modified",
				token: now,
			},
		});
		if (!before && !force) return conflict(null);
		if (before) {
			assertRegular(before);
			if (!force) {
				const size = before.size ?? 0;
				const now = tokenOf(
					before,
					size > MAX_EDIT_BYTES
						? undefined
						: await contentOf(client, target, size),
				);
				if (now !== token) return conflict(now);
			}
		}
		/** The conflict when somebody else changed the file meanwhile; asked right before it is replaced or written. */
		const changedSince = async (): Promise<Answer | undefined> => {
			if (force || !before) return undefined;
			// `lstat`: a file that has become a link would be written through
			const now = await find(client, target);
			if (
				now?.kind === "file" &&
				now.mtime === before.mtime &&
				now.size === before.size
			)
				return undefined;
			return conflict(now ? tokenOf(now) : null);
		};

		// Replace the file whole where that keeps what it is: a new file next to it, renamed over it. A file whose owner or group
		// a new one cannot be given, one in a folder that may not be written, or a server that cannot rename over a file:
		// written in place.
		let atomic = false;
		if (!before || client.features.posixRename) {
			const tmp = temporary(target, "save");
			try {
				const kept = await put(client, tmp, content, {
					exclusive: true,
					...(before ? { mode: 0o600, like: likeOf(before) } : { mode: 0o666 }),
				});
				if (kept) {
					const changed = await changedSince();
					if (changed) {
						await discard(client, tmp);
						return changed;
					}
					await change(job, MAY_BE_SAVED, () =>
						client.rename(tmp, target, { replace: before !== undefined }),
					);
					atomic = true;
				} else await discard(client, tmp);
			} catch (error) {
				await discard(client, tmp);
				const folderClosed =
					before &&
					error instanceof SftpStatusError &&
					error.reason === "permission-denied";
				if (!folderClosed) throw error;
			}
		}
		if (!atomic) {
			const changed = await changedSince();
			if (changed) return changed;
			await writeInPlace(job, target, content);
		}
		job.state.doubt = WAS_SAVED;
		const after = await client.stat(target).catch((error: unknown) => {
			throw new HelperUnavailable(and(why(error), WAS_SAVED));
		});
		job.state.doubt = undefined;
		return {
			result: {
				status: "saved",
				token: tokenOf(after, content),
				size: after.size ?? 0,
				mtime: mtimeOf(after),
				atomic,
			},
		};
	}

	/**
	 * Writes over the file itself. Once the server has it open the old content is gone, so it is not stopped half-way, and
	 * whatever goes wrong then is told with what it means for the file.
	 */
	async function writeInPlace(
		job: Job,
		target: string,
		content: Buffer,
	): Promise<void> {
		job.signal.throwIfAborted();
		job.state.doubt = STILL_SAVING;
		let opened = false;
		try {
			await put(job.client, target, content, { exclusive: false }, () => {
				opened = true;
			});
		} catch (error) {
			job.state.doubt = undefined;
			// the server refused to open it: nothing was touched
			if (!opened && error instanceof SftpStatusError) throw error;
			const half = `The file on ${name} may be incomplete now: keep your text (do not reload the file) and save it again.`;
			const refusal = refusalOf(error);
			const message = and(why(error), half);
			throw refusal
				? new FsError(refusal.code, message)
				: new HelperUnavailable(message);
		}
	}

	async function create(
		job: Job,
		request: Extract<HelperRequest, { op: "create" }>,
	): Promise<Answer> {
		const { client } = job;
		const path = checkPath(request.path);
		if (path === "/") throw new FsError("EXISTS", "Already exists");
		checkName(basename(path));
		if (request.kind === "dir") {
			await change(job, MAY_BE_MADE, () =>
				client
					.mkdir(path, { mode: request.mode })
					.catch(async (error: unknown) => {
						// the server says only "failure" for a name that is taken
						if (error instanceof SftpStatusError && (await find(client, path)))
							throw new FsError("EXISTS", "Already exists");
						throw error;
					}),
			);
		} else {
			await change(job, MAY_BE_MADE, async () => {
				let opened = false;
				try {
					await put(
						client,
						path,
						Buffer.alloc(0),
						{ exclusive: true, mode: 0o666 },
						() => {
							opened = true;
						},
					);
				} catch (error) {
					// Made by this call and not finished: it does not stay. One try, now: it has the owner's name, so it is never
					// remembered for later, and not touched once the call has been answered.
					if (
						!opened ||
						!(error instanceof SftpStatusError) ||
						job.signal.aborted ||
						(await takeBack(client, path))
					)
						throw error;
					const refusal = refusalOf(error) as FsError;
					throw new FsError(
						refusal.code,
						and(
							refusal.message,
							"An empty file may have stayed under that name.",
						),
					);
				}
			});
		}
		return { result: {} };
	}

	async function rename(
		job: Job,
		request: Extract<HelperRequest, { op: "rename" }>,
	): Promise<Answer> {
		const { client } = job;
		const from = checkPath(request.from);
		const to = checkPath(request.to);
		if (from === "/" || to === "/")
			throw new FsError("INVALID", "The root folder cannot be renamed");
		checkName(basename(to));
		if (from === to) throw new FsError("INVALID", "The name did not change");
		if (to.startsWith(`${from}/`))
			throw new FsError("INVALID", "A folder cannot be moved into itself");
		await client.lstat(from);
		// looked at first: not every server refuses to rename over a file
		if (await find(client, to)) throw new FsError("EXISTS", "Already exists");
		await change(job, MAY_BE_RENAMED, () =>
			client.rename(from, to, { replace: false }),
		);
		return { result: {} };
	}

	/**
	 * Deletes a folder with everything in it. SFTP has no way to hold on to a folder, so it is walked by name: links are never
	 * entered, and each folder has to be where it was found (no part of its path turned into a link) before it is listed and
	 * again before anything in it is deleted. The whole tree is looked at first: a refusal deletes nothing.
	 */
	async function removeTree(job: Job, root: string): Promise<void> {
		const { client, signal } = job;
		const above = dirname(root);
		const aboveReal = checkPath(await client.realpath(above));
		const device = client.features.statvfs
			? (await client.statvfs(above)).fsid
			: undefined;
		const folders = [
			{
				path: root,
				real: childOf(aboveReal, basename(root)),
				files: [] as string[],
			},
		];
		// only the name the owner gave is repeated, never one the server's listing made up
		const called = (folder: { path: string }) =>
			folder.path === root
				? basename(root)
				: `A folder inside ${basename(root)}`;
		const assertStill = async (folder: { path: string; real: string }) => {
			const at = await client.lstat(folder.path);
			if (
				at.kind !== "dir" ||
				(await client.realpath(folder.path)) !== folder.real
			)
				throw new FsError(
					"INVALID",
					`${called(folder)} was changed while it was deleted`,
				);
		};
		const tooMany = () =>
			new FsError(
				"TOO_LARGE",
				`The folder holds more than ${removeMax.toLocaleString("en-US")} items, so nothing was deleted. Delete it in a terminal.`,
			);
		let entries = 0;
		let bytes = 0;
		for (const folder of folders) {
			signal.throwIfAborted();
			await assertStill(folder);
			if (
				device !== undefined &&
				(await client.statvfs(folder.path)).fsid !== device
			)
				throw new FsError(
					"INVALID",
					`${called(folder)} is another file system (a mount point), so nothing was deleted`,
				);
			const listing = await client.readdir(folder.path, {
				maxEntries: removeMax - entries,
				signal,
			});
			await assertStill(folder);
			if (!listing.complete) {
				if (listing.cut) throw tooMany();
				throw new FsError(
					"INVALID",
					`${called(folder)} holds names that cannot be handled here (control characters, or not UTF-8), so nothing was deleted. Delete it in a terminal.`,
				);
			}
			for (const entry of listing.entries) {
				const path = childOf(folder.path, entry.name);
				bytes += Buffer.byteLength(path);
				entries += 1;
				if (entries > removeMax || bytes > REMOVE_MAX_PATH_BYTES)
					throw tooMany();
				// the listing's word is enough to delete a name, not to go into it
				const kind =
					entry.attrs.kind === "dir" || entry.attrs.kind === "unknown"
						? (await client.lstat(path)).kind
						: entry.attrs.kind;
				if (kind === "dir")
					folders.push({
						path,
						real: childOf(folder.real, entry.name),
						files: [],
					});
				else folder.files.push(path);
			}
		}
		let begun = false;
		/** Asked before every request that deletes. */
		const next = () => {
			signal.throwIfAborted();
			begun = true;
			job.state.doubt = PARTLY_DELETED;
		};
		try {
			// found folder by folder, level by level: backwards, every folder is empty when its turn comes
			for (const folder of folders.reverse()) {
				signal.throwIfAborted();
				await assertStill(folder);
				for (let i = 0; i < folder.files.length; i += CONCURRENCY) {
					next();
					await Promise.all(
						folder.files
							.slice(i, i + CONCURRENCY)
							.map((path) => client.remove(path)),
					);
				}
				next();
				await client.rmdir(folder.path);
			}
		} catch (error) {
			if (!begun) throw error;
			const refusal = refusalOf(error);
			const message = `${why(error)}; the folder may be partly deleted`;
			throw refusal
				? new FsError(refusal.code, message)
				: new HelperUnavailable(message);
		}
	}

	async function remove(
		job: Job,
		request: Extract<HelperRequest, { op: "remove" }>,
	): Promise<Answer> {
		const { client } = job;
		const path = checkPath(request.path);
		if (path === "/")
			throw new FsError("INVALID", "The root folder cannot be deleted");
		const at = await client.lstat(path);
		if (at.kind !== "dir") {
			// a link goes, never what it points at
			await change(job, MAY_BE_DELETED, () => client.remove(path));
		} else if (request.recursive === true) {
			await removeTree(job, path);
		} else {
			await change(job, MAY_BE_DELETED, () =>
				client.rmdir(path).catch(async (error: unknown) => {
					if (error instanceof SftpStatusError) {
						const left = await client
							.readdir(path, { maxEntries: 1 })
							.catch(without(undefined));
						if (left && (!left.complete || left.entries.length > 0))
							throw new FsError("NOT_EMPTY", "The folder is not empty");
					}
					throw error;
				}),
			);
		}
		return { result: {} };
	}

	async function upload(
		job: Job,
		request: Extract<HelperRequest, { op: "upload" }>,
	): Promise<Answer> {
		const { client, input, signal, stored } = job;
		const dir = checkPath(request.dir);
		const fileName = checkName(request.name);
		const { size, maxBytes } = request;
		if (!Number.isSafeInteger(size) || size < 0)
			throw new FsError("INVALID", "That is not a valid size");
		if (size > maxBytes) throw new FsError("TOO_LARGE", "That is too large");
		const overwrite = request.overwrite === true;
		if ((await client.stat(dir)).kind !== "dir")
			throw new FsError("NOT_DIR", "That is not a folder");
		const dest = childOf(dir, fileName);
		const existing = await find(client, dest);
		if (existing?.kind === "dir")
			throw new FsError("IS_DIR", "A folder with that name exists");
		if (existing && !overwrite) throw new FsError("EXISTS", "Already exists");
		let target = dest;
		/** What is replaced. */
		let replaced: SftpStat | undefined;
		if (existing) {
			// replacing a link replaces what it points at
			if (existing.kind === "link") target = await linkTarget(client, dest);
			replaced = await client.stat(target);
			assertRegular(replaced);
			if (!client.features.posixRename)
				throw new FsError(
					"UNSUPPORTED",
					`${name} cannot replace a file in one step. Delete the old one first, or upload under another name.`,
				);
		}
		let received = 0;
		const count = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				received += chunk.length;
				if (received > size)
					done(new FsError("INVALID", "More data than announced"));
				else done(null, chunk);
			},
		});
		const tmp = temporary(target, "upload");
		try {
			// `pipeline` is done at the file's `finish` only: every byte is written, flushed and closed (never a write callback,
			// which says "success" for a chunk that a cancel cut short)
			await pipeline(
				input,
				count,
				// owner, group and mode of what it replaces; a server that refuses the first two leaves the account's own
				client.createWriteStream(tmp, {
					exclusive: true,
					...(replaced
						? { mode: 0o600, like: likeOf(replaced) }
						: { mode: 0o666 }),
				}),
				{ signal },
			);
			if (received !== size)
				throw new FsError(
					"INCOMPLETE",
					"The upload ended before all data came",
				);
			stored();
			const replace =
				existing !== undefined || (overwrite && client.features.posixRename);
			// looked at first: not every server refuses to rename over a file
			if (!replace && (await find(client, target)))
				throw new FsError("EXISTS", "Already exists");
			await change(job, MAY_BE_UPLOADED, () =>
				client.rename(tmp, target, { replace }),
			);
		} catch (error) {
			await discard(client, tmp);
			throw error;
		}
		return { result: { size, name: fileName } };
	}

	async function download(
		{ client, signal }: Job,
		request: Extract<HelperRequest, { op: "download" }>,
	): Promise<Answer> {
		const path = checkPath(request.path);
		const at = await client.stat(path);
		assertRegular(at);
		const total = at.size ?? 0;
		const part =
			request.range === undefined
				? { start: 0, size: total }
				: partOf(request.range, total);
		const { start, size } = part ?? { start: 0, size: 0 };
		// Opened before anything is answered; with nothing to send, one byte is asked for to that end.
		const stream = client.createReadStream(
			path,
			size === 0
				? { end: 0, maxBytes: 1 }
				: { start, end: start + size - 1, maxBytes: size },
		);
		await firstAnswer(stream, signal);
		if (size === 0) stream.destroy();
		return {
			result: {
				size,
				total,
				start,
				unsatisfiable: part === null,
				mtime: mtimeOf(at),
				name: path === "/" ? "" : basename(path),
			},
			body: size === 0 ? Buffer.alloc(0) : stream,
		};
	}

	/** What each request does; undefined for the ones a server's files do not have. */
	function handlerOf(
		request: HelperRequest,
	): ((job: Job) => Promise<Answer>) | undefined {
		// a confinement is the host helper's to hold, and there is none here
		if (request.confineTo !== undefined) return undefined;
		switch (request.op) {
			case "home":
				return async ({ client }) => ({
					result: { home: checkPath(await client.realpath(".")), user },
				});
			case "list":
				return (job) => list(job, checkPath(request.path));
			case "stat":
			case "info":
				return async ({ client }) => {
					const path = checkPath(request.path);
					const at = await client.lstat(path);
					const entry = await entryOf(
						client,
						path === "/" ? "/" : basename(path),
						path,
						at,
					);
					return {
						result:
							request.op === "stat"
								? entry
								: {
										...entry,
										uid: at.uid ?? NOBODY,
										gid: at.gid ?? NOBODY,
										// SFTP 3 tells numbers only
										owner: null,
										group: null,
									},
					};
				};
			case "read":
				return (job) =>
					read(job, checkPath(request.path), request.noFollow === true);
			case "write":
				return (job) => write(job, request);
			case "create":
				return (job) => create(job, request);
			case "rename":
				return (job) => rename(job, request);
			case "remove":
				return (job) => remove(job, request);
			case "upload":
				return (job) => upload(job, request);
			case "download":
				return (job) => download(job, request);
			case "statfs":
				return async ({ client }) => {
					const path = checkPath(request.path);
					await client.stat(path);
					const space = await client.statvfs(path);
					return {
						result: {
							freeBytes: space.availableBytes,
							totalBytes: space.totalBytes,
							dev: space.fsid,
						},
					};
				};
			default:
				return undefined;
		}
	}

	function run(
		handler: (job: Job) => Promise<Answer>,
		isUpload: boolean,
	): HelperCall {
		const stop = new AbortController();
		const input = new PassThrough();
		const body = new PassThrough();
		// a call that is stopped destroys both, whoever still listens
		input.on("error", () => {});
		body.on("error", () => {});
		const stored = deferred<void>();
		const header = deferred<HelperHeader>();
		const stdin = isUpload ? heldInput(input, stored.promise) : input;
		const state: CallState = {};
		let answered = false;
		const exited = lease(async (client) => {
			stop.signal.throwIfAborted();
			const reply = await handler({
				client,
				signal: stop.signal,
				input,
				stored: () => stored.resolve(),
				state,
			});
			answered = true;
			header.resolve({ ok: true, result: reply.result });
			if (reply.body instanceof Readable)
				await pipeline(
					reworded(
						reply.body,
						(error) => refusalOf(error) ?? unavailable(error),
					),
					body,
					{ signal: stop.signal },
				);
			else body.end(reply.body);
			return 0;
		})
			.catch((error: unknown) => {
				// a pipe that was stopped says only that; why it was stopped says more
				const cause =
					error instanceof Error && error.name === "AbortError"
						? (stop.signal.reason ?? error)
						: error;
				const refusal = refusalOf(cause);
				if (!answered && refusal) {
					answered = true;
					header.resolve({
						ok: false,
						code: refusal.code,
						message: refusal.message,
					});
					body.end();
				} else {
					answered = true;
					const lost = unavailable(cause);
					header.reject(lost);
					// whoever reads the body logs its error: nothing of the server's may be in it
					body.destroy(refusal ?? lost);
				}
				return 1;
			})
			.finally(() => {
				stored.reject(new HelperUnavailable("The upload was not stored"));
				// a refused upload: nothing more is read from the request
				if (isUpload) setImmediate(() => stdin.destroy());
			});
		const call = { stop, over: exited };
		running.add(call);
		void exited.finally(() => running.delete(call));
		return {
			header: header.promise,
			body,
			stdin,
			exited,
			abort() {
				const reason = new HelperUnavailable("The call was stopped");
				stop.abort(reason);
				header.reject(
					state.doubt === undefined ? reason : new HelperUnsettled(state.doubt),
				);
				input.destroy();
				body.destroy();
			},
		};
	}

	return {
		async start(request) {
			const handler = handlerOf(request);
			if (handler) return run(handler, request.op === "upload");
			return {
				header: Promise.resolve({
					ok: false,
					code: "UNSUPPORTED",
					message: UNSUPPORTED,
				}),
				body: Readable.from([]),
				stdin: new PassThrough(),
				exited: Promise.resolve(0),
				abort() {},
			};
		},
		async close() {
			closed = true;
			const reason = new HelperUnavailable(
				`The connection to ${name} is closed`,
			);
			const left = [...running].map((call) => {
				call.stop.abort(reason);
				return call.over;
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.all(left),
				new Promise((resolve) => {
					timer = setTimeout(resolve, CLOSE_GRACE_MS);
				}),
			]);
			clearTimeout(timer);
			await disconnect();
		},
		renameServer(next) {
			name = next;
		},
	};
}
