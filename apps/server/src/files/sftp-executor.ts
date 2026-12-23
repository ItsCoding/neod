import { createHash, randomBytes } from "node:crypto";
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
} from "@neo/host";
import { FILES, NeoError } from "@neo/shared";
import {
	type FilesExecutor,
	type HelperCall,
	HelperUnavailable,
} from "./executor.js";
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

const UNSUPPORTED = "Not available for files on servers yet.";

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
}

export interface SftpExecutor extends FilesExecutor {
	/** Ends the connection: calls that still run on it fail, and none is taken any more. Resolves when ssh is gone. */
	close(): Promise<void>;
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
const temporary = (target: string, prefix: string): string =>
	childOf(dirname(target), `${prefix}${randomBytes(12).toString("hex")}.part`);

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

/** Writes `content` as the whole file and waits until the server has it. */
async function put(
	client: SftpClient,
	path: string,
	content: Buffer,
	options: { exclusive: boolean; mode?: number },
): Promise<void> {
	const file = client.createWriteStream(path, options);
	file.end(content);
	await finished(file);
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
	const { name, user } = options;
	const removeMax = options.removeMaxEntries ?? REMOVE_MAX_ENTRIES;
	let current: Promise<Connection> | undefined;
	let active = 0;
	let idle: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	/** Temporary files a lost connection left on the server: removed over the next one. */
	const leftovers = new Set<string>();

	/** Takes away a temporary file of neod's; one that cannot be reached now is remembered. */
	async function discard(client: SftpClient, path: string): Promise<void> {
		try {
			await client.remove(path);
		} catch (error) {
			// an answer (it is not there, it may not be removed) is the end of it
			if (!(error instanceof SftpStatusError)) leftovers.add(path);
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
		// refused (design D5b).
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
				return new FsError("UNSUPPORTED", error.message);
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
		let truncated = !listing.complete;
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
		return { result: { path, entries, truncated } };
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
		if (size > MAX_EDIT_BYTES) return { result: { kind: "toolarge", size } };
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
		if (size === 0) return Buffer.alloc(0);
		const chunks: Buffer[] = [];
		for await (const chunk of client.createReadStream(path, {
			end: size - 1,
			maxBytes: size,
		}))
			chunks.push(chunk as Buffer);
		return Buffer.concat(chunks);
	}

	async function write(
		{ client, input }: Job,
		request: Extract<HelperRequest, { op: "write" }>,
	): Promise<Answer> {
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
		const force = request.force === true;
		const own = await find(client, path);
		const target = own?.kind === "link" ? await linkTarget(client, path) : path;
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
				if (now !== request.token) return conflict(now);
			}
		}

		// Replace the file whole where that keeps what it is: a new file next to it, renamed over it. A file of another account
		// or group, one in a folder that may not be written, or a server that cannot rename over a file: written in place.
		let atomic = false;
		if (!before || client.features.posixRename) {
			const tmp = temporary(target, ".neo-save-");
			try {
				await put(client, tmp, content, {
					exclusive: true,
					mode: before ? 0o600 : 0o666,
				});
				const made = before ? await client.lstat(tmp) : undefined;
				if (!before || (made?.uid === before.uid && made?.gid === before.gid)) {
					if (before) {
						await client.chmod(tmp, modeOf(before));
						// the last look before the swap
						const now = await find(client, target, true);
						if (
							!force &&
							(!now || now.mtime !== before.mtime || now.size !== before.size)
						) {
							await discard(client, tmp);
							return conflict(now ? tokenOf(now) : null);
						}
					}
					await client.rename(tmp, target, {
						replace: before !== undefined,
					});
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
		if (!atomic) await put(client, target, content, { exclusive: false });
		const after = await client.stat(target);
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

	async function create(
		{ client }: Job,
		request: Extract<HelperRequest, { op: "create" }>,
	): Promise<Answer> {
		const path = checkPath(request.path);
		if (path === "/") throw new FsError("EXISTS", "Already exists");
		checkName(basename(path));
		if (request.kind === "dir") {
			await client
				.mkdir(path, { mode: request.mode })
				.catch(async (error: unknown) => {
					// the server says only "failure" for a name that is taken
					if (error instanceof SftpStatusError && (await find(client, path)))
						throw new FsError("EXISTS", "Already exists");
					throw error;
				});
		} else {
			await put(client, path, Buffer.alloc(0), {
				exclusive: true,
				mode: 0o666,
			});
		}
		return { result: {} };
	}

	async function rename(
		{ client }: Job,
		request: Extract<HelperRequest, { op: "rename" }>,
	): Promise<Answer> {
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
		await client.rename(from, to, { replace: false });
		return { result: {} };
	}

	/**
	 * Deletes a folder with everything in it. SFTP has no way to hold on to a folder, so it is walked by name: links are never
	 * entered, and each folder has to be where it was found (no part of its path turned into a link) before it is listed and
	 * again before anything in it is deleted. The whole tree is looked at first: a refusal deletes nothing.
	 */
	async function removeTree(
		{ client, signal }: Job,
		root: string,
	): Promise<void> {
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
		const assertStill = async (folder: { path: string; real: string }) => {
			const at = await client.lstat(folder.path);
			if (
				at.kind !== "dir" ||
				(await client.realpath(folder.path)) !== folder.real
			)
				throw new FsError(
					"INVALID",
					`${basename(folder.path)} was changed while it was deleted`,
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
					`${basename(folder.path)} is another file system (a mount point), so nothing was deleted`,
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
					`${basename(folder.path)} holds names that cannot be handled here (control characters, or not UTF-8), so nothing was deleted. Delete it in a terminal.`,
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
		try {
			// found folder by folder, level by level: backwards, every folder is empty when its turn comes
			for (const folder of folders.reverse()) {
				signal.throwIfAborted();
				await assertStill(folder);
				for (let i = 0; i < folder.files.length; i += CONCURRENCY) {
					signal.throwIfAborted();
					await Promise.all(
						folder.files
							.slice(i, i + CONCURRENCY)
							.map((path) => client.remove(path)),
					);
				}
				await client.rmdir(folder.path);
			}
		} catch (error) {
			const refusal = refusalOf(error);
			if (!refusal) throw error;
			throw new FsError(
				refusal.code,
				`${refusal.message}; the folder may be partly deleted`,
			);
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
			await client.remove(path);
		} else if (request.recursive === true) {
			await removeTree(job, path);
		} else {
			await client.rmdir(path).catch(async (error: unknown) => {
				if (error instanceof SftpStatusError) {
					const left = await client
						.readdir(path, { maxEntries: 1 })
						.catch(without(undefined));
					if (left && (!left.complete || left.entries.length > 0))
						throw new FsError("NOT_EMPTY", "The folder is not empty");
				}
				throw error;
			});
		}
		return { result: {} };
	}

	async function upload(
		{ client, input, signal, stored }: Job,
		request: Extract<HelperRequest, { op: "upload" }>,
	): Promise<Answer> {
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
		let keep: number | undefined;
		if (existing) {
			// replacing a link replaces what it points at
			if (existing.kind === "link") target = await linkTarget(client, dest);
			const at = await client.stat(target);
			assertRegular(at);
			keep = modeOf(at);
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
		const tmp = temporary(target, ".neo-upload-");
		try {
			// `pipeline` is done at the file's `finish` only: every byte is written, flushed and closed (never a write callback,
			// which says "success" for a chunk that a cancel cut short)
			await pipeline(
				input,
				count,
				client.createWriteStream(tmp, {
					exclusive: true,
					mode: keep === undefined ? 0o666 : 0o600,
				}),
				{ signal },
			);
			if (received !== size)
				throw new FsError(
					"INCOMPLETE",
					"The upload ended before all data came",
				);
			stored();
			if (keep !== undefined) await client.chmod(tmp, keep);
			signal.throwIfAborted();
			const replace =
				existing !== undefined || (overwrite && client.features.posixRename);
			// looked at first: not every server refuses to rename over a file
			if (!replace && (await find(client, target)))
				throw new FsError("EXISTS", "Already exists");
			await client.rename(tmp, target, { replace });
		} catch (error) {
			await discard(client, tmp);
			throw error;
		}
		return { result: { size, name: fileName } };
	}

	async function download(
		{ client }: Job,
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
		return {
			result: {
				size,
				total,
				start,
				unsatisfiable: part === null,
				mtime: mtimeOf(at),
				name: path === "/" ? "" : basename(path),
			},
			body:
				size === 0
					? Buffer.alloc(0)
					: client.createReadStream(path, {
							start,
							end: start + size - 1,
							maxBytes: size,
						}),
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
		let answered = false;
		const exited = lease(async (client) => {
			stop.signal.throwIfAborted();
			const reply = await handler({
				client,
				signal: stop.signal,
				input,
				stored: () => stored.resolve(),
			});
			answered = true;
			header.resolve({ ok: true, result: reply.result });
			if (reply.body instanceof Readable)
				await pipeline(reply.body, body, { signal: stop.signal });
			else body.end(reply.body);
			return 0;
		})
			.catch((error: unknown) => {
				const refusal = refusalOf(error);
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
					header.reject(unavailable(error));
					body.destroy(error as Error);
				}
				return 1;
			})
			.finally(() => {
				stored.reject(new HelperUnavailable("The upload was not stored"));
				// a refused upload: nothing more is read from the request
				if (isUpload) setImmediate(() => stdin.destroy());
			});
		return {
			header: header.promise,
			body,
			stdin,
			exited,
			abort() {
				const reason = new HelperUnavailable("The call was stopped");
				stop.abort(reason);
				header.reject(reason);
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
		close() {
			closed = true;
			return disconnect();
		},
	};
}
