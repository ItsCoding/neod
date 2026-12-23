/**
 * A small SFTP version 3 client over the stdio of `ssh -s ... sftp` (or any pair of streams). One connection is shared by many
 * calls: requests carry ids and are answered in any order. The server on the other end is not trusted: every answer is decoded
 * strictly (see packets.ts), checked against the request it answers, and anything that cannot be true closes the connection with
 * one sentence. Time limits measure progress, so that a slow link is not cut and a silent server is; memory is bounded (one
 * packet, at most 16 requests per transfer, at most 256 requests at once plus one CLOSE per open handle), and every pending
 * request ends with an error when the connection ends. A request that names a handle is made by its `OpenHandle` and nowhere
 * else.
 */
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import {
	decodeResponse,
	encodeRequest,
	FrameParser,
	FX,
	FXF,
	FXP,
	MAX_PATH_BYTES,
	pathOut,
	Reader,
	type SftpAttrs,
	type SftpNameEntry,
	SftpProtocolError,
	type SftpRequest,
	type SftpResponse,
	Writer,
} from "./packets.js";

export interface SftpIo {
	/** Where requests go (the stdin of the ssh process). */
	stdin: Writable;
	/** Where answers come from (its stdout). */
	stdout: Readable;
}

export interface SftpOptions {
	/** Largest packet accepted from the server. Default 256 KiB. The server's `limits` can only lower what is sent, never this. */
	maxPacket?: number;
	/**
	 * How long the server may send nothing while a request waits, in ms. Default 30 000. Every byte that arrives starts the
	 * time again, so a slow link that keeps sending is never cut; silence ends the connection.
	 */
	timeoutMs?: number;
	/**
	 * The long limit, in ms. Default 300 000. It is the silence allowed while the server writes a file to disk (`fsync` and the
	 * close of a written file), and the longest the oldest request may stay unanswered however much else the server sends.
	 */
	transferTimeoutMs?: number;
	/** The name of the server as the owner knows it, for the messages ("web-02"). Default "The server". */
	name?: string;
}

const DEFAULT_MAX_PACKET = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 5 * 60_000;
/** Reads or writes of one transfer that are on their way at the same time. */
const MAX_IN_FLIGHT = 16;
const DEFAULT_CHUNK = 32 * 1024;
const DEFAULT_MAX_HANDLES = 16;
/** Requests on their way at the same time, over all calls. */
const MAX_PENDING = 256;
/** Names of one listing that may be dropped (dots, odd names, repeats) beyond the cap before the listing is cut. */
const LISTING_SKIP_BUDGET = 1000;
const MAX_NAME_BYTES = 255;
const MIN_LIMIT = 256;

// ---- errors ----

export type SftpStatusReason =
	| "no-such-file"
	| "permission-denied"
	| "exists"
	| "failure"
	| "bad-message"
	| "unsupported"
	| "busy"
	| "eof"
	/** A download went past the `maxBytes` the caller set. */
	| "too-large"
	| "other";

/** The server (or the client, before sending) says a request cannot be done. The connection stays up. */
export class SftpStatusError extends Error {
	readonly code: number;
	readonly reason: SftpStatusReason;
	/** The text the server sent, reduced to printable characters and 200 of them. */
	readonly text: string;
	constructor(
		code: number,
		text: string,
		reason?: SftpStatusReason,
		message?: string,
	) {
		const r = reason ?? reasonOf(code);
		super(message ?? (text || DEFAULT_TEXT[r]));
		this.name = "SftpStatusError";
		this.code = code;
		this.reason = r;
		this.text = text;
	}
}

const DEFAULT_TEXT: Record<SftpStatusReason, string> = {
	"no-such-file": "No such file",
	"permission-denied": "Permission denied",
	exists: "The file exists already",
	failure: "The server could not do that",
	"bad-message": "The server did not understand the request",
	unsupported: "The server does not support that",
	busy: "Too many requests at once",
	eof: "End of file",
	"too-large": "The file is larger than allowed",
	other: "The server could not do that",
};

function reasonOf(code: number): SftpStatusReason {
	switch (code) {
		case FX.EOF:
			return "eof";
		case FX.NO_SUCH_FILE:
			return "no-such-file";
		case FX.PERMISSION_DENIED:
			return "permission-denied";
		case FX.FAILURE:
			return "failure";
		case FX.BAD_MESSAGE:
			return "bad-message";
		case FX.OP_UNSUPPORTED:
			return "unsupported";
		default:
			return "other";
	}
}

export type SftpConnectionReason = "lost" | "timeout" | "violation" | "closed";

/** The connection ended: the server dropped it, stopped answering, sent something that cannot be true, or it was closed. */
export class SftpConnectionError extends Error {
	readonly reason: SftpConnectionReason;
	/** What exactly was wrong, for logs. Not for the owner and never a path or content from the server. */
	readonly detail?: string;
	constructor(reason: SftpConnectionReason, name: string, detail?: string) {
		super(
			reason === "violation"
				? `${name} sent an answer neod does not accept`
				: reason === "timeout"
					? `${name} did not answer in time`
					: reason === "closed"
						? `The connection to ${name} is closed`
						: `The connection to ${name} dropped`,
		);
		this.name = "SftpConnectionError";
		this.reason = reason;
		this.detail = detail;
	}
}

// ---- results ----

export type SftpKind = "file" | "dir" | "link" | "other" | "unknown";
export interface SftpStat extends SftpAttrs {
	kind: SftpKind;
}
export interface SftpEntry {
	name: string;
	attrs: SftpStat;
}
export interface SftpReadOptions {
	/** The first byte. Default 0. */
	start?: number;
	/** The last byte, inclusive. Default: the end of the file. */
	end?: number;
	/**
	 * The most bytes this stream delivers. A server can send a file that never ends, whatever size it reported, so every
	 * caller says how much it can take. A larger file ends the stream with a "too-large" error, never as if it were complete.
	 */
	maxBytes: number;
}
/**
 * What `readdir` found. The names are behind `complete` on purpose: a partial listing is not the folder, and whoever copies,
 * deletes or shows it has to decide what to say about what is left out (a copy that "succeeds" without some files, or a
 * delete that ends in "the folder is not empty").
 */
export interface SftpWriteOptions {
	/** Fails when the file exists. */
	exclusive: boolean;
	/** The permission bits a new file is made with. */
	mode?: number;
	/**
	 * The file this one takes the place of. Its owner and group (as far as the server allows; the group alone where the
	 * owner is not the account's to give) and its permission bits are set on the open file, never by its name: a name may
	 * have become a link to something else meanwhile. Without both owner and group the set-id bits are left out.
	 */
	like?: { uid?: number; gid?: number; mode: number };
}

export interface SftpFileWriter extends Writable {
	/** After `finish`: false when the server would not give the file the owner and group of `like`. */
	readonly ownerKept: boolean;
}

export type SftpListing =
	| {
			/** Every name of the folder is in `entries` (`.` and `..` apart). */
			complete: true;
			entries: SftpEntry[];
	  }
	| {
			complete: false;
			/** The names that can be used. NOT the whole folder. */
			partialEntries: SftpEntry[];
			/** Names left out because they cannot be shown safely (control characters, not UTF-8) or came twice. */
			skipped: number;
			/** True when there are more than `maxEntries` (or the server kept sending names that were not usable). */
			cut: boolean;
	  };
export interface SftpFsStat {
	totalBytes: number;
	freeBytes: number;
	/** Free for a user who is not root. */
	availableBytes: number;
	files: number;
	filesFree: number;
	nameMax: number;
	readOnly: boolean;
	/** The id of the file system, as a decimal number: two places with different ids are different file systems. */
	fsid: string;
}
export interface SftpFeatures {
	posixRename: boolean;
	statvfs: boolean;
	fsync: boolean;
	limits: boolean;
}
export interface SftpLimits {
	maxPacket: number;
	readChunk: number;
	writeChunk: number;
	maxHandles: number;
}

const S_IFMT = 0o170000;
function kindOf(permissions: number | undefined): SftpKind {
	if (permissions === undefined) return "unknown";
	switch (permissions & S_IFMT) {
		case 0o100000:
			return "file";
		case 0o040000:
			return "dir";
		case 0o120000:
			return "link";
		default:
			return "other";
	}
}
const toStat = (a: SftpAttrs): SftpStat => ({
	...a,
	kind: kindOf(a.permissions),
});

// ---- helpers for answers ----

const protocol = (detail: string): never => {
	throw new SftpProtocolError(detail);
};

const statusError = (
	r: Extract<SftpResponse, { type: typeof FXP.STATUS }>,
): SftpStatusError => new SftpStatusError(r.code, r.message);

/** Accepts a STATUS with code OK and nothing else. */
function acceptOk(r: SftpResponse): void {
	if (r.type !== FXP.STATUS)
		throw new SftpProtocolError("answer of the wrong kind");
	if (r.code !== FX.OK) throw statusError(r);
}
function acceptHandle(r: SftpResponse): Buffer {
	if (r.type === FXP.HANDLE) {
		if (r.handle.length === 0) return protocol("empty handle");
		return r.handle;
	}
	if (r.type === FXP.STATUS && r.code !== FX.OK) throw statusError(r);
	return protocol("answer of the wrong kind");
}
function acceptAttrs(r: SftpResponse): SftpStat {
	if (r.type === FXP.ATTRS) return toStat(r.attrs);
	if (r.type === FXP.STATUS && r.code !== FX.OK) throw statusError(r);
	return protocol("answer of the wrong kind");
}
/** A NAME with exactly one entry (REALPATH, READLINK). */
function acceptOneName(r: SftpResponse): Buffer {
	if (r.type === FXP.NAME) {
		const only = r.entries[0];
		if (r.entries.length !== 1 || !only) return protocol("expected one name");
		if (
			only.filename.length === 0 ||
			only.filename.length > MAX_PATH_BYTES ||
			only.filename.includes(0)
		)
			return protocol("bad path");
		return only.filename;
	}
	if (r.type === FXP.STATUS && r.code !== FX.OK) throw statusError(r);
	return protocol("answer of the wrong kind");
}
// `ignoreBOM`: a byte order mark is part of a name. Left out, the name would be that of another file.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** A name or path as text, or undefined when it cannot be shown safely: not UTF-8, control characters, line separators. */
function shownText(raw: Buffer): string | undefined {
	let text: string;
	try {
		text = strictUtf8.decode(raw);
	} catch {
		return undefined;
	}
	return /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) ? undefined : text;
}
/** A path from the server. One that cannot be shown fails its call only: Linux allows such names. */
function shownPath(raw: Buffer): string {
	const path = shownText(raw);
	if (path === undefined)
		throw new SftpStatusError(
			FX.FAILURE,
			"",
			"other",
			"The path on the server has characters neod cannot show",
		);
	return path;
}
function acceptRealpath(r: SftpResponse): string {
	const name = acceptOneName(r);
	if (name[0] !== 0x2f) return protocol("path is not absolute");
	return shownPath(name);
}
const acceptReadlink = (r: SftpResponse): string => shownPath(acceptOneName(r));

type NameClass =
	{ kind: "ok"; name: string } | { kind: "dots" } | { kind: "skip" };
/**
 * One name of a listing. A name that no file system can have (empty, a slash, NUL, over 255 bytes) is a lie of the server: it
 * throws. `.` and `..` are normal in a listing and are dropped. A name that exists but cannot be shown safely (not UTF-8, or with
 * control characters) is skipped and counted.
 */
function classifyName(raw: Buffer): NameClass {
	if (raw.length === 0 || raw.length > MAX_NAME_BYTES)
		return protocol("name of impossible length");
	if (raw.includes(0x2f) || raw.includes(0x00))
		return protocol("name with a slash or NUL");
	const s = raw.toString("latin1");
	if (s === "." || s === "..") return { kind: "dots" };
	const name = shownText(raw);
	return name === undefined ? { kind: "skip" } : { kind: "ok", name };
}

// ---- the connection ----

interface Pending {
	accept: (r: SftpResponse) => unknown;
	resolve: (v: unknown) => void;
	reject: (e: unknown) => void;
	/** How long the server may be silent while this request waits. */
	quietMs: number;
}

/** The engine under `SftpClient` and its streams: framing, ids, time limits, the end of the connection. */
class Link extends EventEmitter {
	readonly name: string;
	readonly timeoutMs: number;
	readonly transferTimeoutMs: number;
	readonly features: SftpFeatures = {
		posixRename: false,
		statvfs: false,
		fsync: false,
		limits: false,
	};
	limits: SftpLimits;
	error: SftpConnectionError | undefined;
	readonly #io: SftpIo;
	readonly #parser: FrameParser;
	readonly #pending = new Map<number, Pending>();
	readonly #handles = new Set<string>();
	/**
	 * The transfers that run, told when the connection ends: one that waits for its reader or writer asks nothing, and would
	 * learn it only at its next request.
	 */
	readonly transfers = new Set<(error: SftpConnectionError) => void>();
	#opening = 0;
	/** Handles whose CLOSE is not answered yet. They still count as open, which bounds the CLOSEs that can wait. */
	#closing = 0;
	#backpressure = false;
	/** The silence limit: running while a request waits, started again by every byte from the server. */
	#quiet: NodeJS.Timeout | undefined;
	#quietMs = 0;
	/** The limit of the oldest waiting request (`#oldestId`), which other traffic does not start again. */
	#oldest: NodeJS.Timeout | undefined;
	#oldestId: number | undefined;
	#nextId = 1;
	#hello:
		| {
				resolve: () => void;
				reject: (e: unknown) => void;
				timer: NodeJS.Timeout;
		  }
		| undefined;
	#helloDone = false;
	readonly #onData = (chunk: Buffer): void => this.#data(chunk);
	readonly #onEnd = (): void => this.#ended();
	readonly #onStdinError = (): void =>
		this.fail(new SftpConnectionError("lost", this.name, "write failed"));

	constructor(io: SftpIo, o: SftpOptions) {
		super();
		this.#io = io;
		this.name = o.name ?? "The server";
		this.timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.transferTimeoutMs = o.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
		const maxPacket = Math.max(4096, o.maxPacket ?? DEFAULT_MAX_PACKET);
		this.#parser = new FrameParser(maxPacket);
		this.limits = {
			maxPacket,
			readChunk: DEFAULT_CHUNK,
			writeChunk: DEFAULT_CHUNK,
			maxHandles: DEFAULT_MAX_HANDLES,
		};
		io.stdout.on("data", this.#onData);
		io.stdout.on("end", this.#onEnd);
		io.stdout.on("close", this.#onEnd);
		io.stdout.on("error", this.#onEnd);
		io.stdin.on("error", this.#onStdinError);
		io.stdin.on("drain", () => {
			this.#backpressure = false;
			this.emit("drain");
		});
	}

	get alive(): boolean {
		return this.error === undefined;
	}

	/** Sends INIT and waits for the hello. */
	async start(): Promise<void> {
		const done = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() =>
					this.fail(new SftpConnectionError("timeout", this.name, "no hello")),
				this.timeoutMs,
			);
			this.#hello = { resolve, reject, timer };
		});
		done.catch(() => undefined);
		this.#write(encodeRequest({ type: FXP.INIT, version: 3, extensions: [] }));
		await done;
	}

	#write(buf: Buffer): void {
		if (!this.#io.stdin.write(buf)) this.#backpressure = true;
	}

	/** Resolves when the stream towards the server can take more, or when the connection has ended. */
	drained(): Promise<void> {
		if (this.error || !this.#backpressure) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const done = (): void => {
				this.off("drain", done);
				this.off("close", done);
				resolve();
			};
			this.once("drain", done);
			this.once("close", done);
		});
	}

	#data(chunk: Buffer): void {
		if (this.error) return;
		try {
			for (const payload of this.#parser.push(chunk)) {
				if (this.error) return;
				this.#dispatch(payload);
			}
		} catch (err) {
			// Whatever goes wrong while a stranger's bytes are read ends this connection: thrown from here it would end neod.
			this.fail(
				new SftpConnectionError(
					"violation",
					this.name,
					err instanceof SftpProtocolError ? err.message : "internal",
				),
			);
		}
		this.#watch(true);
	}

	/**
	 * Sets the two time limits after the waiting requests changed or bytes arrived (`heard`). A new request does not start the
	 * silence limit again (a busy caller would keep a silent server alive), except that one with a longer limit extends it.
	 */
	#watch(heard: boolean): void {
		let quietMs = 0;
		for (const p of this.#pending.values())
			quietMs = Math.max(quietMs, p.quietMs);
		if (heard || quietMs === 0 || quietMs > this.#quietMs) {
			clearTimeout(this.#quiet);
			this.#quietMs = quietMs;
			this.#quiet =
				quietMs === 0 ? undefined : this.#limit(quietMs, "no answer");
		}
		// A Map keeps the order of insertion: the first key is the request that has waited longest.
		const oldestId = this.#pending.keys().next().value;
		if (oldestId !== this.#oldestId) {
			clearTimeout(this.#oldest);
			this.#oldestId = oldestId;
			this.#oldest =
				oldestId === undefined
					? undefined
					: this.#limit(this.transferTimeoutMs, "no progress");
		}
	}

	#limit(ms: number, detail: string): NodeJS.Timeout {
		return setTimeout(
			() => this.fail(new SftpConnectionError("timeout", this.name, detail)),
			ms,
		);
	}

	#dispatch(payload: Buffer): void {
		const res = decodeResponse(payload);
		if (!this.#helloDone) {
			if (res.type !== FXP.VERSION) throw new SftpProtocolError("no hello");
			if (res.version !== 3)
				throw new SftpProtocolError(`version ${res.version}`);
			const seen = new Set<string>();
			for (const e of res.extensions) {
				if (seen.has(e.name)) continue;
				seen.add(e.name);
				if (e.name === "posix-rename@openssh.com" && e.data === "1")
					this.features.posixRename = true;
				if (e.name === "statvfs@openssh.com" && e.data === "2")
					this.features.statvfs = true;
				if (e.name === "fsync@openssh.com" && e.data === "1")
					this.features.fsync = true;
				if (e.name === "limits@openssh.com" && e.data === "1")
					this.features.limits = true;
			}
			this.#helloDone = true;
			const h = this.#hello;
			this.#hello = undefined;
			if (h) {
				clearTimeout(h.timer);
				h.resolve();
			}
			return;
		}
		if (res.type === FXP.VERSION) throw new SftpProtocolError("second hello");
		const p = this.#pending.get(res.id);
		if (!p) throw new SftpProtocolError("answer to a request nobody made");
		this.#pending.delete(res.id);
		let value: unknown;
		try {
			value = p.accept(res);
		} catch (err) {
			if (err instanceof SftpStatusError) {
				p.reject(err);
				return;
			}
			// An answer that cannot be true ends the connection; the request is rejected with it.
			this.#pending.set(res.id, p);
			throw err;
		}
		p.resolve(value);
	}

	#ended(): void {
		if (this.error) return;
		try {
			this.#parser.finish();
		} catch (err) {
			this.fail(
				new SftpConnectionError(
					"violation",
					this.name,
					err instanceof Error ? err.message : "truncated",
				),
			);
			return;
		}
		this.fail(new SftpConnectionError("lost", this.name));
	}

	/** Ends the connection: every pending request and the hello end with `err`, both streams are let go of. */
	fail(err: SftpConnectionError): void {
		if (this.error) return;
		this.error = err;
		const pending = [...this.#pending.values()];
		this.#pending.clear();
		this.#watch(false);
		for (const p of pending) p.reject(err);
		const h = this.#hello;
		this.#hello = undefined;
		if (h) {
			clearTimeout(h.timer);
			h.reject(err);
		}
		this.#io.stdout.off("data", this.#onData);
		this.#io.stdout.off("end", this.#onEnd);
		this.#io.stdout.off("close", this.#onEnd);
		// A late error of a stream that is being destroyed must not be thrown at nobody.
		this.#io.stdout.on("error", () => undefined);
		this.#io.stdin.on("error", () => undefined);
		this.#io.stdout.destroy();
		this.#io.stdin.destroy();
		for (const ended of this.transfers) ended(err);
		this.transfers.clear();
		this.emit("close", err);
	}

	close(): void {
		this.fail(new SftpConnectionError("closed", this.name));
	}

	#allocId(): number {
		for (;;) {
			const id = this.#nextId;
			this.#nextId = (this.#nextId + 1) >>> 0;
			if (!this.#pending.has(id)) return id;
		}
	}

	/**
	 * Sends one request and resolves with what `accept` makes of the answer. `accept` throws a `SftpStatusError` for an answer
	 * that is an honest failure (only this request fails), or a `SftpProtocolError` for one that cannot be true (the connection
	 * ends with the violation sentence). `quietMs` is how long the server may be silent while this request waits. `uncapped` is
	 * for CLOSE: refused, it would leave the handle open on the server.
	 */
	request<T>(
		build: (id: number) => SftpRequest,
		accept: (r: SftpResponse) => T,
		quietMs = this.timeoutMs,
		uncapped = false,
	): Promise<T> {
		if (this.error) return Promise.reject(this.error);
		if (!uncapped && this.#pending.size >= MAX_PENDING)
			return Promise.reject(new SftpStatusError(FX.FAILURE, "", "busy"));
		const id = this.#allocId();
		let buf: Buffer;
		try {
			buf = encodeRequest(build(id));
		} catch (err) {
			return Promise.reject(err);
		}
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, {
				accept,
				resolve: resolve as (v: unknown) => void,
				reject,
				quietMs,
			});
			this.#watch(false);
			this.#write(buf);
		});
	}

	// -- handles --

	/** Opens a file or a folder. At most `limits.maxHandles` are open (or being opened) at a time. */
	async openHandle(
		build: (id: number) => SftpRequest,
		exclusive = false,
		path = "",
	): Promise<OpenHandle> {
		const open = this.#handles.size + this.#opening + this.#closing;
		if (open >= this.limits.maxHandles)
			throw new SftpStatusError(
				FX.FAILURE,
				"",
				"busy",
				"Too many files open on the server",
			);
		this.#opening++;
		try {
			return await this.request(build, (r) => {
				const handle = acceptHandle(r);
				const key = handle.toString("hex");
				if (this.#handles.has(key)) return protocol("the same handle twice");
				this.#handles.add(key);
				return new OpenHandle(this, handle);
			});
		} catch (err) {
			if (
				exclusive &&
				err instanceof SftpStatusError &&
				err.code === FX.FAILURE
			) {
				// The server says only "failure" when the file exists; ask, so that the caller can tell a conflict.
				const exists = await this.request(
					(id) => ({ type: FXP.LSTAT, id, path }),
					(r) => r.type === FXP.ATTRS,
				).catch(() => false);
				if (exists) throw new SftpStatusError(err.code, err.text, "exists");
			}
			throw err;
		} finally {
			this.#opening--;
		}
	}

	/** Sends the CLOSE of a handle. Only `OpenHandle` calls this, once per handle. */
	sendClose(handle: Buffer, quietMs?: number): Promise<void> {
		this.#handles.delete(handle.toString("hex"));
		this.#closing++;
		return this.request(
			(id) => ({ type: FXP.CLOSE, id, handle }),
			acceptOk,
			quietMs,
			true,
		).finally(() => {
			this.#closing--;
		});
	}
}

// ---- the life of a handle ----

/** `p`, waited for no longer than `ms`. Never rejects: whoever gives up has nothing to do with the outcome. */
function atMost(p: Promise<unknown>, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		const done = (): void => {
			clearTimeout(timer);
			resolve();
		};
		p.then(done, done);
	});
}

/**
 * One handle on the server, from the answer to its open: open until `close` or `release`, then closing and closed (`#closed`
 * is set). OpenSSH's `sftp-server` gives the number of a closed handle to the very next open, so a request that names it
 * afterwards acts on another file. Every request that carries a handle is therefore made here: there is one CLOSE, and nothing
 * is sent for the handle after it.
 */
class OpenHandle {
	readonly #link: Link;
	readonly #raw: Buffer;
	#closed: Promise<void> | undefined;

	constructor(link: Link, raw: Buffer) {
		this.#link = link;
		this.#raw = raw;
	}

	/** A request on the handle. Rejected, with nothing sent, once the handle is closing. */
	request<T>(
		build: (id: number, handle: Buffer) => SftpRequest,
		accept: (r: SftpResponse) => T,
		quietMs?: number,
	): Promise<T> {
		if (this.#closed)
			return Promise.reject(
				new SftpStatusError(
					FX.FAILURE,
					"",
					"other",
					"The file is closed already",
				),
			);
		return this.#link.request((id) => build(id, this.#raw), accept, quietMs);
	}

	/**
	 * Sends the CLOSE; a later call gets the answer of the first. `quietMs`: pass `transferTimeoutMs` for a written file, whose
	 * close may flush it to disk.
	 */
	close(quietMs?: number): Promise<void> {
		this.#closed ??= this.#link.sendClose(this.#raw, quietMs);
		return this.#closed;
	}

	/**
	 * Closes a handle nobody needs any more. Returns after at most the silence limit: a server that is busy with another file
	 * answers the CLOSE later, a silent one is cut by the connection's own limit.
	 */
	release(): Promise<void> {
		return atMost(this.close(), this.#link.timeoutMs);
	}
}

/**
 * The handle a stream opens. Node tells a stream to let go only after its open has answered, so a stream that is destroyed
 * before (`givenUp`) waits for that answer no longer than the silence limit, and gets nothing then; the handle is closed when it
 * arrives.
 */
function openUnlessGivenUp(
	opening: Promise<OpenHandle>,
	givenUp: Promise<void>,
	ms: number,
): Promise<OpenHandle | undefined> {
	return new Promise((resolve, reject) => {
		let timer: NodeJS.Timeout | undefined;
		let settled = false;
		let late = false;
		void givenUp.then(() => {
			if (settled) return;
			timer = setTimeout(() => {
				late = true;
				resolve(undefined);
			}, ms);
		});
		opening.then(
			(handle) => {
				settled = true;
				clearTimeout(timer);
				if (late) void handle.release();
				else resolve(handle);
			},
			(err: unknown) => {
				settled = true;
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

/** `p`, or the reason of `signal` as soon as it aborts. */
function unlessAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return p;
	return new Promise((resolve, reject) => {
		const abort = (): void => reject(signal.reason);
		if (signal.aborted) abort();
		signal.addEventListener("abort", abort, { once: true });
		p.then(resolve, reject).finally(() =>
			signal.removeEventListener("abort", abort),
		);
	});
}

// ---- the client ----

export class SftpClient extends EventEmitter {
	readonly #link: Link;

	private constructor(link: Link) {
		super();
		this.#link = link;
		link.on("close", (err: SftpConnectionError) => this.emit("close", err));
	}

	/** Says hello to the server on `io` and reads its limits. Rejects with a `SftpConnectionError` when that fails. */
	static async open(io: SftpIo, o: SftpOptions = {}): Promise<SftpClient> {
		const link = new Link(io, o);
		try {
			await link.start();
			if (link.features.limits) {
				try {
					await link.request(
						(id) => ({
							type: FXP.EXTENDED,
							id,
							name: "limits@openssh.com",
							data: Buffer.alloc(0),
						}),
						(r) => applyLimits(link, r),
					);
				} catch (err) {
					if (!(err instanceof SftpStatusError)) throw err;
				}
			}
			// it may have ended with the very bytes of the last answer: nobody would hear of that later
			if (link.error) throw link.error;
		} catch (err) {
			link.close();
			throw err;
		}
		return new SftpClient(link);
	}

	get alive(): boolean {
		return this.#link.alive;
	}
	get features(): SftpFeatures {
		return { ...this.#link.features };
	}
	get limits(): SftpLimits {
		return { ...this.#link.limits };
	}

	/** Ends the connection now. Pending calls end with the "closed" error; `close` is emitted. */
	close(): void {
		this.#link.close();
	}

	realpath(path: string): Promise<string> {
		return this.#link.request(
			(id) => ({ type: FXP.REALPATH, id, path }),
			acceptRealpath,
		);
	}
	stat(path: string): Promise<SftpStat> {
		return this.#link.request(
			(id) => ({ type: FXP.STAT, id, path }),
			acceptAttrs,
		);
	}
	lstat(path: string): Promise<SftpStat> {
		return this.#link.request(
			(id) => ({ type: FXP.LSTAT, id, path }),
			acceptAttrs,
		);
	}
	readlink(path: string): Promise<string> {
		return this.#link.request(
			(id) => ({ type: FXP.READLINK, id, path }),
			acceptReadlink,
		);
	}
	mkdir(path: string, o: { mode?: number } = {}): Promise<void> {
		return this.#link.request(
			(id) => ({
				type: FXP.MKDIR,
				id,
				path,
				attrs: o.mode === undefined ? {} : { permissions: o.mode },
			}),
			acceptOk,
		);
	}
	rmdir(path: string): Promise<void> {
		return this.#link.request(
			(id) => ({ type: FXP.RMDIR, id, path }),
			acceptOk,
		);
	}
	remove(path: string): Promise<void> {
		return this.#link.request(
			(id) => ({ type: FXP.REMOVE, id, path }),
			acceptOk,
		);
	}

	/**
	 * Renames. With `replace` the target is overwritten (`posix-rename@openssh.com`; refused when the server does not offer it:
	 * the standard rename would fail or leave a gap). Without it an existing target is a "exists" error.
	 */
	async rename(
		from: string,
		to: string,
		o: { replace: boolean },
	): Promise<void> {
		if (o.replace) {
			if (!this.#link.features.posixRename)
				throw new SftpStatusError(
					FX.OP_UNSUPPORTED,
					"",
					"unsupported",
					"The server cannot replace a file when renaming",
				);
			return this.#link.request(
				(id) => ({
					type: FXP.EXTENDED,
					id,
					name: "posix-rename@openssh.com",
					data: new Writer().str(pathOut(from)).str(pathOut(to)).bytes(),
				}),
				acceptOk,
			);
		}
		try {
			await this.#link.request(
				(id) => ({ type: FXP.RENAME, id, from, to }),
				acceptOk,
			);
		} catch (err) {
			if (err instanceof SftpStatusError && err.code === FX.FAILURE) {
				const exists = await this.lstat(to).then(
					() => true,
					() => false,
				);
				if (exists) throw new SftpStatusError(err.code, err.text, "exists");
			}
			throw err;
		}
	}

	/** Free and total space of the file system of `path` (`statvfs@openssh.com`). */
	statvfs(path: string): Promise<SftpFsStat> {
		if (!this.#link.features.statvfs)
			return Promise.reject(
				new SftpStatusError(
					FX.OP_UNSUPPORTED,
					"",
					"unsupported",
					"The server cannot tell its free space",
				),
			);
		return this.#link.request(
			(id) => ({
				type: FXP.EXTENDED,
				id,
				name: "statvfs@openssh.com",
				data: new Writer().str(pathOut(path)).bytes(),
			}),
			acceptStatvfs,
		);
	}

	/**
	 * Lists a folder. At most `maxEntries` entries are returned. `.` and `..` are left out, names that cannot be shown safely
	 * are skipped, a name that cannot exist ends the connection. The listing is `complete` only when nothing was left out.
	 * `signal` stops the listing: the call then ends within the silence limit.
	 */
	async readdir(
		path: string,
		o: { maxEntries: number; signal?: AbortSignal },
	): Promise<SftpListing> {
		o.signal?.throwIfAborted();
		const opening = this.#link.openHandle((id) => ({
			type: FXP.OPENDIR,
			id,
			path,
		}));
		let handle: OpenHandle;
		try {
			handle = await unlessAborted(opening, o.signal);
		} catch (err) {
			// Aborted while the folder was being opened: close it when the answer comes.
			void opening.then(
				(late) => late.release(),
				() => undefined,
			);
			throw err;
		}
		try {
			const entries: SftpEntry[] = [];
			const names = new Set<string>();
			let skipped = 0;
			let seen = 0;
			let cut = false;
			while (!cut) {
				o.signal?.throwIfAborted();
				const batch = await unlessAborted(
					handle.request(
						(id, h) => ({ type: FXP.READDIR, id, handle: h }),
						(r) => acceptNames(r),
					),
					o.signal,
				);
				if (!batch) break;
				for (const e of batch) {
					seen++;
					if (e.kind === "skip") skipped++;
					else if (e.kind === "ok") {
						if (names.has(e.name)) skipped++;
						else if (entries.length >= o.maxEntries) {
							cut = true;
							break;
						} else {
							names.add(e.name);
							entries.push({ name: e.name, attrs: e.attrs });
						}
					}
				}
				// A server that keeps sending names we drop would keep us here for ever.
				if (seen >= o.maxEntries + LISTING_SKIP_BUDGET) cut = true;
			}
			return cut || skipped > 0
				? { complete: false, partialEntries: entries, skipped, cut }
				: { complete: true, entries };
		} finally {
			await handle.release();
		}
	}

	/**
	 * A file's bytes, `start` to `end` inclusive (default: all) and at most `maxBytes` of them, with up to 16 reads on their
	 * way.
	 */
	createReadStream(path: string, o: SftpReadOptions): Readable {
		return new SftpReadStream(this.#link, path, o);
	}

	/**
	 * A file to write. `exclusive` fails when the file exists ("exists" error); otherwise an existing file is truncated. Writes
	 * are pipelined (up to 16); `fsync@openssh.com` is sent at the end when offered; the stream finishes when all is on disk.
	 * Only `finish` means that the upload is complete. A write callback does not: the one of a chunk that was cut short by
	 * `destroy()` reports no error.
	 */
	createWriteStream(path: string, o: SftpWriteOptions): SftpFileWriter {
		return new SftpWriteStream(this.#link, path, o);
	}
}

function applyLimits(link: Link, r: SftpResponse): void {
	if (r.type === FXP.STATUS) {
		if (r.code !== FX.OK) throw statusError(r);
		throw new SftpProtocolError("answer of the wrong kind");
	}
	if (r.type !== FXP.EXTENDED_REPLY)
		throw new SftpProtocolError("answer of the wrong kind");
	const body = new Reader(r.body);
	const clamp = (v: bigint): number =>
		v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v);
	const maxPacket = clamp(body.u64Big());
	const maxRead = clamp(body.u64Big());
	const maxWrite = clamp(body.u64Big());
	const maxHandles = clamp(body.u64Big());
	body.end();
	// 0 means "no limit stated". A stated limit too small to carry a request is not something an honest server says.
	for (const v of [maxPacket, maxRead, maxWrite])
		if (v !== 0 && v < MIN_LIMIT)
			throw new SftpProtocolError("limits too small to use");
	const room =
		maxPacket === 0
			? Number.MAX_SAFE_INTEGER
			: Math.max(MIN_LIMIT, maxPacket - 1024);
	link.limits = {
		...link.limits,
		readChunk: Math.min(
			DEFAULT_CHUNK,
			maxRead === 0 ? DEFAULT_CHUNK : maxRead,
			room,
		),
		writeChunk: Math.min(
			DEFAULT_CHUNK,
			maxWrite === 0 ? DEFAULT_CHUNK : maxWrite,
			room,
		),
		maxHandles:
			maxHandles === 0
				? DEFAULT_MAX_HANDLES
				: Math.min(DEFAULT_MAX_HANDLES, maxHandles),
	};
}

function acceptStatvfs(r: SftpResponse): SftpFsStat {
	if (r.type === FXP.STATUS && r.code !== FX.OK) throw statusError(r);
	if (r.type !== FXP.EXTENDED_REPLY)
		return protocol("answer of the wrong kind");
	const b = new Reader(r.body);
	const v = Array.from({ length: 11 }, () => b.u64Big());
	b.end();
	const get = (i: number): bigint => v[i] ?? 0n;
	const num = (x: bigint): number =>
		x > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(x);
	const frsize = get(1) || get(0);
	return {
		totalBytes: num(get(2) * frsize),
		freeBytes: num(get(3) * frsize),
		availableBytes: num(get(4) * frsize),
		files: num(get(5)),
		filesFree: num(get(6)),
		nameMax: num(get(10)),
		readOnly: (get(9) & 1n) === 1n,
		fsid: get(8).toString(),
	};
}

type ListedName =
	| { kind: "ok"; name: string; attrs: SftpStat }
	| { kind: "dots" }
	| { kind: "skip" };
/** The answer to READDIR: the names, checked; null at the end of the folder. */
function acceptNames(r: SftpResponse): ListedName[] | null {
	if (r.type === FXP.STATUS) {
		if (r.code === FX.EOF) return null;
		if (r.code !== FX.OK) throw statusError(r);
		return protocol("answer of the wrong kind");
	}
	if (r.type !== FXP.NAME) return protocol("answer of the wrong kind");
	// "One or more names" (section 6.7): an empty answer would let a server keep us asking for ever.
	if (r.entries.length === 0) return protocol("no names");
	return r.entries.map((e: SftpNameEntry): ListedName => {
		const c = classifyName(e.filename);
		return c.kind === "ok"
			? { kind: "ok", name: c.name, attrs: toStat(e.attrs) }
			: c;
	});
}

// ---- streams ----

const isCount = (v: number): boolean => Number.isSafeInteger(v) && v >= 0;

interface Slot {
	offset: number;
	len: number;
	parts: Buffer[];
	got: number;
	done: boolean;
	eof: boolean;
	/** The server refused this read. It counts only if the stream gets this far: the file may end before. */
	error?: SftpStatusError;
}

class SftpReadStream extends Readable {
	readonly #link: Link;
	readonly #path: string;
	readonly #endExcl: number;
	readonly #maxBytes: number;
	readonly #invalid: RangeError | undefined;
	readonly #slots: Slot[] = [];
	#handle: OpenHandle | undefined;
	#next: number;
	/** Where the server first said that the file ends. */
	#eofAt = Number.POSITIVE_INFINITY;
	#delivered = 0;
	#want = false;
	#finished = false;
	/** A read was refused: no more is asked for. */
	#refused = false;
	#giveUp: () => void = () => undefined;
	readonly #givenUp = new Promise<void>((resolve) => {
		this.#giveUp = resolve;
	});
	/** The connection ended. A download that has arrived whole is still delivered. */
	readonly #lost = (error: SftpConnectionError): void => {
		const arrived =
			this.#finished ||
			(this.#slots.every((slot) => slot.done && !slot.error) &&
				(this.#eofAt !== Number.POSITIVE_INFINITY ||
					this.#next >= this.#endExcl));
		if (!arrived) this.destroy(error);
	};

	constructor(link: Link, path: string, o: SftpReadOptions) {
		super({ highWaterMark: 64 * 1024 });
		this.#link = link;
		link.transfers.add(this.#lost);
		this.#path = path;
		this.#next = o.start ?? 0;
		this.#maxBytes = o.maxBytes;
		// One byte more than the cap is asked for: that tells a file that is larger from one that ends there.
		this.#endExcl = Math.min(
			o.end === undefined ? Number.POSITIVE_INFINITY : o.end + 1,
			this.#next + o.maxBytes + 1,
		);
		// A `NaN` would ask for nothing and never end, or switch the cap off.
		if (![this.#next, o.end ?? 0, o.maxBytes].every(isCount))
			this.#invalid = new RangeError(
				"start, end and maxBytes of a download are whole numbers from 0",
			);
	}

	override _construct(cb: (err?: Error | null) => void): void {
		if (this.#invalid) {
			cb(this.#invalid);
			return;
		}
		// Node calls this for a stream that was destroyed in the same tick too: nothing is opened then.
		if (this.destroyed) {
			cb();
			return;
		}
		const opening = this.#link.openHandle((id) => ({
			type: FXP.OPEN,
			id,
			path: this.#path,
			pflags: FXF.READ,
			attrs: {},
		}));
		openUnlessGivenUp(opening, this.#givenUp, this.#link.timeoutMs).then(
			(h) => {
				this.#handle = h;
				cb();
				this.#pump();
			},
			(err: unknown) => cb(err as Error),
		);
	}

	override destroy(error?: Error): this {
		this.#giveUp();
		return super.destroy(error);
	}

	override _read(): void {
		this.#want = true;
		this.#flush();
		this.#pump();
	}

	override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
		this.#link.transfers.delete(this.#lost);
		if (this.#handle) void this.#handle.release().then(() => cb(err));
		else cb(err);
	}

	#pump(): void {
		const handle = this.#handle;
		if (!handle || this.destroyed || this.#finished) return;
		const chunk = this.#link.limits.readChunk;
		while (
			!this.#refused &&
			this.#eofAt === Number.POSITIVE_INFINITY &&
			this.#slots.length < MAX_IN_FLIGHT &&
			this.#next < this.#endExcl
		) {
			const len = Math.min(chunk, this.#endExcl - this.#next);
			const slot: Slot = {
				offset: this.#next,
				len,
				parts: [],
				got: 0,
				done: false,
				eof: false,
			};
			this.#next += len;
			this.#slots.push(slot);
			this.#issue(slot, handle);
		}
		this.#flush();
	}

	#issue(slot: Slot, handle: OpenHandle): void {
		const offset = slot.offset + slot.got;
		const length = slot.len - slot.got;
		handle
			.request(
				(id, h) => ({ type: FXP.READ, id, handle: h, offset, length }),
				(r) => acceptData(r, length),
			)
			.then(
				(data) => this.#onData(slot, data, handle),
				(err: unknown) => {
					if (this.destroyed || this.#finished) return;
					if (!(err instanceof SftpStatusError)) {
						this.destroy(err as Error);
						return;
					}
					// Some servers answer a read past the end of the file with a failure, and with reads in flight that answer can
					// come before the one that says where the file ends. So it waits for its turn.
					this.#refused = true;
					slot.error = err;
					slot.done = true;
					this.#flush();
				},
			);
	}

	#onData(slot: Slot, data: Buffer | null, handle: OpenHandle): void {
		if (this.destroyed || this.#finished) return;
		if (data === null) {
			slot.eof = true;
			slot.done = true;
			this.#eofAt = Math.min(this.#eofAt, slot.offset);
		} else {
			slot.parts.push(data);
			slot.got += data.length;
			if (slot.got < slot.len) {
				// A short answer: ask for the rest of this slot.
				this.#issue(slot, handle);
				return;
			}
			slot.done = true;
		}
		this.#pump();
	}

	#flush(): void {
		while (this.#want && !this.#finished && !this.destroyed) {
			const slot = this.#slots[0];
			if (!slot?.done) break;
			if (slot.error) {
				this.destroy(slot.error);
				return;
			}
			this.#slots.shift();
			this.#delivered += slot.got;
			if (this.#delivered > this.#maxBytes) {
				this.destroy(new SftpStatusError(FX.FAILURE, "", "too-large"));
				return;
			}
			if (slot.got > 0)
				this.#want = this.push(
					slot.parts.length === 1
						? (slot.parts[0] as Buffer)
						: Buffer.concat(slot.parts),
				);
			if (slot.eof) {
				this.#end();
				return;
			}
		}
		if (
			!this.#finished &&
			this.#slots.length === 0 &&
			this.#handle &&
			(this.#eofAt !== Number.POSITIVE_INFINITY || this.#next >= this.#endExcl)
		)
			this.#end();
	}

	#end(): void {
		this.#finished = true;
		this.#slots.length = 0;
		this.push(null);
	}
}

/** The answer to READ: the bytes (never more than asked, never none), or null at the end of the file. */
function acceptData(r: SftpResponse, asked: number): Buffer | null {
	if (r.type === FXP.DATA) {
		if (r.data.length === 0 || r.data.length > asked)
			return protocol("data of the wrong size");
		return r.data;
	}
	if (r.type === FXP.STATUS) {
		if (r.code === FX.EOF) return null;
		if (r.code !== FX.OK) throw statusError(r);
	}
	return protocol("answer of the wrong kind");
}

class SftpWriteStream extends Writable implements SftpFileWriter {
	readonly #link: Link;
	readonly #path: string;
	readonly #exclusive: boolean;
	readonly #mode: number | undefined;
	readonly #like: SftpWriteOptions["like"];
	#ownerKept = true;
	#handle: OpenHandle | undefined;
	#offset = 0;
	#inflight = 0;
	#failure: Error | undefined;
	#waiters: Array<() => void> = [];
	#giveUp: () => void = () => undefined;
	readonly #givenUp = new Promise<void>((resolve) => {
		this.#giveUp = resolve;
	});
	/** The server has closed the file: it is complete whatever happens to the connection now. */
	#closedWhole = false;
	readonly #lost = (error: SftpConnectionError): void => {
		if (!this.#closedWhole) this.destroy(error);
	};

	constructor(link: Link, path: string, o: SftpWriteOptions) {
		super({ highWaterMark: 256 * 1024 });
		this.#link = link;
		link.transfers.add(this.#lost);
		this.#path = path;
		this.#exclusive = o.exclusive;
		this.#mode = o.mode;
		this.#like = o.like;
	}

	get ownerKept(): boolean {
		return this.#ownerKept;
	}

	/** Owner and group first: a change of them takes the set-id bits away. */
	async #takeAfter(
		handle: OpenHandle,
		{ uid, gid, mode }: NonNullable<SftpWriteOptions["like"]>,
	): Promise<void> {
		const set = (attrs: SftpAttrs) =>
			handle.request(
				(id, h) => ({ type: FXP.FSETSTAT, id, handle: h, attrs }),
				acceptOk,
			);
		/** False when the server refused. */
		const may = (attrs: SftpAttrs): Promise<boolean> =>
			set(attrs).then(
				() => true,
				(error: unknown) => {
					if (!(error instanceof SftpStatusError)) throw error;
					return false;
				},
			);
		// whether the new file is known to have the owner and the group of the old one
		let same = false;
		if (uid !== undefined && gid !== undefined) {
			const made = await handle.request(
				(id, h) => ({ type: FXP.FSTAT, id, handle: h }),
				acceptAttrs,
			);
			same =
				(made.uid === uid && made.gid === gid) || (await may({ uid, gid }));
			if (!same) {
				this.#ownerKept = false;
				// the two go in one request: another account's owner is refused, and the group may still be this one's to give
				if (made.uid !== undefined && made.uid !== uid && made.gid !== gid)
					await may({ uid: made.uid, gid });
			}
		}
		// a set-id bit on a file that may be somebody else's than the old one was would hand out their rights
		await set({ permissions: same ? mode : mode & ~0o6000 });
	}

	override _construct(cb: (err?: Error | null) => void): void {
		// Node calls this for a stream that was destroyed in the same tick too. Nothing is sent then: the OPEN would truncate the
		// target of an upload that was cancelled before it began.
		if (this.destroyed) {
			cb();
			return;
		}
		const pflags =
			FXF.WRITE | FXF.CREAT | (this.#exclusive ? FXF.EXCL : FXF.TRUNC);
		const attrs = this.#mode === undefined ? {} : { permissions: this.#mode };
		const opening = this.#link.openHandle(
			(id) => ({ type: FXP.OPEN, id, path: this.#path, pflags, attrs }),
			this.#exclusive,
			this.#path,
		);
		openUnlessGivenUp(opening, this.#givenUp, this.#link.timeoutMs).then(
			(h) => {
				this.#handle = h;
				cb();
			},
			(err: unknown) => cb(err as Error),
		);
	}

	override destroy(error?: Error): this {
		this.#giveUp();
		return super.destroy(error);
	}

	override _write(
		chunk: Buffer,
		_enc: BufferEncoding,
		cb: (err?: Error | null) => void,
	): void {
		this.#send(chunk).then(
			() => cb(),
			(err: unknown) => cb(err as Error),
		);
	}

	async #send(chunk: Buffer): Promise<void> {
		const handle = this.#handle;
		if (!handle)
			throw this.#failure ?? new SftpConnectionError("closed", this.#link.name);
		const piece = this.#link.limits.writeChunk;
		for (let pos = 0; pos < chunk.length; pos += piece) {
			while (this.#inflight >= MAX_IN_FLIGHT && !this.#failure)
				await new Promise<void>((r) => this.#waiters.push(r));
			if (this.#failure) throw this.#failure;
			// Given up: the handle would refuse the rest, and that refusal is not an error of this stream.
			if (this.destroyed) return;
			const data = chunk.subarray(pos, pos + piece);
			const offset = this.#offset;
			this.#offset += data.length;
			this.#inflight++;
			handle
				.request(
					(id, h) => ({ type: FXP.WRITE, id, handle: h, offset, data }),
					acceptOk,
				)
				.then(
					() => {
						this.#inflight--;
						this.#wake();
					},
					(err: unknown) => {
						this.#inflight--;
						this.#failure ??= err as Error;
						this.#wake();
						this.destroy(this.#failure);
					},
				);
			await this.#link.drained();
		}
	}

	#wake(): void {
		const waiters = this.#waiters;
		this.#waiters = [];
		for (const w of waiters) w();
	}

	override _final(cb: (err?: Error | null) => void): void {
		void (async () => {
			while (this.#inflight > 0 && !this.#failure)
				await new Promise<void>((r) => this.#waiters.push(r));
			if (this.#failure) throw this.#failure;
			const handle = this.#handle;
			if (!handle) throw new SftpConnectionError("closed", this.#link.name);
			if (this.#like) await this.#takeAfter(handle, this.#like);
			if (this.#link.features.fsync)
				// The server says nothing while it flushes a large file to a slow disk.
				await handle.request(
					(id, h) => ({
						type: FXP.EXTENDED,
						id,
						name: "fsync@openssh.com",
						data: new Writer().str(h).bytes(),
					}),
					acceptOk,
					this.#link.transferTimeoutMs,
				);
			// A stream destroyed during the fsync has sent its CLOSE already; this waits for that one.
			await handle.close(this.#link.transferTimeoutMs);
			this.#closedWhole = true;
		})().then(
			() => cb(),
			(err: unknown) => cb(err as Error),
		);
	}

	override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
		this.#link.transfers.delete(this.#lost);
		this.#wake();
		// An upload that is given up is not flushed for its own sake: its CLOSE gets the normal silence limit, so that a silent
		// server is cut after that, not after the long one.
		if (this.#handle) void this.#handle.release().then(() => cb(err));
		else cb(err);
	}
}
