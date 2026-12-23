import { describe, expect, test } from "vitest";
import {
	ATTR,
	decodeAttrs,
	decodeRequest,
	decodeResponse,
	encodeAttrs,
	encodeRequest,
	encodeResponse,
	FrameParser,
	FX,
	FXF,
	FXP,
	Reader,
	SftpProtocolError,
	sanitizeStatusText,
	Writer,
} from "./packets.js";

/** A framed packet: length, type, body. */
const frame = (type: number, body: Buffer = Buffer.alloc(0)): Buffer => {
	const head = Buffer.alloc(5);
	head.writeUInt32BE(body.length + 1, 0);
	head.writeUInt8(type, 4);
	return Buffer.concat([head, body]);
};
/** The payload (type byte and data) of one framed packet, as the parser hands it out. */
const payloadOf = (framed: Buffer): Buffer => framed.subarray(4);

describe("Reader and Writer", () => {
	test("numbers and strings round trip, 64-bit numbers up to 2^53-1", () => {
		const w = new Writer();
		w.u8(7)
			.u32(0xfffffffe)
			.u64(Number.MAX_SAFE_INTEGER)
			.str("héllo")
			.str(Buffer.from([1, 2, 3]));
		const r = new Reader(w.bytes());
		expect(r.u8()).toBe(7);
		expect(r.u32()).toBe(0xfffffffe);
		expect(r.u64()).toBe(Number.MAX_SAFE_INTEGER);
		expect(r.bytes(100).toString("utf8")).toBe("héllo");
		expect([...r.bytes(100)]).toEqual([1, 2, 3]);
		r.end();
	});

	test("a number above 2^53-1 is refused", () => {
		const w = new Writer();
		w.u64Big(2n ** 53n);
		expect(() => new Reader(w.bytes()).u64()).toThrow(SftpProtocolError);
	});

	test("reading past the end, a string longer than its limit and trailing bytes are refused", () => {
		expect(() => new Reader(Buffer.from([0, 0])).u32()).toThrow(/truncated/);
		const w = new Writer();
		w.u32(50).raw(Buffer.alloc(10));
		expect(() => new Reader(w.bytes()).bytes(100)).toThrow(/truncated/);
		const w2 = new Writer();
		w2.str(Buffer.alloc(20));
		expect(() => new Reader(w2.bytes()).bytes(10)).toThrow(/too long/);
		const r = new Reader(Buffer.from([1, 2]));
		r.u8();
		expect(() => r.end()).toThrow(/trailing/);
	});

	test("a negative or fractional number cannot be written", () => {
		expect(() => new Writer().u64(-1)).toThrow();
		expect(() => new Writer().u64(1.5)).toThrow();
		expect(() => new Writer().u32(2 ** 32)).toThrow();
	});
});

describe("attributes", () => {
	test("every field round trips", () => {
		const attrs = {
			size: 1234567890123,
			uid: 1000,
			gid: 100,
			permissions: 0o100644,
			atime: 5,
			mtime: 1700000000,
		};
		expect(decodeAttrs(new Reader(encodeAttrs(attrs)))).toEqual(attrs);
	});

	test("no fields is four zero bytes", () => {
		expect(encodeAttrs({})).toEqual(Buffer.alloc(4));
		expect(decodeAttrs(new Reader(Buffer.alloc(4)))).toEqual({});
	});

	test("extended pairs are read and dropped", () => {
		const w = new Writer();
		w.u32((ATTR.SIZE | ATTR.EXTENDED) >>> 0)
			.u64(9)
			.u32(2)
			.str("a@example.com")
			.str("x")
			.str("b@example.com")
			.str("y");
		const r = new Reader(w.bytes());
		expect(decodeAttrs(r)).toEqual({ size: 9 });
		r.end();
	});

	test("an unknown flag bit is a protocol error", () => {
		const w = new Writer();
		w.u32(0x100);
		expect(() => decodeAttrs(new Reader(w.bytes()))).toThrow(SftpProtocolError);
	});

	test("an extended count the packet cannot hold is refused without allocating", () => {
		const w = new Writer();
		w.u32(ATTR.EXTENDED >>> 0).u32(0xffffffff);
		expect(() => decodeAttrs(new Reader(w.bytes()))).toThrow(SftpProtocolError);
	});
});

describe("requests", () => {
	const cases: Array<[string, Parameters<typeof encodeRequest>[0]]> = [
		["init", { type: FXP.INIT, version: 3, extensions: [] }],
		[
			"open",
			{
				type: FXP.OPEN,
				id: 1,
				path: "/a/b",
				pflags: FXF.WRITE | FXF.CREAT | FXF.EXCL,
				attrs: { permissions: 0o600 },
			},
		],
		["close", { type: FXP.CLOSE, id: 2, handle: Buffer.from("h1") }],
		[
			"read",
			{
				type: FXP.READ,
				id: 3,
				handle: Buffer.from("h1"),
				offset: 2 ** 40,
				length: 32768,
			},
		],
		[
			"write",
			{
				type: FXP.WRITE,
				id: 4,
				handle: Buffer.from("h1"),
				offset: 7,
				data: Buffer.from("data"),
			},
		],
		["lstat", { type: FXP.LSTAT, id: 5, path: "/x" }],
		["fstat", { type: FXP.FSTAT, id: 6, handle: Buffer.from("h") }],
		[
			"setstat",
			{
				type: FXP.SETSTAT,
				id: 7,
				path: "/x",
				attrs: { permissions: 0o755, atime: 1, mtime: 2 },
			},
		],
		[
			"fsetstat",
			{
				type: FXP.FSETSTAT,
				id: 8,
				handle: Buffer.from("h"),
				attrs: { size: 0 },
			},
		],
		["opendir", { type: FXP.OPENDIR, id: 9, path: "/d" }],
		["readdir", { type: FXP.READDIR, id: 10, handle: Buffer.from("h") }],
		["remove", { type: FXP.REMOVE, id: 11, path: "/x" }],
		[
			"mkdir",
			{ type: FXP.MKDIR, id: 12, path: "/d", attrs: { permissions: 0o755 } },
		],
		["rmdir", { type: FXP.RMDIR, id: 13, path: "/d" }],
		["realpath", { type: FXP.REALPATH, id: 14, path: "." }],
		["stat", { type: FXP.STAT, id: 15, path: "/x" }],
		["rename", { type: FXP.RENAME, id: 16, from: "/a", to: "/b" }],
		["readlink", { type: FXP.READLINK, id: 17, path: "/l" }],
		[
			"symlink",
			{ type: FXP.SYMLINK, id: 18, linkPath: "/l", targetPath: "/t" },
		],
		[
			"extended",
			{
				type: FXP.EXTENDED,
				id: 19,
				name: "posix-rename@openssh.com",
				data: Buffer.from([0, 0, 0, 1, 0x61]),
			},
		],
	];
	test.each(cases)("%s round trips", (_name, req) => {
		const framed = encodeRequest(req);
		expect(framed.readUInt32BE(0)).toBe(framed.length - 4);
		expect(decodeRequest(payloadOf(framed))).toEqual(req);
	});

	test("init carries extensions", () => {
		const req = {
			type: FXP.INIT,
			version: 3,
			extensions: [{ name: "x@example.com", data: "1" }],
		};
		expect(decodeRequest(payloadOf(encodeRequest(req)))).toEqual(req);
	});

	test("an unknown request type and a truncated request are refused", () => {
		expect(() => decodeRequest(payloadOf(frame(77)))).toThrow(
			SftpProtocolError,
		);
		expect(() =>
			decodeRequest(payloadOf(frame(FXP.READ, Buffer.from([0, 0, 0, 1])))),
		).toThrow(SftpProtocolError);
	});

	test("a path with NUL cannot be encoded", () => {
		expect(() =>
			encodeRequest({ type: FXP.STAT, id: 1, path: "/a\0b" }),
		).toThrow(/NUL/);
	});
});

describe("responses", () => {
	const cases: Array<[string, Parameters<typeof encodeResponse>[0]]> = [
		[
			"version",
			{
				type: FXP.VERSION,
				version: 3,
				extensions: [{ name: "posix-rename@openssh.com", data: "1" }],
			},
		],
		[
			"status",
			{
				type: FXP.STATUS,
				id: 1,
				code: FX.NO_SUCH_FILE,
				message: "No such file",
				lang: "",
			},
		],
		["handle", { type: FXP.HANDLE, id: 2, handle: Buffer.from("abc") }],
		["data", { type: FXP.DATA, id: 3, data: Buffer.from("payload") }],
		[
			"attrs",
			{
				type: FXP.ATTRS,
				id: 4,
				attrs: { size: 3, permissions: 0o100600, atime: 8, mtime: 9 },
			},
		],
		[
			"name",
			{
				type: FXP.NAME,
				id: 5,
				entries: [
					{
						filename: Buffer.from("a.txt"),
						longname: Buffer.from("-rw-r--r-- 1 u g 3 Jan 1 00:00 a.txt"),
						attrs: { size: 3 },
					},
					{
						filename: Buffer.from("dir"),
						longname: Buffer.from("drwxr-xr-x"),
						attrs: { permissions: 0o40755 },
					},
				],
			},
		],
		[
			"extended reply",
			{ type: FXP.EXTENDED_REPLY, id: 6, body: Buffer.from([1, 2, 3, 4]) },
		],
	];
	test.each(cases)("%s round trips", (_name, res) => {
		expect(decodeResponse(payloadOf(encodeResponse(res)))).toEqual(res);
	});

	test("a status without message and language (older servers) is accepted", () => {
		const w = new Writer();
		w.u32(9).u32(FX.FAILURE);
		const res = decodeResponse(payloadOf(frame(FXP.STATUS, w.bytes())));
		expect(res).toMatchObject({
			type: FXP.STATUS,
			id: 9,
			code: FX.FAILURE,
			message: "",
		});
	});

	test("status text is reduced to printable characters and 200 of them", () => {
		expect(
			sanitizeStatusText(Buffer.from("bad\x1b[31m red\0\n\u202e text")),
		).toBe("bad[31m red text");
		expect(sanitizeStatusText(Buffer.from("x".repeat(5000)))).toHaveLength(200);
		const res = decodeResponse(
			payloadOf(
				encodeResponse({
					type: FXP.STATUS,
					id: 1,
					code: 4,
					message: `${"é".repeat(400)}`,
					lang: "",
				}),
			),
		);
		expect(res.type === FXP.STATUS && [...res.message].length).toBe(200);
	});

	test("a version hello keeps at most 64 extensions and ignores nothing else", () => {
		const w = new Writer();
		w.u32(3);
		for (let i = 0; i < 100; i++) w.str(`e${i}@example.com`).str("1");
		const res = decodeResponse(payloadOf(frame(FXP.VERSION, w.bytes())));
		expect(res.type === FXP.VERSION && res.extensions).toHaveLength(64);
	});

	test("a name count the packet cannot hold is refused without allocating", () => {
		const w = new Writer();
		w.u32(1).u32(0xffffffff);
		expect(() => decodeResponse(payloadOf(frame(FXP.NAME, w.bytes())))).toThrow(
			SftpProtocolError,
		);
	});

	test("an unknown response type, a truncated body and trailing bytes are refused", () => {
		expect(() => decodeResponse(payloadOf(frame(FXP.OPEN)))).toThrow(
			SftpProtocolError,
		);
		expect(() =>
			decodeResponse(payloadOf(frame(FXP.HANDLE, Buffer.from([0, 0, 0, 1])))),
		).toThrow(/truncated/);
		const ok = encodeResponse({
			type: FXP.HANDLE,
			id: 1,
			handle: Buffer.from("h"),
		});
		expect(() =>
			decodeResponse(Buffer.concat([payloadOf(ok), Buffer.from([0])])),
		).toThrow(/trailing/);
	});

	test("a handle over 256 bytes is refused", () => {
		const w = new Writer();
		w.u32(1).str(Buffer.alloc(257));
		expect(() =>
			decodeResponse(payloadOf(frame(FXP.HANDLE, w.bytes()))),
		).toThrow(SftpProtocolError);
	});
});

describe("FrameParser", () => {
	test("splits packets that arrive in pieces and several in one chunk", () => {
		const a = frame(FXP.STATUS, Buffer.from("aaaa"));
		const b = frame(FXP.DATA, Buffer.from("bbbbbbbb"));
		const p = new FrameParser(1024);
		const all = Buffer.concat([a, b]);
		const out: Buffer[] = [];
		for (let i = 0; i < all.length; i += 3)
			out.push(...p.push(all.subarray(i, i + 3)));
		expect(out.map((x) => x.readUInt8(0))).toEqual([FXP.STATUS, FXP.DATA]);
		expect(out[1]?.subarray(1).toString()).toBe("bbbbbbbb");
		expect(p.buffered).toBe(0);
		expect(() => p.finish()).not.toThrow();
		expect(new FrameParser(1024).push(Buffer.concat([a, b]))).toHaveLength(2);
	});

	test("a length of zero or above the limit is refused as soon as the header is in", () => {
		const big = Buffer.alloc(4);
		big.writeUInt32BE(1025);
		expect(() => new FrameParser(1024).push(big)).toThrow(/too long/);
		expect(() => new FrameParser(1024).push(Buffer.alloc(4))).toThrow(/length/);
		const huge = Buffer.alloc(4);
		huge.writeUInt32BE(0xffffffff);
		expect(() => new FrameParser(1024).push(huge)).toThrow(SftpProtocolError);
	});

	test("the limit itself is accepted", () => {
		const p = new FrameParser(1024);
		const body = Buffer.alloc(1023);
		const out = p.push(frame(FXP.DATA, body));
		expect(out[0]).toHaveLength(1024);
	});

	test("a stream that ends in the middle of a packet is a protocol error", () => {
		const p = new FrameParser(1024);
		p.push(frame(FXP.DATA, Buffer.from("abcdef")).subarray(0, 8));
		expect(p.buffered).toBe(8);
		expect(() => p.finish()).toThrow(/truncated/);
	});

	test("never buffers more than one packet", () => {
		const p = new FrameParser(1024);
		const head = Buffer.alloc(4);
		head.writeUInt32BE(1024);
		p.push(head);
		expect(p.buffered).toBeLessThanOrEqual(4 + 1024);
	});
});

/**
 * Written out by hand from draft-ietf-secsh-filexfer-02 (and OpenSSH's PROTOCOL 4.1 for SYMLINK), not with this codec: the round
 * trips above and the fake server share it, so a wrong field order or flag value would pass them.
 */
describe("bytes as the protocol writes them", () => {
	const hex = (...parts: string[]) =>
		Buffer.from(parts.join("").replaceAll(" ", ""), "hex");

	test("OPEN with flags and permissions", () => {
		const wire = hex(
			"00000017 03 00000007",
			"00000002 2f61", // "/a"
			"0000002a", // WRITE | CREAT | EXCL
			"00000004 00000180", // permissions 0600
		);
		expect(
			encodeRequest({
				type: FXP.OPEN,
				id: 7,
				path: "/a",
				pflags: FXF.WRITE | FXF.CREAT | FXF.EXCL,
				attrs: { permissions: 0o600 },
			}),
		).toEqual(wire);
	});

	test("READ at an offset of 4 GiB", () => {
		const wire = hex(
			"00000016 05 00000008",
			"00000001 68",
			"0000000100000000",
			"00008000",
		);
		expect(
			encodeRequest({
				type: FXP.READ,
				id: 8,
				handle: Buffer.from("h"),
				offset: 2 ** 32,
				length: 32768,
			}),
		).toEqual(wire);
	});

	test("SYMLINK in OpenSSH's order: the target first", () => {
		const wire = hex("00000011 14 0000000b", "00000002 2f74", "00000002 2f6c");
		expect(
			encodeRequest({
				type: FXP.SYMLINK,
				id: 11,
				linkPath: "/l",
				targetPath: "/t",
			}),
		).toEqual(wire);
	});

	test("STATUS with a message", () => {
		const wire = hex(
			"00000015 65 00000009 00000002",
			"00000002 6e6f", // "no"
			"00000002 656e", // "en"
		);
		expect(decodeResponse(payloadOf(wire))).toEqual({
			type: FXP.STATUS,
			id: 9,
			code: FX.NO_SUCH_FILE,
			message: "no",
			lang: "en",
		});
	});

	test("NAME with one entry", () => {
		const wire = hex(
			"00000025 68 0000000a 00000001",
			"00000001 66", // filename "f"
			"00000003 6c2066", // longname "l f"
			"00000005 0000000000000400 000081a4", // size 1024, mode 0100644
		);
		expect(decodeResponse(payloadOf(wire))).toEqual({
			type: FXP.NAME,
			id: 10,
			entries: [
				{
					filename: Buffer.from("f"),
					longname: Buffer.from("l f"),
					attrs: { size: 1024, permissions: 0o100644 },
				},
			],
		});
	});
});
