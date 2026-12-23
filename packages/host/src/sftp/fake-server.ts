/**
 * A small SFTP version 3 server for tests and for the mock host. It serves one folder of the machine it runs on over a pair of
 * streams (no ssh, no network), speaks the OpenSSH extensions the client uses, and can turn hostile: each `HostileMode` below is
 * one kind of answer a compromised or broken server could send. It is not a secure server (paths are confined lexically to the
 * root, links are not followed specially); it only ever serves a temporary folder that a test made.
 */
import { constants, type Stats } from "node:fs";
import {
	chmod,
	chown,
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	readlink,
	realpath,
	rename,
	rmdir,
	stat,
	statfs,
	symlink,
	truncate,
	unlink,
	utimes,
} from "node:fs/promises";
import { posix } from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import {
	decodeRequest,
	encodeResponse,
	FrameParser,
	FX,
	FXF,
	FXP,
	type SftpAttrs,
	type SftpExtension,
	type SftpNameEntry,
	type SftpRequest,
	type SftpResponse,
	Writer,
} from "./packets.js";

/** What a hostile server does. "first request" means the first one after the hello (the `limits` request does not count). */
export type HostileMode =
	/** The server never answers the hello. */
	| "no-hello"
	/** Text where the hello should be (a login banner on the stream). */
	| "garbage-at-start"
	/** The hello offers version 4 / version 2 instead of 3. */
	| "version-4"
	| "version-2"
	/** A packet whose length field says 300 KiB / 4 GiB / 0. */
	| "oversized-packet"
	| "huge-length"
	| "zero-length"
	/** Announces 100 bytes, sends 10 and ends the stream. */
	| "truncated-packet"
	/** Answers with a packet type that does not exist / with an id nobody asked for / twice / with a packet of the wrong kind. */
	| "unknown-type"
	| "unknown-id"
	| "duplicate-reply"
	| "wrong-type"
	/** READDIR never ends (fresh names / the same name every time / only "." and ".."). */
	| "endless-readdir"
	| "endless-readdir-dup"
	| "endless-readdir-dots"
	/** READDIR answers with one good name and one bad one, then ends. */
	| "names-slash"
	| "names-dotdot"
	| "names-nul"
	| "names-control"
	| "names-long"
	| "names-invalid-utf8"
	| "names-empty"
	| "names-duplicate"
	/** A NAME packet with no names / with a count of four billion and no names. */
	| "zero-names"
	| "huge-name-count"
	/** READ answers with more bytes than asked / with no bytes and no end-of-file. */
	| "data-too-long"
	| "data-empty"
	/** A file that never ends: every READ is answered in full, whatever STAT said about the size. */
	| "endless-read"
	/** STAT answers with a size above 2^53. */
	| "lying-size"
	/** OPEN and OPENDIR answer with a 300-byte handle / with the same handle every time. */
	| "huge-handle"
	| "same-handle"
	/** Every request fails with a 10 KiB status text full of escape sequences. */
	| "long-status-text"
	/** `limits@openssh.com` answers with a packet limit of 10 bytes. */
	| "limits-tiny"
	/** The disk fills up: every `fsync@openssh.com` fails, after writes that were all answered with OK. */
	| "fail-flush"
	/** No answer to anything / to READ / to WRITE. */
	| "stall"
	| "stall-reads"
	| "stall-writes"
	/** The stream ends after `after` READ answers / after `after` WRITE requests (no answer to the last). */
	| "drop-during-read"
	| "drop-during-write";

export interface FakeSftpOptions {
	/** The folder that "/" is. */
	root: string;
	/** The folder a relative path starts from, as the client sees it (REALPATH "." answers it). Default "/". */
	home?: string;
	/** The file system id `statvfs` answers for a path: a test says which folder is a mount point. Default 0. */
	fsidOf?: (path: string) => number;
	/** Which OpenSSH extensions the hello offers (default all). */
	extensions?: {
		posixRename?: boolean;
		statvfs?: boolean;
		fsync?: boolean;
		limits?: boolean;
	};
	/** The answer to `limits@openssh.com`. */
	limits?: {
		maxPacket: number;
		maxRead: number;
		maxWrite: number;
		maxHandles: number;
	};
	/** The most bytes one DATA packet carries (short reads like a real server's). Default: as asked. */
	readCap?: number;
	/** Names per NAME packet. Default 50. */
	dirBatch?: number;
	/** Milliseconds of delay per request, so that requests pile up. Default 0. */
	latencyMs?: number;
	/** Answer requests concurrently and in any order. */
	shuffle?: boolean;
	/**
	 * Asked for each request after the hello (not for `limits`): what the server does with it. `"drop"` ends the connection, a
	 * status refuses it in the server's own words, a promise holds this request back (later ones are answered meanwhile) until
	 * it resolves (and refuses it then, when it resolves with a status). Undefined: answered as usual.
	 */
	intercept?: (req: SftpRequest & { id: number }) =>
		| "drop"
		| { code: number; message?: string }
		// biome-ignore lint/suspicious/noConfusingVoidType: a plain delay resolves with nothing
		| Promise<{ code: number; message?: string } | void>
		| undefined;
	/** What STAT and LSTAT say about a path where that is not the truth: who owns it, or how large it is. */
	statAs?: (
		path: string,
	) => { uid?: number; gid?: number; size?: number } | undefined;
	hostile?: {
		mode: HostileMode /** Requests (of the kind the mode targets) to answer normally first. Default 0. */;
		after?: number;
	};
}

export interface FakeSftpServer {
	/** What the client gets: it writes to `stdin` and reads from `stdout`, as with the stdio of `ssh -s sftp`. */
	io: { stdin: Writable; stdout: Readable };
	/** Every request received after the hello (capped at 20 000). */
	requests: SftpRequest[];
	stats: {
		/** The most requests received and not yet answered at one time. */
		maxUnanswered: number;
		/** Handles that are open now. */
		openHandles: number;
		/** The most handles that were open at one time. */
		maxOpenHandles: number;
		fsyncs: number;
	};
	/** True once the server has closed the stream towards the client. */
	closed(): boolean;
	/** Ends both streams. */
	close(): void;
}

const MAX_LOG = 20_000;

type Handle =
	| { kind: "file"; fh: FileHandle }
	| { kind: "dir"; entries: SftpNameEntry[]; pos: number };

export function createFakeSftpServer(o: FakeSftpOptions): FakeSftpServer {
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const ext = {
		posixRename: true,
		statvfs: true,
		fsync: true,
		limits: true,
		...o.extensions,
	};
	const limits = o.limits ?? {
		maxPacket: 262_144,
		maxRead: 65_536,
		maxWrite: 65_536,
		maxHandles: 256,
	};
	const hostile = o.hostile;
	const after = hostile?.after ?? 0;
	const parser = new FrameParser(2 * 1024 * 1024);
	const handles = new Map<string, Handle>();
	const requests: SftpRequest[] = [];
	const stats = {
		maxUnanswered: 0,
		openHandles: 0,
		maxOpenHandles: 0,
		fsyncs: 0,
	};
	let handleSeq = 0;
	let seen = 0; // requests after the hello that count for `after`
	let reads = 0;
	let writes = 0;
	let unanswered = 0;
	let hello = false;
	let closed = false;
	let chain: Promise<void> = Promise.resolve();
	let endlessSeq = 0;

	const home = o.home ?? "/";
	/** A path as the client names it, absolute. */
	const clientPath = (p: string): string => posix.resolve("/", home, p);
	const pathOf = (p: string): string => posix.join(o.root, clientPath(p));
	/** As OpenSSH answers REALPATH: links are resolved as far as the path exists. */
	const realOf = async (p: string): Promise<string> => {
		const asked = clientPath(p);
		try {
			const [top, found] = await Promise.all([
				realpath(o.root),
				realpath(posix.join(o.root, asked)),
			]);
			if (found === top) return "/";
			if (found.startsWith(`${top}/`)) return found.slice(top.length);
		} catch {
			// nothing there: the words of the path are the answer
		}
		return asked;
	};
	let duplicateNext = false;
	// Answers go out on the next turn of the event loop, so that the client never reacts to an answer before the server has
	// finished with the request (which keeps the count of unanswered requests exact).
	const send = (buf: Buffer): void => {
		const twice = duplicateNext;
		duplicateNext = false;
		setImmediate(() => {
			if (closed) return;
			toClient.write(buf);
			if (twice) toClient.write(buf);
		});
	};
	const closeHandles = (): void => {
		for (const h of handles.values())
			if (h.kind === "file") void h.fh.close().catch(() => undefined);
		handles.clear();
	};
	const reply = (res: SftpResponse): void => send(encodeResponse(res));
	const status = (id: number, code: number, message = ""): void =>
		reply({ type: FXP.STATUS, id, code, message, lang: "" });
	const raw = (type: number, body: Buffer): Buffer => {
		const head = Buffer.alloc(5);
		head.writeUInt32BE(body.length + 1, 0);
		head.writeUInt8(type, 4);
		return Buffer.concat([head, body]);
	};
	const end = (): void => {
		setImmediate(() => {
			if (closed) return;
			closed = true;
			toClient.end();
			toServer.destroy();
			closeHandles();
		});
	};

	const attrsOf = (s: Stats): SftpAttrs => ({
		size: s.size,
		uid: s.uid,
		gid: s.gid,
		permissions: s.mode,
		atime: Math.floor(s.atimeMs / 1000),
		mtime: Math.floor(s.mtimeMs / 1000),
	});
	const attrsAt = (path: string, s: Stats): SftpAttrs => ({
		...attrsOf(s),
		...o.statAs?.(clientPath(path)),
	});
	const entry = (
		name: string | Buffer,
		attrs: SftpAttrs = {},
	): SftpNameEntry => ({
		filename: Buffer.from(name),
		longname: Buffer.from(
			`-rw-r--r-- 1 user user 0 Jan  1 00:00 ${Buffer.from(name).toString("latin1")}`,
		),
		attrs,
	});
	const statusFor = (id: number, err: unknown): void => {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR")
			status(id, FX.NO_SUCH_FILE, "No such file");
		else if (code === "EACCES" || code === "EPERM")
			status(id, FX.PERMISSION_DENIED, "Permission denied");
		else status(id, FX.FAILURE, "Failure");
	};
	const newHandle = (h: Handle): Buffer => {
		const id = `h${++handleSeq}`;
		handles.set(id, h);
		stats.openHandles = handles.size;
		stats.maxOpenHandles = Math.max(stats.maxOpenHandles, handles.size);
		return Buffer.from(id);
	};
	const handleOf = (b: Buffer): Handle | undefined =>
		handles.get(b.toString("latin1"));
	const handleReply = (id: number, h: Handle): void => {
		if (closed) {
			if (h.kind === "file") void h.fh.close().catch(() => undefined);
			return;
		}
		const handle = newHandle(h);
		if (hostile?.mode === "huge-handle") {
			reply({ type: FXP.HANDLE, id, handle: Buffer.alloc(300, 0x61) });
		} else if (hostile?.mode === "same-handle") {
			handles.set("same", h);
			reply({ type: FXP.HANDLE, id, handle: Buffer.from("same") });
		} else {
			reply({ type: FXP.HANDLE, id, handle });
		}
	};

	const hello_ = (): void => {
		const extensions: SftpExtension[] = [];
		if (ext.posixRename)
			extensions.push({ name: "posix-rename@openssh.com", data: "1" });
		if (ext.statvfs)
			extensions.push({ name: "statvfs@openssh.com", data: "2" });
		if (ext.fsync) extensions.push({ name: "fsync@openssh.com", data: "1" });
		if (ext.limits) extensions.push({ name: "limits@openssh.com", data: "1" });
		let version = 3;
		if (hostile?.mode === "version-4") version = 4;
		if (hostile?.mode === "version-2") version = 2;
		reply({ type: FXP.VERSION, version, extensions });
	};

	/** Returns true when a hostile mode took over the answer to this request. */
	const hostileAnswer = (
		req: SftpRequest & { id: number },
		index: number,
	): boolean => {
		const mode = hostile?.mode;
		if (!mode) return false;
		const first = index === after;
		switch (mode) {
			case "oversized-packet":
				if (!first) return false;
				send(
					Buffer.concat([
						Buffer.from([0x00, 0x04, 0xb0, 0x00]),
						Buffer.alloc(10),
					]),
				);
				return true;
			case "huge-length":
				if (!first) return false;
				send(Buffer.from([0xff, 0xff, 0xff, 0xff, FXP.STATUS]));
				return true;
			case "zero-length":
				if (!first) return false;
				send(Buffer.alloc(4));
				return true;
			case "truncated-packet":
				if (!first) return false;
				send(
					Buffer.concat([
						Buffer.from([0, 0, 0, 100, FXP.DATA]),
						Buffer.alloc(9),
					]),
				);
				end();
				return true;
			case "unknown-type":
				if (!first) return false;
				send(raw(77, new Writer().u32(req.id).bytes()));
				return true;
			case "unknown-id":
				if (!first) return false;
				status(req.id + 1000, FX.OK);
				return true;
			case "wrong-type":
				if (!first) return false;
				reply({
					type: FXP.DATA,
					id: req.id,
					data: Buffer.from("not what you asked"),
				});
				return true;
			case "long-status-text":
				status(req.id, FX.FAILURE, `\x1b[31m${"x".repeat(10_000)}\x07`);
				return true;
			case "fail-flush":
				if (req.type !== FXP.EXTENDED || req.name !== "fsync@openssh.com")
					return false;
				status(req.id, FX.FAILURE, "Failure");
				return true;
			case "stall":
				return index >= after;
			case "stall-reads":
				return req.type === FXP.READ && reads > after;
			case "stall-writes":
				return req.type === FXP.WRITE && writes > after;
			case "lying-size":
				if (req.type !== FXP.STAT && req.type !== FXP.LSTAT) return false;
				send(
					raw(
						FXP.ATTRS,
						new Writer()
							.u32(req.id)
							.u32(1)
							.u64Big(2n ** 60n)
							.bytes(),
					),
				);
				return true;
			case "zero-names":
				if (req.type !== FXP.READDIR) return false;
				send(raw(FXP.NAME, new Writer().u32(req.id).u32(0).bytes()));
				return true;
			case "huge-name-count":
				if (req.type !== FXP.READDIR) return false;
				send(raw(FXP.NAME, new Writer().u32(req.id).u32(0xffffffff).bytes()));
				return true;
			case "data-too-long":
				if (req.type !== FXP.READ) return false;
				reply({
					type: FXP.DATA,
					id: req.id,
					data: Buffer.alloc(req.length + 1, 0x61),
				});
				return true;
			case "endless-read":
				if (req.type !== FXP.READ) return false;
				reply({
					type: FXP.DATA,
					id: req.id,
					data: Buffer.alloc(req.length, 0x61),
				});
				return true;
			case "data-empty":
				if (req.type !== FXP.READ) return false;
				reply({ type: FXP.DATA, id: req.id, data: Buffer.alloc(0) });
				return true;
			case "endless-readdir":
			case "endless-readdir-dup":
			case "endless-readdir-dots":
				if (req.type !== FXP.READDIR) return false;
				reply({
					type: FXP.NAME,
					id: req.id,
					entries: Array.from({ length: 50 }, () =>
						mode === "endless-readdir"
							? entry(`file-${endlessSeq++}`)
							: mode === "endless-readdir-dup"
								? entry("same")
								: entry(endlessSeq++ % 2 === 0 ? "." : ".."),
					),
				});
				return true;
			case "names-slash":
			case "names-dotdot":
			case "names-nul":
			case "names-control":
			case "names-long":
			case "names-invalid-utf8":
			case "names-empty":
			case "names-duplicate": {
				if (req.type !== FXP.READDIR) return false;
				const h = handles.get("names");
				if (h) {
					status(req.id, FX.EOF);
					handles.delete("names");
					return true;
				}
				const badName: Buffer = {
					"names-slash": Buffer.from("sub/evil"),
					"names-dotdot": Buffer.from(".."),
					"names-nul": Buffer.from("ev\0il"),
					"names-control": Buffer.from("ev\nil\x1b[2J"),
					"names-long": Buffer.alloc(300, 0x61),
					"names-invalid-utf8": Buffer.from([0x66, 0xff, 0xfe]),
					"names-empty": Buffer.alloc(0),
					"names-duplicate": Buffer.from("good"),
				}[mode];
				handles.set("names", { kind: "dir", entries: [], pos: 0 });
				reply({
					type: FXP.NAME,
					id: req.id,
					entries: [entry("good"), entry(badName), entry("also-good")],
				});
				return true;
			}
			case "drop-during-read":
				if (req.type !== FXP.READ || reads <= after) return false;
				end();
				return true;
			case "drop-during-write":
				if (req.type !== FXP.WRITE || writes <= after) return false;
				end();
				return true;
			default:
				return false;
		}
	};

	const handle = async (req: SftpRequest): Promise<void> => {
		if (req.type === FXP.INIT) {
			if (hostile?.mode === "no-hello") return;
			if (hostile?.mode === "garbage-at-start") {
				send(Buffer.from("Welcome to web-02. Last login: never\n"));
				return;
			}
			hello = true;
			hello_();
			return;
		}
		if (!hello) return end();
		const isLimits =
			req.type === FXP.EXTENDED && req.name === "limits@openssh.com";
		if (req.type === FXP.READ) reads++;
		if (req.type === FXP.WRITE) writes++;
		if (!isLimits) {
			const index = seen++;
			if (hostileAnswer(req, index)) return;
			if (hostile?.mode === "duplicate-reply" && index === after)
				duplicateNext = true;
		}
		const does = isLimits ? undefined : o.intercept?.(req);
		if (does === "drop") return end();
		if (does instanceof Promise) {
			void does.then((late) => {
				if (closed) return;
				if (late) return status(req.id, late.code, late.message ?? "");
				return answer(req);
			});
			return;
		}
		if (does) return status(req.id, does.code, does.message ?? "");
		await answer(req);
	};

	const answer = async (req: SftpRequest): Promise<void> => {
		if (req.type === FXP.INIT) return;
		const id = req.id;
		try {
			switch (req.type) {
				case FXP.EXTENDED: {
					if (req.name === "limits@openssh.com" && ext.limits) {
						const w = new Writer();
						const tiny = hostile?.mode === "limits-tiny";
						w.u32(id)
							.u64(tiny ? 10 : limits.maxPacket)
							.u64(limits.maxRead)
							.u64(limits.maxWrite)
							.u64(limits.maxHandles);
						return send(raw(FXP.EXTENDED_REPLY, w.bytes()));
					}
					if (req.name === "posix-rename@openssh.com" && ext.posixRename) {
						const from = readStr(req.data, 0);
						const to = readStr(req.data, from.next);
						await rename(pathOf(from.text), pathOf(to.text));
						return status(id, FX.OK);
					}
					if (req.name === "statvfs@openssh.com" && ext.statvfs) {
						const p = readStr(req.data, 0);
						const s = await statfs(pathOf(p.text));
						const w = new Writer();
						w.u32(id);
						for (const v of [
							s.bsize,
							s.bsize,
							s.blocks,
							s.bfree,
							s.bavail,
							s.files,
							s.ffree,
							s.ffree,
							o.fsidOf?.(clientPath(p.text)) ?? 0,
							0,
							255,
						])
							w.u64(Number(v));
						return send(raw(FXP.EXTENDED_REPLY, w.bytes()));
					}
					if (req.name === "fsync@openssh.com" && ext.fsync) {
						const hnd = handleOf(readStr(req.data, 0).bytes);
						if (hnd?.kind !== "file")
							return status(id, FX.FAILURE, "bad handle");
						await hnd.fh.sync();
						stats.fsyncs++;
						return status(id, FX.OK);
					}
					return status(id, FX.OP_UNSUPPORTED, "Operation unsupported");
				}
				case FXP.REALPATH: {
					const p = await realOf(req.path);
					return reply({ type: FXP.NAME, id, entries: [entry(p)] });
				}
				case FXP.STAT:
					return reply({
						type: FXP.ATTRS,
						id,
						attrs: attrsAt(req.path, await stat(pathOf(req.path))),
					});
				case FXP.LSTAT:
					return reply({
						type: FXP.ATTRS,
						id,
						attrs: attrsAt(req.path, await lstat(pathOf(req.path))),
					});
				case FXP.FSTAT: {
					const h = handleOf(req.handle);
					if (h?.kind !== "file") return status(id, FX.FAILURE, "bad handle");
					return reply({
						type: FXP.ATTRS,
						id,
						attrs: attrsOf(await h.fh.stat()),
					});
				}
				case FXP.READLINK:
					return reply({
						type: FXP.NAME,
						id,
						entries: [entry(await readlink(pathOf(req.path)))],
					});
				case FXP.SYMLINK:
					await symlink(req.targetPath, pathOf(req.linkPath));
					return status(id, FX.OK);
				case FXP.MKDIR:
					await mkdir(pathOf(req.path), {
						mode: req.attrs.permissions ?? 0o755,
					});
					return status(id, FX.OK);
				case FXP.RMDIR:
					await rmdir(pathOf(req.path));
					return status(id, FX.OK);
				case FXP.REMOVE:
					await unlink(pathOf(req.path));
					return status(id, FX.OK);
				case FXP.RENAME: {
					// The standard rename fails when the target exists (section 6.5 of the draft).
					const target = pathOf(req.to);
					if (
						await lstat(target).then(
							() => true,
							() => false,
						)
					)
						return status(id, FX.FAILURE, "Failure");
					await rename(pathOf(req.from), target);
					return status(id, FX.OK);
				}
				case FXP.SETSTAT: {
					const p = pathOf(req.path);
					// first: a change of owner or group takes the set-id bits away
					if (req.attrs.uid !== undefined && req.attrs.gid !== undefined)
						await chown(p, req.attrs.uid, req.attrs.gid);
					if (req.attrs.permissions !== undefined)
						await chmod(p, req.attrs.permissions & 0o7777);
					if (req.attrs.size !== undefined) await truncate(p, req.attrs.size);
					if (req.attrs.atime !== undefined && req.attrs.mtime !== undefined)
						await utimes(p, req.attrs.atime, req.attrs.mtime);
					return status(id, FX.OK);
				}
				case FXP.FSETSTAT: {
					const h = handleOf(req.handle);
					if (h?.kind !== "file") return status(id, FX.FAILURE, "bad handle");
					if (req.attrs.uid !== undefined && req.attrs.gid !== undefined)
						await h.fh.chown(req.attrs.uid, req.attrs.gid);
					if (req.attrs.permissions !== undefined)
						await h.fh.chmod(req.attrs.permissions & 0o7777);
					if (req.attrs.size !== undefined) await h.fh.truncate(req.attrs.size);
					return status(id, FX.OK);
				}
				case FXP.OPEN: {
					const f = req.pflags;
					let flags =
						f & FXF.READ && f & FXF.WRITE
							? constants.O_RDWR
							: f & FXF.WRITE
								? constants.O_WRONLY
								: constants.O_RDONLY;
					if (f & FXF.CREAT) flags |= constants.O_CREAT;
					if (f & FXF.TRUNC) flags |= constants.O_TRUNC;
					if (f & FXF.EXCL) flags |= constants.O_EXCL;
					if (f & FXF.APPEND) flags |= constants.O_APPEND;
					const fh = await open(
						pathOf(req.path),
						flags,
						req.attrs.permissions !== undefined
							? req.attrs.permissions & 0o7777
							: 0o644,
					);
					return handleReply(id, { kind: "file", fh });
				}
				case FXP.OPENDIR: {
					const dir = pathOf(req.path);
					const names = await readdir(dir);
					const entries: SftpNameEntry[] = [entry("."), entry("..")];
					for (const n of names)
						entries.push(entry(n, attrsOf(await lstat(posix.join(dir, n)))));
					return handleReply(id, { kind: "dir", entries, pos: 0 });
				}
				case FXP.READDIR: {
					const h = handleOf(req.handle);
					if (h?.kind !== "dir") return status(id, FX.FAILURE, "bad handle");
					if (h.pos >= h.entries.length)
						return status(id, FX.EOF, "End of file");
					const batch = h.entries.slice(h.pos, h.pos + (o.dirBatch ?? 50));
					h.pos += batch.length;
					return reply({ type: FXP.NAME, id, entries: batch });
				}
				case FXP.READ: {
					const h = handleOf(req.handle);
					if (h?.kind !== "file") return status(id, FX.FAILURE, "bad handle");
					const want = Math.min(
						req.length,
						o.readCap ?? req.length,
						4 * 1024 * 1024,
					);
					const buf = Buffer.alloc(want);
					const { bytesRead } = await h.fh.read(buf, 0, want, req.offset);
					if (bytesRead === 0) return status(id, FX.EOF, "End of file");
					return reply({
						type: FXP.DATA,
						id,
						data: buf.subarray(0, bytesRead),
					});
				}
				case FXP.WRITE: {
					const h = handleOf(req.handle);
					if (h?.kind !== "file") return status(id, FX.FAILURE, "bad handle");
					await h.fh.write(req.data, 0, req.data.length, req.offset);
					return status(id, FX.OK);
				}
				case FXP.CLOSE: {
					const key = req.handle.toString("latin1");
					const h = handles.get(key);
					if (!h) return status(id, FX.FAILURE, "bad handle");
					handles.delete(key);
					stats.openHandles = handles.size;
					if (h.kind === "file") await h.fh.close();
					return status(id, FX.OK);
				}
			}
		} catch (err) {
			statusFor(id, err);
		}
	};

	const run = (req: SftpRequest): void => {
		const counted = req.type !== FXP.INIT;
		if (counted) {
			if (requests.length < MAX_LOG) requests.push(req);
			unanswered++;
			stats.maxUnanswered = Math.max(stats.maxUnanswered, unanswered);
		}
		const job = async (): Promise<void> => {
			const latency = o.latencyMs;
			if (latency)
				await new Promise((r) =>
					setTimeout(r, o.shuffle ? Math.random() * latency : latency),
				);
			try {
				await handle(req);
			} finally {
				if (counted) unanswered--;
			}
		};
		if (o.shuffle) void job();
		else chain = chain.then(job);
	};

	toServer.on("data", (chunk: Buffer) => {
		try {
			for (const payload of parser.push(chunk)) run(decodeRequest(payload));
		} catch {
			end();
		}
	});
	toServer.on("error", () => undefined);
	toServer.on("close", () => {
		// The client closed its end: the server is done.
		if (!closed) {
			closed = true;
			toClient.end();
			closeHandles();
		}
	});
	toClient.on("error", () => undefined);

	return {
		io: { stdin: toServer, stdout: toClient },
		requests,
		stats,
		closed: () => closed,
		close: () => {
			closed = true;
			toClient.destroy();
			toServer.destroy();
			closeHandles();
		},
	};
}

/** A string field at `pos` of an extension body. */
function readStr(
	body: Buffer,
	pos: number,
): { text: string; bytes: Buffer; next: number } {
	const len = body.readUInt32BE(pos);
	const bytes = body.subarray(pos + 4, pos + 4 + len);
	return { text: bytes.toString("utf8"), bytes, next: pos + 4 + len };
}
