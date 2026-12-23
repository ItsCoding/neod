/**
 * The codec of SFTP version 3 (draft-ietf-secsh-filexfer-02, plus the OpenSSH extensions of its PROTOCOL file).
 * Pure functions and small classes; nothing here touches a stream or a clock. Every decoder is strict: a short packet, bytes
 * left over, an unknown type or an unknown attribute flag throw a `SftpProtocolError`. The answers of a server are data from a
 * stranger, so nothing is allocated from a count or a length before the packet has been checked to hold it.
 */

/** Packet types (section 3 of the draft). */
export const FXP = {
	INIT: 1,
	VERSION: 2,
	OPEN: 3,
	CLOSE: 4,
	READ: 5,
	WRITE: 6,
	LSTAT: 7,
	FSTAT: 8,
	SETSTAT: 9,
	FSETSTAT: 10,
	OPENDIR: 11,
	READDIR: 12,
	REMOVE: 13,
	MKDIR: 14,
	RMDIR: 15,
	REALPATH: 16,
	STAT: 17,
	RENAME: 18,
	READLINK: 19,
	SYMLINK: 20,
	STATUS: 101,
	HANDLE: 102,
	DATA: 103,
	NAME: 104,
	ATTRS: 105,
	EXTENDED: 200,
	EXTENDED_REPLY: 201,
} as const;

/** Status codes (section 7). */
export const FX = {
	OK: 0,
	EOF: 1,
	NO_SUCH_FILE: 2,
	PERMISSION_DENIED: 3,
	FAILURE: 4,
	BAD_MESSAGE: 5,
	NO_CONNECTION: 6,
	CONNECTION_LOST: 7,
	OP_UNSUPPORTED: 8,
} as const;

/** Flags of SSH_FXP_OPEN (section 6.3). */
export const FXF = {
	READ: 0x1,
	WRITE: 0x2,
	APPEND: 0x4,
	CREAT: 0x8,
	TRUNC: 0x10,
	EXCL: 0x20,
} as const;

/** Flags of the attribute block (section 5). */
export const ATTR = {
	SIZE: 0x1,
	UIDGID: 0x2,
	PERMISSIONS: 0x4,
	ACMODTIME: 0x8,
	EXTENDED: 0x80000000,
} as const;
const KNOWN_ATTR_FLAGS =
	(ATTR.SIZE |
		ATTR.UIDGID |
		ATTR.PERMISSIONS |
		ATTR.ACMODTIME |
		ATTR.EXTENDED) >>>
	0;

/** The most extension names of a hello that are kept (the rest is read and dropped). */
export const MAX_HELLO_EXTENSIONS = 64;
/** A handle is at most 256 bytes (section 6). */
export const MAX_HANDLE_BYTES = 256;
/** The longest status text that is kept, in characters. */
export const MAX_STATUS_TEXT = 200;
/** The longest path or link target that is accepted from a server, in bytes. */
export const MAX_PATH_BYTES = 4096;

/** The bytes of a packet are not what version 3 of the protocol allows. The message is for logs, never for the owner. */
export class SftpProtocolError extends Error {
	constructor(detail: string) {
		super(detail);
		this.name = "SftpProtocolError";
	}
}

const bad = (detail: string): never => {
	throw new SftpProtocolError(detail);
};

export class Reader {
	#buf: Buffer;
	#pos = 0;
	constructor(buf: Buffer) {
		this.#buf = buf;
	}
	get remaining(): number {
		return this.#buf.length - this.#pos;
	}
	#need(n: number): void {
		if (this.remaining < n) bad("truncated packet");
	}
	u8(): number {
		this.#need(1);
		return this.#buf.readUInt8(this.#pos++);
	}
	u32(): number {
		this.#need(4);
		const v = this.#buf.readUInt32BE(this.#pos);
		this.#pos += 4;
		return v;
	}
	u64Big(): bigint {
		this.#need(8);
		const v = this.#buf.readBigUInt64BE(this.#pos);
		this.#pos += 8;
		return v;
	}
	/** A 64-bit number that must fit a JavaScript integer (below 2^53). */
	u64(): number {
		const v = this.u64Big();
		if (v > BigInt(Number.MAX_SAFE_INTEGER)) bad("number too large");
		return Number(v);
	}
	/** A string field as bytes; the length is checked against `max` and against what the packet still holds. */
	bytes(max: number): Buffer {
		const len = this.u32();
		if (len > max) bad("string too long");
		this.#need(len);
		const out = this.#buf.subarray(this.#pos, this.#pos + len);
		this.#pos += len;
		return out;
	}
	/** The rest of the packet. */
	rest(): Buffer {
		const out = this.#buf.subarray(this.#pos);
		this.#pos = this.#buf.length;
		return out;
	}
	/** Throws when bytes are left over. */
	end(): void {
		if (this.remaining > 0) bad("trailing bytes in packet");
	}
}

export class Writer {
	#parts: Buffer[] = [];
	u8(v: number): this {
		const b = Buffer.alloc(1);
		b.writeUInt8(v);
		this.#parts.push(b);
		return this;
	}
	u32(v: number): this {
		if (!Number.isInteger(v) || v < 0 || v > 0xffffffff)
			throw new RangeError("not a uint32");
		const b = Buffer.alloc(4);
		b.writeUInt32BE(v);
		this.#parts.push(b);
		return this;
	}
	u64(v: number): this {
		if (!Number.isSafeInteger(v) || v < 0)
			throw new RangeError("not a uint64 that fits a number");
		return this.u64Big(BigInt(v));
	}
	u64Big(v: bigint): this {
		const b = Buffer.alloc(8);
		b.writeBigUInt64BE(v);
		this.#parts.push(b);
		return this;
	}
	/** A string field: length, then the bytes. */
	str(v: string | Buffer): this {
		const data = typeof v === "string" ? Buffer.from(v, "utf8") : v;
		this.u32(data.length);
		this.#parts.push(data);
		return this;
	}
	raw(v: Buffer): this {
		this.#parts.push(v);
		return this;
	}
	bytes(): Buffer {
		return Buffer.concat(this.#parts);
	}
}

/**
 * A path sent to a server: no NUL (it would end the name early on the server) and not so long that the server drops the
 * connection over it.
 */
export const pathOut = (path: string): string => {
	if (path.includes("\0"))
		throw new RangeError("a path with a NUL character cannot be sent");
	if (Buffer.byteLength(path) > MAX_PATH_BYTES)
		throw new RangeError("a path that is too long cannot be sent");
	return path;
};

// ---- attributes ----

export interface SftpAttrs {
	size?: number;
	uid?: number;
	gid?: number;
	permissions?: number;
	atime?: number;
	mtime?: number;
}

export function encodeAttrs(a: SftpAttrs): Buffer {
	const w = new Writer();
	let flags = 0;
	if (a.size !== undefined) flags |= ATTR.SIZE;
	if (a.uid !== undefined && a.gid !== undefined) flags |= ATTR.UIDGID;
	if (a.permissions !== undefined) flags |= ATTR.PERMISSIONS;
	if (a.atime !== undefined && a.mtime !== undefined) flags |= ATTR.ACMODTIME;
	w.u32(flags >>> 0);
	if (a.size !== undefined) w.u64(a.size);
	if (a.uid !== undefined && a.gid !== undefined) w.u32(a.uid).u32(a.gid);
	if (a.permissions !== undefined) w.u32(a.permissions);
	if (a.atime !== undefined && a.mtime !== undefined)
		w.u32(a.atime).u32(a.mtime);
	return w.bytes();
}

export function decodeAttrs(r: Reader): SftpAttrs {
	const flags = r.u32();
	if ((flags & ~KNOWN_ATTR_FLAGS) >>> 0 !== 0) bad("unknown attribute flags");
	const out: SftpAttrs = {};
	if (flags & ATTR.SIZE) out.size = r.u64();
	if (flags & ATTR.UIDGID) {
		out.uid = r.u32();
		out.gid = r.u32();
	}
	if (flags & ATTR.PERMISSIONS) out.permissions = r.u32();
	if (flags & ATTR.ACMODTIME) {
		out.atime = r.u32();
		out.mtime = r.u32();
	}
	if ((flags & ATTR.EXTENDED) >>> 0) {
		const count = r.u32();
		// Each pair is at least two length fields: a count the rest of the packet cannot hold is a lie.
		if (count > r.remaining / 8) bad("attribute extension count too large");
		for (let i = 0; i < count; i++) {
			r.bytes(r.remaining);
			r.bytes(r.remaining);
		}
	}
	return out;
}

// ---- requests (client to server) ----

export interface SftpExtension {
	name: string;
	data: string;
}

export type SftpRequest =
	| { type: typeof FXP.INIT; version: number; extensions: SftpExtension[] }
	| {
			type: typeof FXP.OPEN;
			id: number;
			path: string;
			pflags: number;
			attrs: SftpAttrs;
	  }
	| {
			type: typeof FXP.CLOSE | typeof FXP.FSTAT | typeof FXP.READDIR;
			id: number;
			handle: Buffer;
	  }
	| {
			type: typeof FXP.READ;
			id: number;
			handle: Buffer;
			offset: number;
			length: number;
	  }
	| {
			type: typeof FXP.WRITE;
			id: number;
			handle: Buffer;
			offset: number;
			data: Buffer;
	  }
	| {
			type:
				| typeof FXP.LSTAT
				| typeof FXP.OPENDIR
				| typeof FXP.REMOVE
				| typeof FXP.RMDIR
				| typeof FXP.REALPATH
				| typeof FXP.STAT
				| typeof FXP.READLINK;
			id: number;
			path: string;
	  }
	| {
			type: typeof FXP.SETSTAT | typeof FXP.MKDIR;
			id: number;
			path: string;
			attrs: SftpAttrs;
	  }
	| { type: typeof FXP.FSETSTAT; id: number; handle: Buffer; attrs: SftpAttrs }
	| { type: typeof FXP.RENAME; id: number; from: string; to: string }
	| {
			type: typeof FXP.SYMLINK;
			id: number;
			linkPath: string;
			targetPath: string;
	  }
	| { type: typeof FXP.EXTENDED; id: number; name: string; data: Buffer };

/** The framed packet: length, type, body. */
function framed(type: number, body: Buffer): Buffer {
	const head = Buffer.alloc(5);
	head.writeUInt32BE(body.length + 1, 0);
	head.writeUInt8(type, 4);
	return Buffer.concat([head, body]);
}

export function encodeRequest(req: SftpRequest): Buffer {
	const w = new Writer();
	switch (req.type) {
		case FXP.INIT:
			w.u32(req.version);
			for (const e of req.extensions) w.str(e.name).str(e.data);
			break;
		case FXP.OPEN:
			w.u32(req.id)
				.str(pathOut(req.path))
				.u32(req.pflags)
				.raw(encodeAttrs(req.attrs));
			break;
		case FXP.CLOSE:
		case FXP.FSTAT:
		case FXP.READDIR:
			w.u32(req.id).str(req.handle);
			break;
		case FXP.READ:
			w.u32(req.id).str(req.handle).u64(req.offset).u32(req.length);
			break;
		case FXP.WRITE:
			w.u32(req.id).str(req.handle).u64(req.offset).str(req.data);
			break;
		case FXP.LSTAT:
		case FXP.OPENDIR:
		case FXP.REMOVE:
		case FXP.RMDIR:
		case FXP.REALPATH:
		case FXP.STAT:
		case FXP.READLINK:
			w.u32(req.id).str(pathOut(req.path));
			break;
		case FXP.SETSTAT:
		case FXP.MKDIR:
			w.u32(req.id).str(pathOut(req.path)).raw(encodeAttrs(req.attrs));
			break;
		case FXP.FSETSTAT:
			w.u32(req.id).str(req.handle).raw(encodeAttrs(req.attrs));
			break;
		case FXP.RENAME:
			w.u32(req.id).str(pathOut(req.from)).str(pathOut(req.to));
			break;
		case FXP.SYMLINK:
			// OpenSSH's sftp-server reads the two paths the other way round than the draft says (its PROTOCOL file, 4.1):
			// target first, then link. The codec keeps the draft's names and writes the OpenSSH order.
			w.u32(req.id).str(pathOut(req.targetPath)).str(pathOut(req.linkPath));
			break;
		case FXP.EXTENDED:
			w.u32(req.id).str(req.name).raw(req.data);
			break;
	}
	return framed(req.type, w.bytes());
}

const PATH_FIELD = MAX_PATH_BYTES;
const utf8 = (b: Buffer): string => b.toString("utf8");

/** Decodes the payload (type byte and body) of a request. The fake server uses it; a client never receives requests. */
export function decodeRequest(payload: Buffer): SftpRequest {
	const r = new Reader(payload);
	const type = r.u8();
	let req: SftpRequest;
	switch (type) {
		case FXP.INIT: {
			const version = r.u32();
			const extensions: SftpExtension[] = [];
			while (r.remaining > 0)
				extensions.push({
					name: utf8(r.bytes(256)),
					data: utf8(r.bytes(1024)),
				});
			return { type, version, extensions };
		}
		case FXP.OPEN:
			req = {
				type,
				id: r.u32(),
				path: utf8(r.bytes(PATH_FIELD)),
				pflags: r.u32(),
				attrs: {},
			};
			req.attrs = decodeAttrs(r);
			break;
		case FXP.CLOSE:
		case FXP.FSTAT:
		case FXP.READDIR:
			req = { type, id: r.u32(), handle: r.bytes(MAX_HANDLE_BYTES) };
			break;
		case FXP.READ:
			req = {
				type,
				id: r.u32(),
				handle: r.bytes(MAX_HANDLE_BYTES),
				offset: r.u64(),
				length: r.u32(),
			};
			break;
		case FXP.WRITE:
			req = {
				type,
				id: r.u32(),
				handle: r.bytes(MAX_HANDLE_BYTES),
				offset: r.u64(),
				data: r.bytes(r.remaining),
			};
			break;
		case FXP.LSTAT:
		case FXP.OPENDIR:
		case FXP.REMOVE:
		case FXP.RMDIR:
		case FXP.REALPATH:
		case FXP.STAT:
		case FXP.READLINK:
			req = { type, id: r.u32(), path: utf8(r.bytes(PATH_FIELD)) };
			break;
		case FXP.SETSTAT:
		case FXP.MKDIR:
			req = { type, id: r.u32(), path: utf8(r.bytes(PATH_FIELD)), attrs: {} };
			req.attrs = decodeAttrs(r);
			break;
		case FXP.FSETSTAT:
			req = { type, id: r.u32(), handle: r.bytes(MAX_HANDLE_BYTES), attrs: {} };
			req.attrs = decodeAttrs(r);
			break;
		case FXP.RENAME:
			req = {
				type,
				id: r.u32(),
				from: utf8(r.bytes(PATH_FIELD)),
				to: utf8(r.bytes(PATH_FIELD)),
			};
			break;
		case FXP.SYMLINK: {
			const id = r.u32();
			const targetPath = utf8(r.bytes(PATH_FIELD));
			const linkPath = utf8(r.bytes(PATH_FIELD));
			req = { type, id, linkPath, targetPath };
			break;
		}
		case FXP.EXTENDED:
			req = {
				type,
				id: r.u32(),
				name: utf8(r.bytes(256)),
				data: Buffer.alloc(0),
			};
			req.data = Buffer.from(r.rest());
			break;
		default:
			return bad(`unknown request type ${type}`);
	}
	r.end();
	return req;
}

// ---- responses (server to client) ----

export interface SftpNameEntry {
	filename: Buffer;
	longname: Buffer;
	attrs: SftpAttrs;
}

export type SftpResponse =
	| { type: typeof FXP.VERSION; version: number; extensions: SftpExtension[] }
	| {
			type: typeof FXP.STATUS;
			id: number;
			code: number;
			message: string;
			lang: string;
	  }
	| { type: typeof FXP.HANDLE; id: number; handle: Buffer }
	| { type: typeof FXP.DATA; id: number; data: Buffer }
	| { type: typeof FXP.NAME; id: number; entries: SftpNameEntry[] }
	| { type: typeof FXP.ATTRS; id: number; attrs: SftpAttrs }
	| { type: typeof FXP.EXTENDED_REPLY; id: number; body: Buffer };

/** A status text for a person: printable characters only (no controls, no format or line-separator characters), 200 at most. */
export function sanitizeStatusText(raw: Buffer): string {
	// A UTF-8 character is at most 4 bytes, so 4 * 200 bytes are enough to fill the limit; the rest is never decoded.
	const text = raw.subarray(0, MAX_STATUS_TEXT * 4).toString("utf8");
	return [...text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")]
		.slice(0, MAX_STATUS_TEXT)
		.join("");
}

export function encodeResponse(res: SftpResponse): Buffer {
	const w = new Writer();
	switch (res.type) {
		case FXP.VERSION:
			w.u32(res.version);
			for (const e of res.extensions) w.str(e.name).str(e.data);
			break;
		case FXP.STATUS:
			w.u32(res.id).u32(res.code).str(res.message).str(res.lang);
			break;
		case FXP.HANDLE:
			w.u32(res.id).str(res.handle);
			break;
		case FXP.DATA:
			w.u32(res.id).str(res.data);
			break;
		case FXP.NAME:
			w.u32(res.id).u32(res.entries.length);
			for (const e of res.entries)
				w.str(e.filename).str(e.longname).raw(encodeAttrs(e.attrs));
			break;
		case FXP.ATTRS:
			w.u32(res.id).raw(encodeAttrs(res.attrs));
			break;
		case FXP.EXTENDED_REPLY:
			w.u32(res.id).raw(res.body);
			break;
	}
	return framed(res.type, w.bytes());
}

/** Decodes the payload (type byte and body) of a packet from the server. */
export function decodeResponse(payload: Buffer): SftpResponse {
	const r = new Reader(payload);
	const type = r.u8();
	let res: SftpResponse;
	switch (type) {
		case FXP.VERSION: {
			const version = r.u32();
			const extensions: SftpExtension[] = [];
			while (r.remaining > 0) {
				const name = utf8(r.bytes(r.remaining));
				const data = utf8(r.bytes(r.remaining));
				if (extensions.length < MAX_HELLO_EXTENSIONS)
					extensions.push({ name, data });
			}
			return { type, version, extensions };
		}
		case FXP.STATUS: {
			const id = r.u32();
			const code = r.u32();
			// Some servers send only the code; the text and the language tag are then empty.
			const message =
				r.remaining > 0 ? sanitizeStatusText(r.bytes(r.remaining)) : "";
			const lang =
				r.remaining > 0 ? sanitizeStatusText(r.bytes(r.remaining)) : "";
			res = { type, id, code, message, lang };
			break;
		}
		case FXP.HANDLE:
			res = { type, id: r.u32(), handle: r.bytes(MAX_HANDLE_BYTES) };
			break;
		case FXP.DATA:
			res = { type, id: r.u32(), data: r.bytes(r.remaining) };
			break;
		case FXP.NAME: {
			const id = r.u32();
			const count = r.u32();
			// Each entry is at least two length fields and an attribute flag word: 12 bytes.
			if (count > r.remaining / 12) bad("name count too large");
			const entries: SftpNameEntry[] = [];
			for (let i = 0; i < count; i++) {
				const filename = Buffer.from(r.bytes(r.remaining));
				const longname = Buffer.from(r.bytes(r.remaining));
				entries.push({ filename, longname, attrs: decodeAttrs(r) });
			}
			res = { type, id, entries };
			break;
		}
		case FXP.ATTRS:
			res = { type, id: r.u32(), attrs: decodeAttrs(r) };
			break;
		case FXP.EXTENDED_REPLY:
			res = { type, id: r.u32(), body: Buffer.from(r.rest()) };
			break;
		default:
			return bad(`unknown packet type ${type}`);
	}
	r.end();
	return res;
}

// ---- framing ----

/**
 * Cuts a byte stream into packets. The length field is checked the moment its four bytes are in, before a byte of the body is
 * kept, so at most one packet of at most `maxPacket` bytes (plus the chunk being added) is ever buffered.
 */
export class FrameParser {
	#maxPacket: number;
	#buf: Buffer = Buffer.alloc(0);
	constructor(maxPacket: number) {
		this.#maxPacket = maxPacket;
	}
	/** Bytes held for an unfinished packet. */
	get buffered(): number {
		return this.#buf.length;
	}
	/** Adds a chunk; returns the payloads (type byte and body) of the packets now complete. */
	push(chunk: Buffer): Buffer[] {
		let buf = this.#buf.length > 0 ? Buffer.concat([this.#buf, chunk]) : chunk;
		const out: Buffer[] = [];
		while (buf.length >= 4) {
			const len = buf.readUInt32BE(0);
			if (len < 1) bad("bad packet length");
			if (len > this.#maxPacket) bad("packet too long");
			if (buf.length < 4 + len) break;
			out.push(buf.subarray(4, 4 + len));
			buf = buf.subarray(4 + len);
		}
		// What is kept is copied so that it does not pin the (larger) chunk it came from.
		this.#buf = buf.length > 0 ? Buffer.from(buf) : Buffer.alloc(0);
		return out;
	}
	/** Call when the stream ended: bytes of an unfinished packet are an error. */
	finish(): void {
		if (this.#buf.length > 0) bad("truncated packet");
	}
}
