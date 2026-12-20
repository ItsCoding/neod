import {
	constants,
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	rename,
	rm,
	statfs,
	unlink,
} from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { join } from "node:path";
import {
	BAD_REQUEST,
	DIR_MODE,
	type EntryType,
	FILE_MODE,
	FilesError,
	type HealthReply,
	idOf,
	type ListEntry,
	MAX_DEPTH,
	NOT_A_FILE,
	pathParts,
	type SlotSpec,
	type StatReply,
	TREES,
	type Tree,
	type WalkEntry,
} from "./protocol.js";

/**
 * Added to every open of a path that may exist already: never follow a link, and never wait for the other end of a FIFO that a
 * share writer put there (the open then returns at once and the file is refused for not being a regular file).
 */
const NOFOLLOW = constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** The biggest JSON body the process accepts (a folder of 100 000 files is a few MiB of paths). */
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export interface FilesServerOptions {
	/** The folder of the Drop root as this process sees it (`/drop/root` under systemd). */
	root: string;
	/** The folder of the staging area (`/drop/staging`). */
	staging: string;
}

/**
 * The file operations of Drop, served over HTTP on a unix socket. Every path is relative to one of two trees and is checked
 * here: nothing absolute, no `..`, every folder above the target looked at with `lstat` and refused when it is a link, every
 * file opened with O_NOFOLLOW. Under systemd the process is also confined to the two folders (see
 * install/units/neo-drop-files.service), so even a swap that wins a race between a check and the call that follows can only
 * reach the Drop root or the staging folder, never anything else of neo's. The checks are defence in depth.
 */
export class FilesServer {
	private roots: Record<Tree, string>;
	private readonly http: Server;

	constructor(options: FilesServerOptions) {
		this.roots = { root: options.root, staging: options.staging };
		this.http = createServer((req, res) => {
			void this.handle(req, res);
		});
		// A request may take as long as a 50 GiB copy, so it has no overall limit; one that never finishes its headers is dropped.
		this.http.requestTimeout = 0;
		this.http.headersTimeout = 30_000;
		this.http.keepAliveTimeout = 5_000;
	}

	/** Points the trees somewhere else (only the in-process mode does this; under systemd the unit is restarted). */
	retarget(options: FilesServerOptions): void {
		this.roots = { root: options.root, staging: options.staging };
	}

	listen(socketPath: string): Promise<void> {
		return new Promise((resolve, reject) => {
			this.http.once("error", reject);
			this.http.listen(socketPath, () => {
				this.http.off("error", reject);
				resolve();
			});
		});
	}

	/** Starts listening without waiting (a unix socket is bound before `listen` returns; connections queue). */
	listenNow(socketPath: string): void {
		this.http.listen(socketPath);
	}

	unref(): void {
		this.http.unref();
	}

	close(): Promise<void> {
		return new Promise((resolve) => {
			this.http.close(() => resolve());
			this.http.closeAllConnections();
		});
	}

	async health(): Promise<HealthReply> {
		const [root, staging] = await Promise.all(
			TREES.map(async (tree) => idOf(await statDir(this.roots[tree]))),
		);
		return { ok: true, root: root as string, staging: staging as string };
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// HTTP

	private async handle(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		try {
			const url = new URL(req.url ?? "/", "http://files");
			const route = `${req.method} ${url.pathname}`;
			switch (route) {
				case "GET /health":
					return sendJson(res, 200, await this.health());
				case "POST /stat": {
					const b = await readJson(req);
					return sendJson(res, 200, await this.stat(tree(b), str(b, "path")));
				}
				case "POST /list": {
					const b = await readJson(req);
					return sendJson(res, 200, {
						entries: await this.list(tree(b), str(b, "path")),
					});
				}
				case "POST /mkdir": {
					const b = await readJson(req);
					await this.mkdir(tree(b), str(b, "path"), b.parents === true);
					return sendJson(res, 200, {});
				}
				case "PUT /write":
					return sendJson(res, 200, await this.write(req, url));
				case "PUT /write-slots":
					return sendJson(res, 200, await this.writeSlots(req));
				case "POST /trim": {
					const b = await readJson(req);
					await this.trim(tree(b), str(b, "dir"), slotList(b, "files"));
					return sendJson(res, 200, {});
				}
				case "POST /verify": {
					const b = await readJson(req);
					return sendJson(
						res,
						200,
						await this.verify(tree(b), str(b, "dir"), slotList(b, "files")),
					);
				}
				case "POST /read": {
					const b = await readJson(req);
					return await this.read(res, tree(b), str(b, "path"), b);
				}
				case "POST /rename": {
					const b = await readJson(req);
					await this.rename(tree(b), str(b, "from"), str(b, "to"));
					return sendJson(res, 200, {});
				}
				case "POST /copyTree": {
					const b = await readJson(req);
					return sendJson(
						res,
						200,
						await this.copyTree(str(b, "from"), str(b, "to")),
					);
				}
				case "POST /rmTree": {
					const b = await readJson(req);
					return sendJson(res, 200, {
						removed: await this.rmTree(tree(b), str(b, "path")),
					});
				}
				case "POST /statfs": {
					const b = await readJson(req);
					return sendJson(res, 200, await this.statfs(tree(b)));
				}
				case "POST /walk": {
					const b = await readJson(req);
					return sendJson(res, 200, await this.walk(tree(b), str(b, "path")));
				}
				default:
					throw new FilesError("ENOROUTE", "No such operation", 404);
			}
		} catch (error) {
			// The caller may still be sending its body: take the rest before answering, so the answer is not lost to a reset.
			await drain(req);
			sendError(res, error);
		}
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// Paths

	/**
	 * The absolute path of `rel` in `tree`, after looking at every folder above it: each must exist, be a real folder and not a
	 * link (`ELOOP`). The last part is not looked at: the operation that follows deals with it (and never follows a link).
	 */
	private async locate(
		treeName: Tree,
		rel: string,
		allowEmpty = false,
	): Promise<string> {
		const parts = pathParts(rel, allowEmpty);
		const base = this.roots[treeName];
		let current = base;
		for (const part of parts.slice(0, -1)) {
			current = join(current, part);
			await assertRealDir(current);
		}
		return parts.length === 0 ? base : join(base, ...parts);
	}

	/** Makes every folder of `parts` below `base` that does not exist yet; each that does must be a real folder. */
	private async makeParents(
		base: string,
		parts: string[],
		seen?: Set<string>,
	): Promise<string> {
		let current = base;
		for (let i = 0; i < parts.length; i++) {
			current = join(current, parts[i] as string);
			const key = parts.slice(0, i + 1).join("/");
			if (seen?.has(key)) continue;
			let info = await lstat(current).catch(missingToUndefined);
			if (!info) {
				await mkdir(current, { mode: DIR_MODE }).catch((error: unknown) => {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				});
				info = await lstat(current);
			}
			assertDir(info);
			seen?.add(key);
		}
		return current;
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// Operations

	private async stat(treeName: Tree, rel: string): Promise<StatReply> {
		const abs = await this.locate(treeName, rel, true);
		return statReply(await lstat(abs));
	}

	private async list(treeName: Tree, rel: string): Promise<ListEntry[]> {
		const abs = await this.locate(treeName, rel, true);
		assertDir(await lstat(abs));
		const out: ListEntry[] = [];
		for (const name of await readdir(abs)) {
			// A name that vanishes between the listing and the lstat was removed meanwhile: it is not listed.
			const info = await lstat(join(abs, name)).catch(missingToUndefined);
			if (!info) continue;
			const reply = statReply(info);
			out.push({
				name,
				type: reply.type,
				size: reply.size,
				mtimeMs: reply.mtimeMs,
			});
		}
		return out;
	}

	private async mkdir(
		treeName: Tree,
		rel: string,
		parents: boolean,
	): Promise<void> {
		const parts = pathParts(rel);
		const base = this.roots[treeName];
		if (parents) {
			await this.makeParents(base, parts);
			return;
		}
		const abs = await this.locate(treeName, rel);
		await mkdir(abs, { mode: DIR_MODE });
	}

	/**
	 * Writes the request body to one file. Without `offset` the file is new (O_EXCL: it must not exist, a link in its place is
	 * refused) and is synced at the end. With `offset` the file is created if it is missing and the bytes go in at that position;
	 * `truncate=1` first cuts the file back to `offset`, so a failed earlier attempt leaves nothing behind. Never follows a link.
	 */
	private async write(
		req: IncomingMessage,
		url: URL,
	): Promise<{ written: number }> {
		const rel = url.searchParams.get("path") ?? "";
		const treeName = treeOf(url.searchParams.get("tree"));
		const offsetParam = url.searchParams.get("offset");
		const offset = offsetParam === null ? undefined : wholeNumber(offsetParam);
		const parts = pathParts(rel);
		const base = this.roots[treeName];
		let abs: string;
		if (url.searchParams.get("parents") === "1") {
			const dir = await this.makeParents(base, parts.slice(0, -1));
			abs = join(dir, parts[parts.length - 1] as string);
		} else {
			abs = await this.locate(treeName, rel);
		}
		const flags =
			offset === undefined
				? constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW
				: constants.O_WRONLY | constants.O_CREAT | NOFOLLOW;
		const handle = await open(abs, flags, FILE_MODE);
		let written = 0;
		try {
			const info = await handle.stat();
			if (!info.isFile()) throw new FilesError(NOT_A_FILE, "Not a file");
			if (offset !== undefined && url.searchParams.get("truncate") === "1") {
				if (info.size > offset) await handle.truncate(offset);
			}
			let at = offset ?? 0;
			for await (const piece of req) {
				const buf = piece as Buffer;
				await writeAll(handle, buf, at);
				at += buf.length;
				written += buf.length;
			}
			if (offset === undefined) await handle.sync();
		} finally {
			await handle.close();
		}
		return { written };
	}

	/**
	 * The chunk of an upload: one body that is a JSON header (the upload's folder, where in the concatenation of its files the
	 * chunk starts, and the files from there on) followed by the bytes. The bytes are written into the files in order; a file the
	 * chunk reaches is created (and its folders made), one it ends in is continued at the right position. More bytes than the
	 * files hold is EFBIG. Every file is opened with O_NOFOLLOW below folders that were looked at.
	 */
	private async writeSlots(req: IncomingMessage): Promise<{ written: number }> {
		const { head, data } = await readFrame(req);
		const treeName = tree(head);
		const dir = str(head, "dir");
		const pos0 = num(head, "pos");
		const slots = placedSlots(head);
		const dirParts = pathParts(dir);
		const base = this.roots[treeName];
		const filesDir = await this.makeParents(base, dirParts);
		const seenBelow = new Set<string>();
		let pos = pos0;
		let index = firstSlotAt(slots, pos);
		let handle: FileHandle | undefined;
		let handleIndex = -1;
		let written = 0;
		const close = async () => {
			const h = handle;
			handle = undefined;
			handleIndex = -1;
			await h?.close();
		};
		try {
			for await (const piece of data) {
				const buf = piece;
				let done = 0;
				while (done < buf.length) {
					while (index < slots.length && slotEnd(slots[index]) <= pos) index++;
					const slot = slots[index];
					if (!slot) throw new FilesError("EFBIG", "More bytes than declared");
					if (!handle || handleIndex !== index) {
						await close();
						const parts = pathParts(slot.path);
						const parent = await this.makeParents(
							filesDir,
							parts.slice(0, -1),
							seenBelow,
						);
						handle = await open(
							join(parent, parts[parts.length - 1] as string),
							constants.O_WRONLY | constants.O_CREAT | NOFOLLOW,
							FILE_MODE,
						);
						const info = await handle.stat();
						if (!info.isFile()) throw new FilesError("ELOOP", "Not a file");
						handleIndex = index;
					}
					const n = Math.min(slotEnd(slot) - pos, buf.length - done);
					await writeAll(
						handle,
						buf.subarray(done, done + n),
						pos - slot.start,
					);
					pos += n;
					done += n;
					written += n;
				}
			}
		} finally {
			await close();
		}
		return { written };
	}

	/**
	 * Cuts the files of an upload back: for each `{path, size: keep}` the file is removed when `keep` is 0, and truncated to
	 * `keep` when it is longer. A file that is not there is fine. A link in a file's place is refused (ELOOP), never truncated
	 * through.
	 */
	private async trim(
		treeName: Tree,
		dir: string,
		files: SlotSpec[],
	): Promise<void> {
		for (const file of files) {
			let abs: string;
			let handle: FileHandle;
			try {
				// A folder that is not there yet means the file was never written.
				abs = await this.locate(treeName, `${dir}/${file.path}`);
				handle = await open(abs, constants.O_WRONLY | NOFOLLOW);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT") continue;
				throw error;
			}
			try {
				const info = await handle.stat();
				if (!info.isFile()) throw new FilesError("ELOOP", "Not a file");
				if (file.size > 0 && info.size > file.size) {
					await handle.truncate(file.size);
				}
			} finally {
				await handle.close();
			}
			if (file.size === 0) await unlink(abs);
		}
	}

	/**
	 * Every file of `files` is below `dir` as a regular file of exactly its size. A missing file of size 0 is made. Answers
	 * `{ok: true}`, or `{ok: false, path}` for the first that is missing, not a regular file, or of another size.
	 */
	private async verify(
		treeName: Tree,
		dir: string,
		files: SlotSpec[],
	): Promise<{ ok: true } | { ok: false; path: string }> {
		const base = this.roots[treeName];
		const seen = new Set<string>();
		for (const file of files) {
			const parts = [...pathParts(dir), ...pathParts(file.path)];
			const abs = join(base, ...parts);
			// A folder that is not there yet means the file is not there; a link in the way is an error.
			let info = await this.locate(treeName, parts.join("/"))
				.then(() => lstat(abs))
				.catch(missingToUndefined);
			if (!info && file.size === 0) {
				const parent = await this.makeParents(base, parts.slice(0, -1), seen);
				const handle = await open(
					join(parent, parts[parts.length - 1] as string),
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					FILE_MODE,
				);
				await handle.close();
				info = await lstat(abs);
			}
			if (!info?.isFile() || info.size !== file.size) {
				return { ok: false, path: file.path };
			}
		}
		return { ok: true };
	}

	/**
	 * Streams one regular file (or a range of it: `start` and `end` are inclusive byte positions). The answer's `x-drop-size`
	 * header is the whole file's size. The file is opened with O_NOFOLLOW.
	 */
	private async read(
		res: ServerResponse,
		treeName: Tree,
		rel: string,
		body: Record<string, unknown>,
	): Promise<void> {
		const abs = await this.locate(treeName, rel);
		const handle = await open(abs, constants.O_RDONLY | NOFOLLOW);
		let streaming = false;
		try {
			const info = await handle.stat();
			if (!info.isFile()) throw new FilesError(NOT_A_FILE, "Not a file");
			const start = body.start === undefined ? 0 : wholeNumber(body.start);
			const last = info.size - 1;
			const end =
				body.end === undefined ? last : Math.min(wholeNumber(body.end), last);
			const length = end >= start ? end - start + 1 : 0;
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": String(length),
				"x-drop-size": String(info.size),
			});
			if (length === 0) {
				res.end();
				return;
			}
			streaming = true;
			const stream = handle.createReadStream({ start, end, autoClose: true });
			stream.on("error", () => res.destroy());
			res.on("close", () => stream.destroy());
			// The caller may have gone while the file was being opened: its 'close' is past, and a stream that nobody reads or
			// destroys keeps the handle until the garbage collector closes it, which Node turns into an uncaught error.
			if (res.closed || res.destroyed) stream.destroy();
			stream.pipe(res);
		} finally {
			if (!streaming) await handle.close();
		}
	}

	private async rename(
		treeName: Tree,
		from: string,
		to: string,
	): Promise<void> {
		const a = await this.locate(treeName, from);
		const b = await this.locate(treeName, to);
		if (await lstat(b).catch(missingToUndefined)) {
			throw new FilesError("EEXIST", "That already exists");
		}
		await rename(a, b);
	}

	/**
	 * Copies a staged file or folder (`from`, staging) to a place in the root that does not exist yet (`to`, whose folders must
	 * be there). Folders are made with mkdir (it fails on anything already there, a planted link included); files are created
	 * with O_EXCL | O_NOFOLLOW and synced. What is not a regular file or a folder is left out. A copy that fails is removed
	 * again, and the staged files stay.
	 */
	private async copyTree(
		from: string,
		to: string,
	): Promise<{ files: number; bytes: number; skipped: number }> {
		const source = await this.locate("staging", from);
		const target = await this.locate("root", to);
		// What is there already is not ours to remove if the copy fails: the place must be free before anything is made.
		if (await lstat(target).catch(missingToUndefined)) {
			throw new FilesError("EEXIST", "That already exists");
		}
		const stats = { files: 0, bytes: 0, skipped: 0 };
		try {
			await copyEntry(source, target, stats, 0);
		} catch (error) {
			// `rm` removes a link it meets, it does not follow it.
			await rm(target, { recursive: true, force: true }).catch(() => {});
			throw error;
		}
		return stats;
	}

	/** Removes a file or a folder with everything in it. A path that is not there answers `false`. The tree itself is refused. */
	private async rmTree(treeName: Tree, rel: string): Promise<boolean> {
		pathParts(rel);
		let abs: string;
		try {
			abs = await this.locate(treeName, rel);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
		const info = await lstat(abs).catch(missingToUndefined);
		if (!info) return false;
		await rm(abs, { recursive: true, force: true });
		return true;
	}

	private async statfs(
		treeName: Tree,
	): Promise<{ freeBytes: number; totalBytes: number }> {
		const info = await statfs(this.roots[treeName]);
		return {
			freeBytes: info.bavail * info.bsize,
			totalBytes: info.blocks * info.bsize,
		};
	}

	/** Every regular file and folder below a folder, in order (sorted by name, folders before what is in them). */
	private async walk(
		treeName: Tree,
		rel: string,
	): Promise<{
		mtimeMs: number;
		entries: WalkEntry[];
		skipped: number;
	}> {
		const abs = await this.locate(treeName, rel, true);
		const info = await lstat(abs);
		assertDir(info);
		const entries: WalkEntry[] = [];
		const counter = { skipped: 0 };
		await walkDir(abs, "", entries, counter, 0);
		return { mtimeMs: info.mtimeMs, entries, skipped: counter.skipped };
	}
}

// -----------------------------------------------------------------------------------------------------------------------

async function walkDir(
	dir: string,
	prefix: string,
	out: WalkEntry[],
	counter: { skipped: number },
	depth: number,
): Promise<void> {
	const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
	);
	for (const entry of entries) {
		const path = join(dir, entry.name);
		// A symlink is neither a file nor a directory for a Dirent, whatever it points at.
		if (entry.isDirectory()) {
			if (depth >= MAX_DEPTH) {
				counter.skipped++;
				continue;
			}
			const info = await lstat(path);
			out.push({
				path: `${prefix}${entry.name}`,
				type: "dir",
				size: 0,
				mtimeMs: info.mtimeMs,
			});
			await walkDir(path, `${prefix}${entry.name}/`, out, counter, depth + 1);
		} else if (entry.isFile()) {
			const info = await lstat(path);
			out.push({
				path: `${prefix}${entry.name}`,
				type: "file",
				size: info.size,
				mtimeMs: info.mtimeMs,
			});
		} else {
			counter.skipped++;
		}
	}
}

async function copyEntry(
	from: string,
	to: string,
	stats: { files: number; bytes: number; skipped: number },
	depth: number,
): Promise<void> {
	const info = await lstat(from);
	if (info.isDirectory()) {
		if (depth > MAX_DEPTH) throw new FilesError("EINVAL", "Folders too deep");
		await mkdir(to, { mode: DIR_MODE });
		for (const entry of await readdir(from, { withFileTypes: true })) {
			if (entry.isDirectory() || entry.isFile()) {
				await copyEntry(
					join(from, entry.name),
					join(to, entry.name),
					stats,
					depth + 1,
				);
			} else {
				stats.skipped++;
			}
		}
		return;
	}
	if (!info.isFile()) {
		throw new FilesError(
			info.isSymbolicLink() ? "ELOOP" : NOT_A_FILE,
			"Not a staged file",
		);
	}
	const source = await open(from, constants.O_RDONLY | NOFOLLOW);
	try {
		const dest = await open(
			to,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			FILE_MODE,
		);
		try {
			const buf = Buffer.allocUnsafe(1024 * 1024);
			for (;;) {
				const { bytesRead } = await source.read(buf, 0, buf.length, null);
				if (bytesRead === 0) break;
				await writeAll(dest, buf.subarray(0, bytesRead), null);
				stats.bytes += bytesRead;
			}
			await dest.sync();
		} finally {
			await dest.close();
		}
	} finally {
		await source.close();
	}
	stats.files++;
}

async function writeAll(
	handle: FileHandle,
	buf: Buffer,
	position: number | null,
): Promise<void> {
	let written = 0;
	while (written < buf.length) {
		const { bytesWritten } = await handle.write(
			buf,
			written,
			buf.length - written,
			position === null ? null : position + written,
		);
		written += bytesWritten;
	}
}

interface PlacedSlot extends SlotSpec {
	start: number;
}

const slotEnd = (slot: PlacedSlot | undefined): number =>
	slot ? slot.start + slot.size : Number.POSITIVE_INFINITY;

/** The index of the first slot that holds a byte at or after `pos` (slots.length when none does). */
function firstSlotAt(slots: PlacedSlot[], pos: number): number {
	let lo = 0;
	let hi = slots.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (slotEnd(slots[mid]) <= pos) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function placedSlots(head: Record<string, unknown>): PlacedSlot[] {
	const raw = head.slots;
	if (!Array.isArray(raw)) throw new FilesError(BAD_REQUEST, "Bad request");
	return raw.map((entry: unknown) => {
		const e = entry as Record<string, unknown>;
		if (
			typeof e?.path !== "string" ||
			typeof e.size !== "number" ||
			typeof e.start !== "number" ||
			!Number.isSafeInteger(e.size) ||
			!Number.isSafeInteger(e.start) ||
			e.size < 0 ||
			e.start < 0
		) {
			throw new FilesError(BAD_REQUEST, "Bad request");
		}
		pathParts(e.path);
		return { path: e.path, size: e.size, start: e.start };
	});
}

/** The JSON header and the rest of a framed body: 4 bytes (big endian) of header length, the header, then the data. */
async function readFrame(
	req: IncomingMessage,
): Promise<{ head: Record<string, unknown>; data: AsyncGenerator<Buffer> }> {
	const iterator = (req as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
	let buffered = Buffer.alloc(0);
	let need = 4;
	let headLength = -1;
	while (buffered.length < need) {
		const next = await iterator.next();
		if (next.done) throw new FilesError(BAD_REQUEST, "Bad request");
		buffered = Buffer.concat([buffered, next.value]);
		if (headLength < 0 && buffered.length >= 4) {
			headLength = buffered.readUInt32BE(0);
			if (headLength > MAX_FRAME_BYTES) {
				throw new FilesError("EFBIG", "Header too large");
			}
			need = 4 + headLength;
		}
	}
	let head: unknown;
	try {
		head = JSON.parse(buffered.subarray(4, need).toString("utf8"));
	} catch {
		throw new FilesError(BAD_REQUEST, "Bad request");
	}
	if (!head || typeof head !== "object" || Array.isArray(head)) {
		throw new FilesError(BAD_REQUEST, "Bad request");
	}
	const rest = buffered.subarray(need);
	async function* data(): AsyncGenerator<Buffer> {
		if (rest.length > 0) yield rest;
		for (;;) {
			const next = await iterator.next();
			if (next.done) return;
			yield next.value;
		}
	}
	return { head: head as Record<string, unknown>, data: data() };
}

async function readJson(
	req: IncomingMessage,
): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const piece of req) {
		size += (piece as Buffer).length;
		if (size > MAX_JSON_BYTES) throw new FilesError("EFBIG", "Body too large");
		chunks.push(piece as Buffer);
	}
	let value: unknown;
	try {
		value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new FilesError(BAD_REQUEST, "Bad request");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new FilesError(BAD_REQUEST, "Bad request");
	}
	return value as Record<string, unknown>;
}

function treeOf(value: unknown): Tree {
	if (value === "root" || value === "staging") return value;
	throw new FilesError(BAD_REQUEST, "Bad request");
}
const tree = (body: Record<string, unknown>): Tree => treeOf(body.tree);

function str(body: Record<string, unknown>, key: string): string {
	const value = body[key];
	if (typeof value !== "string")
		throw new FilesError(BAD_REQUEST, "Bad request");
	return value;
}

function num(body: Record<string, unknown>, key: string): number {
	return wholeNumber(body[key]);
}

function wholeNumber(value: unknown): number {
	const n = typeof value === "string" ? Number(value) : value;
	if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
		throw new FilesError(BAD_REQUEST, "Bad request");
	}
	return n;
}

/** `[{path, size}]` from a body. */
function slotList(body: Record<string, unknown>, key: string): SlotSpec[] {
	const raw = body[key];
	if (!Array.isArray(raw)) throw new FilesError(BAD_REQUEST, "Bad request");
	return raw.map((entry: unknown) => {
		const e = entry as Record<string, unknown>;
		if (
			typeof e?.path !== "string" ||
			typeof e.size !== "number" ||
			!Number.isSafeInteger(e.size) ||
			e.size < 0
		) {
			throw new FilesError(BAD_REQUEST, "Bad request");
		}
		pathParts(e.path);
		return { path: e.path, size: e.size };
	});
}

function statReply(info: {
	isFile(): boolean;
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
	size: number;
	mtimeMs: number;
	dev: number;
	ino: number;
}): StatReply {
	const type: EntryType = info.isSymbolicLink()
		? "symlink"
		: info.isDirectory()
			? "dir"
			: info.isFile()
				? "file"
				: "other";
	return {
		type,
		size: info.size,
		mtimeMs: info.mtimeMs,
		dev: info.dev,
		ino: info.ino,
	};
}

async function statDir(path: string): Promise<{ dev: number; ino: number }> {
	const info = await lstat(path);
	assertDir(info);
	return info;
}

function assertDir(info: {
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
}): void {
	if (info.isSymbolicLink()) {
		throw new FilesError("ELOOP", "A symlink is in the way");
	}
	if (!info.isDirectory()) throw new FilesError("ENOTDIR", "Not a folder");
}

async function assertRealDir(path: string): Promise<void> {
	assertDir(await lstat(path));
}

const missingToUndefined = (error: unknown): undefined => {
	if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
	throw error;
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": String(Buffer.byteLength(text)),
	});
	res.end(text);
}

/** An error as a JSON answer. Anything that is not a `FilesError` or an errno error is hidden behind "internal". */
function sendError(res: ServerResponse, error: unknown): void {
	if (res.headersSent) {
		res.destroy();
		return;
	}
	const code =
		error instanceof FilesError
			? error.code
			: typeof (error as NodeJS.ErrnoException)?.code === "string"
				? ((error as NodeJS.ErrnoException).code as string)
				: "EINTERNAL";
	const message =
		error instanceof FilesError ? error.message : codeMessage(code);
	const status = error instanceof FilesError ? error.status : statusFor(code);
	res.setHeader("connection", "close");
	sendJson(res, status, { code, message });
}

const statusFor = (code: string) => new FilesError(code, "").status;

function codeMessage(code: string): string {
	return code === "EINTERNAL" ? "Internal error" : code;
}

/**
 * Reads and drops what is left of a request body (at most 10 seconds' worth), so that an answer given early reaches the caller.
 * It reads with a new iterator: a handler that stopped halfway may have left its own on the stream, and `resume()` does nothing then.
 */
async function drain(req: IncomingMessage): Promise<void> {
	if (req.complete || req.destroyed) return;
	const timer = setTimeout(() => req.destroy(), 10_000);
	try {
		for await (const _piece of req) {
			// dropped
		}
	} catch {
		// the caller went away: nothing is left to take
	} finally {
		clearTimeout(timer);
	}
}
