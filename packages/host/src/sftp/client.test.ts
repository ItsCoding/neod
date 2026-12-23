import { once } from "node:events";
import {
	existsSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	SftpClient,
	SftpConnectionError,
	type SftpListing,
	SftpStatusError,
} from "./client.js";
import {
	decodeRequest,
	encodeResponse,
	FrameParser,
	FX,
	FXP,
} from "./packets.js";
import {
	ANY,
	collect,
	pattern,
	type Served,
	scripted,
	serve,
	settle,
} from "./test-support.js";

let s: Served | undefined;
afterEach(() => {
	s?.dispose();
	s = undefined;
});
const up = async (...args: Parameters<typeof serve>): Promise<Served> => {
	s = await serve(...args);
	return s;
};
const reasonOf = async (p: Promise<unknown>): Promise<string> => {
	try {
		await p;
	} catch (err) {
		if (err instanceof SftpStatusError || err instanceof SftpConnectionError)
			return err.reason;
		throw err;
	}
	throw new Error("did not fail");
};

describe("hello", () => {
	test("reads the extensions of the server", async () => {
		const { client } = await up();
		expect(client.features).toEqual({
			posixRename: true,
			statvfs: true,
			fsync: true,
			limits: true,
		});
		expect(client.alive).toBe(true);
	});

	test("a server that offers none works with the baseline", async () => {
		const { client } = await up(
			{},
			{
				extensions: {
					posixRename: false,
					statvfs: false,
					fsync: false,
					limits: false,
				},
			},
		);
		expect(client.features).toEqual({
			posixRename: false,
			statvfs: false,
			fsync: false,
			limits: false,
		});
		expect(await client.realpath("/")).toBe("/");
	});

	test("the limits of the server narrow the sizes of reads and writes", async () => {
		const { client, server } = await up(
			{ "f.bin": pattern(100_000) },
			{
				limits: {
					maxPacket: 8192,
					maxRead: 4096,
					maxWrite: 2048,
					maxHandles: 3,
				},
			},
		);
		expect(client.limits).toMatchObject({
			readChunk: 4096,
			writeChunk: 2048,
			maxHandles: 3,
		});
		expect((await collect(client.createReadStream("/f.bin", ANY))).length).toBe(
			100_000,
		);
		const reads = server.requests.filter((r) => r.type === FXP.READ);
		expect(reads.length).toBeGreaterThan(20);
		for (const r of reads)
			if (r.type === FXP.READ) expect(r.length).toBeLessThanOrEqual(4096);
	});

	test("a limit of 0 means the server states none: the defaults stay", async () => {
		const { client } = await up(
			{},
			{ limits: { maxPacket: 0, maxRead: 0, maxWrite: 0, maxHandles: 0 } },
		);
		expect(client.limits).toMatchObject({
			readChunk: 32768,
			writeChunk: 32768,
			maxHandles: 16,
		});
	});
});

describe("calls", () => {
	test("realpath", async () => {
		const { client } = await up();
		expect(await client.realpath(".")).toBe("/");
		expect(await client.realpath("/a/../b")).toBe("/b");
	});

	test("stat and lstat tell files, folders and links apart; readlink gives the target", async () => {
		const { client, root } = await up({ "dir/a.txt": "hello" });
		symlinkSync("dir", join(root, "to-dir"));
		symlinkSync("/etc", join(root, "to-etc"));
		const file = await client.stat("/dir/a.txt");
		expect(file).toMatchObject({ kind: "file", size: 5 });
		expect(file.mtime).toBeGreaterThan(1_600_000_000);
		expect((await client.stat("/dir")).kind).toBe("dir");
		expect((await client.lstat("/to-dir")).kind).toBe("link");
		expect((await client.stat("/to-dir")).kind).toBe("dir");
		expect(await client.readlink("/to-etc")).toBe("/etc");
	});

	test("a missing file is a status error with a reason, and the connection stays", async () => {
		const { client } = await up();
		const err = await client.stat("/nope").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SftpStatusError);
		expect(err).toMatchObject({ reason: "no-such-file", code: 2 });
		expect(client.alive).toBe(true);
		expect(await client.realpath("/")).toBe("/");
	});

	test("a path with NUL is refused before it is sent", async () => {
		const { client, server } = await up();
		const before = server.requests.length;
		await expect(client.stat("/a\0b")).rejects.toThrow(/NUL/);
		expect(server.requests.length).toBe(before);
		expect(client.alive).toBe(true);
	});

	test("readdir lists names without . and .., across several answers", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 10; i++) files[`d/f${i}.txt`] = "x".repeat(i);
		const { client, root } = await up(files, { dirBatch: 3 });
		symlinkSync("f1.txt", join(root, "d", "link"));
		const res = await client.readdir("/d", { maxEntries: 100 });
		if (!res.complete) throw new Error("a partial listing");
		expect(res.entries.map((e) => e.name).sort()).toEqual(
			[...Object.keys(files).map((n) => n.slice(2)), "link"].sort(),
		);
		expect(res.entries.find((e) => e.name === "f4.txt")?.attrs).toMatchObject({
			kind: "file",
			size: 4,
		});
		expect(res.entries.find((e) => e.name === "link")?.attrs.kind).toBe("link");
	});

	test("readdir stops at the cap and says so; exactly the cap is not cut", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 25; i++) files[`d/f${i}`] = "";
		const { client, server } = await up(files, { dirBatch: 4 });
		const cut = await client.readdir("/d", { maxEntries: 10 });
		if (cut.complete) throw new Error("not marked as partial");
		expect(cut.partialEntries).toHaveLength(10);
		expect(cut).toMatchObject({ cut: true, skipped: 0 });
		expect(server.stats.openHandles).toBe(0);
		const exact = await client.readdir("/d", { maxEntries: 25 });
		if (!exact.complete) throw new Error("a partial listing");
		expect(exact.entries).toHaveLength(25);
	});

	test("readdir of a file or a missing folder fails with a status", async () => {
		const { client, server } = await up({ f: "x" });
		expect(
			await reasonOf(client.readdir("/f", { maxEntries: 5 })),
		).toBeTruthy();
		expect(await reasonOf(client.readdir("/nope", { maxEntries: 5 }))).toBe(
			"no-such-file",
		);
		expect(server.stats.openHandles).toBe(0);
	});

	test("mkdir, rmdir and remove", async () => {
		const { client, root } = await up({ f: "x", "full/inner": "y" });
		await client.mkdir("/new");
		expect(statSync(join(root, "new")).isDirectory()).toBe(true);
		expect(await reasonOf(client.mkdir("/new"))).toBe("failure");
		await client.rmdir("/new");
		expect(existsSync(join(root, "new"))).toBe(false);
		expect(await reasonOf(client.rmdir("/full"))).toBe("failure");
		await client.remove("/f");
		expect(existsSync(join(root, "f"))).toBe(false);
		expect(await reasonOf(client.remove("/f"))).toBe("no-such-file");
	});

	test("rename without replace refuses an existing target; with replace it uses posix-rename", async () => {
		const { client, root, server } = await up({ a: "A", b: "B", c: "C" });
		expect(await reasonOf(client.rename("/a", "/b", { replace: false }))).toBe(
			"exists",
		);
		expect(readFileSync(join(root, "b"), "utf8")).toBe("B");
		await client.rename("/a", "/b", { replace: true });
		expect(readFileSync(join(root, "b"), "utf8")).toBe("A");
		expect(
			server.requests.some(
				(r) => r.type === FXP.EXTENDED && r.name === "posix-rename@openssh.com",
			),
		).toBe(true);
		await client.rename("/c", "/d", { replace: false });
		expect(readFileSync(join(root, "d"), "utf8")).toBe("C");
	});

	test("rename with replace is refused when the server has no posix-rename, and sends nothing", async () => {
		const { client, root, server } = await up(
			{ a: "A", b: "B" },
			{ extensions: { posixRename: false } },
		);
		const before = server.requests.length;
		expect(await reasonOf(client.rename("/a", "/b", { replace: true }))).toBe(
			"unsupported",
		);
		expect(server.requests.length).toBe(before);
		expect(readFileSync(join(root, "b"), "utf8")).toBe("B");
	});

	test("statvfs names the file system", async () => {
		const { client, root } = await up(
			{},
			{ fsidOf: (path) => (path.endsWith("mounted") ? 2 : 1) },
		);
		writeFileSync(join(root, "mounted"), "x", { mode: 0o644 });
		expect((await client.statvfs("/")).fsid).toBe("1");
		expect((await client.statvfs("/mounted")).fsid).toBe("2");
	});

	test("statvfs gives sizes when offered and is unsupported when not", async () => {
		const { client } = await up();
		const v = await client.statvfs("/");
		expect(v.totalBytes).toBeGreaterThan(0);
		expect(v.freeBytes).toBeLessThanOrEqual(v.totalBytes);
		s?.dispose();
		const none = await up({}, { extensions: { statvfs: false } });
		expect(await reasonOf(none.client.statvfs("/"))).toBe("unsupported");
	});
});

describe("download", () => {
	test("a 10 MiB file arrives in order", async () => {
		const data = pattern(10 * 1024 * 1024 + 123);
		const { client } = await up({ "big.bin": data });
		const got = await collect(client.createReadStream("/big.bin", ANY));
		expect(got.length).toBe(data.length);
		expect(got.equals(data)).toBe(true);
	});

	test("it is pipelined, at most 16 requests in flight", async () => {
		const { client, server } = await up(
			{ "big.bin": pattern(4 * 1024 * 1024) },
			{ latencyMs: 1 },
		);
		await collect(client.createReadStream("/big.bin", ANY));
		expect(server.stats.maxUnanswered).toBeGreaterThan(4);
		expect(server.stats.maxUnanswered).toBeLessThanOrEqual(16);
	});

	test("answers in any order and short answers still give the right bytes", async () => {
		const data = pattern(300_000);
		const { client } = await up(
			{ "f.bin": data },
			{ shuffle: true, latencyMs: 4, readCap: 1000 },
		);
		expect(
			(await collect(client.createReadStream("/f.bin", ANY))).equals(data),
		).toBe(true);
	});

	test("a byte range, inclusive at both ends, and a range past the end", async () => {
		const data = pattern(200_000);
		const { client } = await up({ "f.bin": data });
		const mid = await collect(
			client.createReadStream("/f.bin", {
				...ANY,
				start: 70_000,
				end: 130_000,
			}),
		);
		expect(mid.equals(data.subarray(70_000, 130_001))).toBe(true);
		const tail = await collect(
			client.createReadStream("/f.bin", {
				...ANY,
				start: 199_000,
				end: 900_000,
			}),
		);
		expect(tail.equals(data.subarray(199_000))).toBe(true);
		expect(
			(
				await collect(
					client.createReadStream("/f.bin", { ...ANY, start: 500_000 }),
				)
			).length,
		).toBe(0);
		expect(
			(
				await collect(
					client.createReadStream("/f.bin", { ...ANY, start: 5, end: 5 }),
				)
			).equals(data.subarray(5, 6)),
		).toBe(true);
	});

	test("an empty file ends at once; a missing file fails with its status", async () => {
		const { client } = await up({ empty: "" });
		expect((await collect(client.createReadStream("/empty", ANY))).length).toBe(
			0,
		);
		await expect(
			collect(client.createReadStream("/nope", ANY)),
		).rejects.toMatchObject({ reason: "no-such-file" });
	});

	test("a reader that does not read holds the server back, and the handle is closed when it stops", async () => {
		const { client, server } = await up({
			"big.bin": pattern(10 * 1024 * 1024),
		});
		const stream = client.createReadStream("/big.bin", ANY);
		stream.once("readable", () => undefined);
		await new Promise((r) => setTimeout(r, 300));
		expect(
			server.requests.filter((r) => r.type === FXP.READ).length,
		).toBeLessThan(60);
		stream.destroy();
		await new Promise((r) => setTimeout(r, 100));
		expect(server.stats.openHandles).toBe(0);
		expect(client.alive).toBe(true);
	});

	test("the handles are closed after a download", async () => {
		const { client, server } = await up({ f: "abc" });
		await collect(client.createReadStream("/f", ANY));
		expect(server.stats.openHandles).toBe(0);
	});

	test("more files open than the server allows fails the extra one, not the connection", async () => {
		const { client } = await up(
			{ f: pattern(1_000_000) },
			{
				limits: {
					maxPacket: 262_144,
					maxRead: 65_536,
					maxWrite: 65_536,
					maxHandles: 2,
				},
			},
		);
		const streams = [1, 2, 3].map(() => client.createReadStream("/f", ANY));
		const results = await Promise.allSettled(streams.map((st) => collect(st)));
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
		expect(
			(results.find((r) => r.status === "rejected") as PromiseRejectedResult)
				.reason,
		).toMatchObject({ reason: "busy" });
		expect(client.alive).toBe(true);
	});
});

describe("upload", () => {
	const write = async (
		stream: NodeJS.WritableStream,
		data: Buffer,
		piece = 70_000,
	): Promise<void> => {
		for (let i = 0; i < data.length; i += piece) {
			if (!stream.write(data.subarray(i, i + piece)))
				await new Promise((r) => stream.once("drain", r));
		}
		await new Promise<void>((resolve, reject) => {
			stream.once("finish", resolve);
			stream.once("error", reject);
			stream.end();
		});
	};

	test("5 MiB land intact, are synced, and the handle is closed", async () => {
		const data = pattern(5 * 1024 * 1024 + 7);
		const { client, root, server } = await up();
		await write(client.createWriteStream("/up.bin", { exclusive: true }), data);
		expect(readFileSync(join(root, "up.bin")).equals(data)).toBe(true);
		expect(server.stats.fsyncs).toBe(1);
		expect(server.stats.openHandles).toBe(0);
	});

	test("it is pipelined, at most 16 writes in flight", async () => {
		const { client, server } = await up({}, { latencyMs: 1 });
		await write(
			client.createWriteStream("/up.bin", { exclusive: true }),
			pattern(3 * 1024 * 1024),
		);
		expect(server.stats.maxUnanswered).toBeGreaterThan(4);
		expect(server.stats.maxUnanswered).toBeLessThanOrEqual(16);
	});

	test("answers in any order do not matter", async () => {
		const data = pattern(600_000);
		const { client, root } = await up({}, { shuffle: true, latencyMs: 4 });
		await write(client.createWriteStream("/up.bin", { exclusive: true }), data);
		expect(readFileSync(join(root, "up.bin")).equals(data)).toBe(true);
	});

	test("no fsync when the server does not offer it", async () => {
		const { client, server } = await up({}, { extensions: { fsync: false } });
		await write(
			client.createWriteStream("/up.bin", { exclusive: true }),
			Buffer.from("abc"),
		);
		expect(server.stats.fsyncs).toBe(0);
	});

	test("exclusive create refuses an existing file and leaves it alone", async () => {
		const { client, root } = await up({ "have.txt": "old" });
		const stream = client.createWriteStream("/have.txt", { exclusive: true });
		const err = await new Promise<unknown>((resolve) => {
			stream.once("error", resolve);
			stream.write("new");
		});
		expect(err).toMatchObject({ reason: "exists" });
		expect(readFileSync(join(root, "have.txt"), "utf8")).toBe("old");
	});

	test("without exclusive, an existing file is replaced", async () => {
		const { client, root } = await up({
			"have.txt": "old content that is long",
		});
		await write(
			client.createWriteStream("/have.txt", { exclusive: false }),
			Buffer.from("new"),
		);
		expect(readFileSync(join(root, "have.txt"), "utf8")).toBe("new");
	});

	test("an empty upload creates an empty file", async () => {
		const { client, root } = await up();
		await write(
			client.createWriteStream("/empty", { exclusive: true }),
			Buffer.alloc(0),
		);
		expect(statSync(join(root, "empty")).size).toBe(0);
	});

	test("a write into a folder that is not there fails with its status", async () => {
		const { client } = await up();
		const stream = client.createWriteStream("/nope/f", { exclusive: true });
		const err = await new Promise<unknown>((resolve) => {
			stream.once("error", resolve);
			stream.write("x");
		});
		expect(err).toMatchObject({ reason: "no-such-file" });
	});
});

describe("closing", () => {
	test("close() ends the connection; later calls fail with the closed text; the close event fires once", async () => {
		const { client } = await up();
		let closes = 0;
		client.on("close", () => closes++);
		client.close();
		await expect(client.stat("/")).rejects.toMatchObject({
			reason: "closed",
			message: "The connection to web-02 is closed",
		});
		client.close();
		expect(client.alive).toBe(false);
		expect(closes).toBe(1);
	});

	test("the server ending the stream ends every pending call and fires close", async () => {
		const { client, server } = await up({}, { latencyMs: 200 });
		let closed = false;
		client.on("close", () => {
			closed = true;
		});
		const calls = [
			client.stat("/"),
			client.realpath("/"),
			client.readdir("/", { maxEntries: 3 }),
		];
		await new Promise((r) => setTimeout(r, 20));
		server.close();
		const results = await Promise.allSettled(calls);
		for (const r of results)
			expect(r).toMatchObject({
				status: "rejected",
				reason: { reason: "lost", message: "The connection to web-02 dropped" },
			});
		expect(closed).toBe(true);
		expect(client.alive).toBe(false);
	});
});

// A file written by the test itself, so that `writeFileSync` stays an import that is used.
test("the helpers write into the served folder", async () => {
	const { client, root } = await up();
	writeFileSync(join(root, "late.txt"), "late");
	expect((await client.stat("/late.txt")).size).toBe(4);
});

describe("the byte cap of a download", () => {
	const size = 100_000;
	const data = pattern(size);

	test("a file of exactly the cap arrives", async () => {
		const { client } = await up({ f: data });
		const got = await collect(
			client.createReadStream("/f", { maxBytes: size }),
		);
		expect(got.equals(data)).toBe(true);
	});

	test("a file one byte over the cap is an error", async () => {
		const { client } = await up({ f: data });
		expect(
			await reasonOf(
				collect(client.createReadStream("/f", { maxBytes: size - 1 })),
			),
		).toBe("too-large");
		expect(client.alive).toBe(true);
	});

	test("the cap counts the bytes of the stream: a range that fits it arrives from a larger file", async () => {
		const { client } = await up({ f: data });
		const got = await collect(
			client.createReadStream("/f", { start: 90_000, maxBytes: 10_000 }),
		);
		expect(got.equals(data.subarray(90_000))).toBe(true);
		const part = await collect(
			client.createReadStream("/f", { start: 10, end: 19, maxBytes: 10 }),
		);
		expect(part.equals(data.subarray(10, 20))).toBe(true);
	});

	test("a cap of 0 takes an empty file and nothing else", async () => {
		const { client } = await up({ empty: "", one: "x" });
		expect(
			(await collect(client.createReadStream("/empty", { maxBytes: 0 })))
				.length,
		).toBe(0);
		expect(
			await reasonOf(collect(client.createReadStream("/one", { maxBytes: 0 }))),
		).toBe("too-large");
	});

	test.each([
		{ maxBytes: Number.NaN },
		{ maxBytes: Number.POSITIVE_INFINITY },
		{ maxBytes: -1 },
		{ maxBytes: 10, start: Number.NaN },
		{ maxBytes: 10, start: -1 },
		{ maxBytes: 10, end: Number.NaN },
		{ maxBytes: 10, end: 1.5 },
	])(
		"%o is refused before anything is sent",
		{ timeout: 1000 },
		async (options) => {
			const { client, server } = await up({ f: data });
			await expect(
				collect(client.createReadStream("/f", options)),
			).rejects.toThrow(RangeError);
			expect(server.requests.filter((r) => r.type === FXP.OPEN)).toEqual([]);
		},
	);

	test("the caller has to set it (checked by tsc)", () => {
		const without = (client: SftpClient) => [
			// @ts-expect-error no options: no cap
			client.createReadStream("/f"),
			// @ts-expect-error options without a cap
			client.createReadStream("/f", { start: 1 }),
		];
		expect(typeof without).toBe("function");
	});
});

describe("a listing that is not the whole folder", () => {
	test("its names cannot be reached without looking at `complete` (checked by tsc)", () => {
		const unchecked = (listing: SftpListing) =>
			// @ts-expect-error `entries` is only there once `complete` was checked
			listing.entries;
		const checked = (listing: SftpListing) =>
			listing.complete ? listing.entries : listing.partialEntries;
		expect([typeof unchecked, typeof checked]).toEqual([
			"function",
			"function",
		]);
	});

	test("a listing that was asked to stop ends after the answer on its way and closes the folder", async () => {
		const server = await scripted();
		const stop = new AbortController();
		const listing = server.client.readdir("/d", {
			maxEntries: 100,
			signal: stop.signal,
		});
		const failed = expect(listing).rejects.toMatchObject({
			name: "AbortError",
		});
		const next = async () => {
			await settle();
			const [req] = server.take();
			if (!req) throw new Error("no request");
			return req;
		};
		const open = await next();
		await server.send({
			type: FXP.HANDLE,
			id: open.id,
			handle: Buffer.from("d"),
		});
		const first = await next();
		stop.abort();
		await server.send({
			type: FXP.NAME,
			id: first.id,
			entries: [
				{ filename: Buffer.from("a"), longname: Buffer.alloc(0), attrs: {} },
			],
		});
		const close = await next();
		expect(close.type).toBe(FXP.CLOSE);
		await server.send({
			type: FXP.STATUS,
			id: close.id,
			code: 0,
			message: "",
			lang: "",
		});
		await failed;
		expect(server.client.alive).toBe(true);
		server.client.close();
	});
});

describe("limits on what is asked for", () => {
	test("at most 16 files are open on the server at once", async () => {
		const { client, server } = await up({ f: "x" });
		const open = Array.from({ length: 16 }, () =>
			client.createReadStream("/f", ANY),
		);
		await expect(collect(client.createReadStream("/f", ANY))).rejects.toThrow(
			"Too many files open on the server",
		);
		await vi.waitFor(() => expect(server.stats.openHandles).toBe(16));
		for (const stream of open) stream.destroy();
		await vi.waitFor(() => expect(server.stats.openHandles).toBe(0));
		expect((await collect(client.createReadStream("/f", ANY))).length).toBe(1);
	});

	test("a path that cannot be sent is refused here and nothing reaches the server", async () => {
		const { client, server } = await up();
		const sent = server.requests.length;
		const long = `/${"a".repeat(4096)}`;
		// 2048 characters of two bytes each, with the slash 4097 bytes.
		const wide = `/${String.fromCharCode(0xe9).repeat(2048)}`;
		const withNul = `/a${String.fromCharCode(0)}b`;
		for (const call of [
			() => client.stat(long),
			() => client.stat(wide),
			() => client.rename("/a", long, { replace: false }),
			() => client.rename("/a", long, { replace: true }),
			() => client.rename(withNul, "/c", { replace: true }),
			() => client.statvfs(long),
			() => client.statvfs(withNul),
		])
			await expect(call()).rejects.toThrow(RangeError);
		expect(server.requests.length).toBe(sent);
		expect(client.alive).toBe(true);
		// 4096 bytes are sent; it is the server that says no.
		await expect(client.stat(long.slice(0, 4096))).rejects.toBeInstanceOf(
			SftpStatusError,
		);
		expect(server.requests.length).toBe(sent + 1);
	});
});

describe("a connection that ends", () => {
	test("one that breaks in the same bytes as the last answer of the hello is not handed out", async () => {
		const io = { stdin: new PassThrough(), stdout: new PassThrough() };
		const parser = new FrameParser(1024 * 1024);
		io.stdin.on("data", (chunk: Buffer) => {
			for (const payload of parser.push(chunk)) {
				const req = decodeRequest(payload);
				if (req.type === FXP.INIT)
					io.stdout.write(
						encodeResponse({
							type: FXP.VERSION,
							version: 3,
							extensions: [{ name: "limits@openssh.com", data: "1" }],
						}),
					);
				else
					io.stdout.write(
						Buffer.concat([
							encodeResponse({
								type: FXP.STATUS,
								id: req.id,
								code: FX.OP_UNSUPPORTED,
								message: "",
								lang: "",
							}),
							// and an answer nobody asked for
							encodeResponse({
								type: FXP.STATUS,
								id: req.id + 1000,
								code: FX.OK,
								message: "",
								lang: "",
							}),
						]),
					);
			}
		});
		await expect(
			SftpClient.open(io, { name: "web-02" }),
		).rejects.toBeInstanceOf(SftpConnectionError);
	});

	test("transfers that wait for their reader or writer hear of it", async () => {
		const { client, server } = await up({ "f.bin": pattern(2 * 1024 * 1024) });
		const write = client.createWriteStream("/w", { exclusive: true });
		const writeFailed = once(write, "error");
		await new Promise((resolve) => write.write("abc", resolve));
		// nobody takes the bytes: the reads that fit are answered, and then nothing more is asked
		const read = client.createReadStream("/f.bin", ANY);
		const readFailed = once(read, "error");
		await new Promise((resolve) => setTimeout(resolve, 100));
		server.close();
		const [[first], [second]] = await Promise.all([writeFailed, readFailed]);
		expect(first).toBeInstanceOf(SftpConnectionError);
		expect(second).toBeInstanceOf(SftpConnectionError);
	}, 3000);

	test("a download that has arrived whole is still delivered", async () => {
		const data = pattern(1000);
		const { client, server } = await up({ "f.bin": data });
		const read = client.createReadStream("/f.bin", {
			end: 999,
			maxBytes: 1000,
		});
		await once(read, "readable");
		server.close();
		await settle();
		expect(await collect(read)).toEqual(data);
	});
});

describe("a file written in the place of another", () => {
	const written = async (
		refuse: boolean,
		like: { uid?: number; gid?: number; mode: number },
	) => {
		const { client, server, root } = await up(
			{},
			{
				intercept: (req) =>
					refuse && req.type === FXP.FSETSTAT && req.attrs.gid !== undefined
						? { code: FX.PERMISSION_DENIED }
						: undefined,
			},
		);
		const file = client.createWriteStream("/f", { exclusive: true, like });
		file.end("x");
		await finished(file);
		return { file, server, made: statSync(join(root, "f")) };
	};

	test("owner, group and mode are set on the open file, never by its name", async () => {
		const uid = process.getuid?.() ?? 0;
		const { file, server, made } = await written(true, {
			uid,
			gid: 4242,
			mode: 0o640,
		});
		expect(file.ownerKept).toBe(false);
		expect(made.mode & 0o777).toBe(0o640);
		const types = server.requests.map((r) => r.type);
		expect(types).not.toContain(FXP.SETSTAT);
		expect(types.filter((type) => type === FXP.FSETSTAT)).toHaveLength(2);
		// before the file is closed
		expect(types.lastIndexOf(FXP.FSETSTAT)).toBeLessThan(
			types.indexOf(FXP.CLOSE),
		);
	});

	test("when owner and group together are refused, the group alone is asked for", async () => {
		const uid = process.getuid?.() ?? 0;
		const { file, server } = await written(true, {
			uid: uid + 1,
			gid: 4242,
			mode: 0o640,
		});
		expect(file.ownerKept).toBe(false);
		expect(
			server.requests.flatMap((r) =>
				r.type === FXP.FSETSTAT && r.attrs.gid !== undefined ? [r.attrs] : [],
			),
		).toEqual([
			{ uid: uid + 1, gid: 4242 },
			{ uid, gid: 4242 },
		]);
	});

	test("no set-id bit is set on a file whose owner or group could not be given", async () => {
		const uid = process.getuid?.() ?? 0;
		const refused = await written(true, { uid, gid: 4242, mode: 0o6755 });
		expect(refused.made.mode & 0o7777).toBe(0o755);
		// a server that does not say who owns the old file: nobody can tell that the new one is theirs
		const unknown = await written(false, { mode: 0o4755 });
		expect(unknown.made.mode & 0o7777).toBe(0o755);
	});

	test("set-id bits stay where owner and group are those of the old file", async () => {
		const { client, root } = await up({ own: "" });
		const { uid, gid } = statSync(join(root, "own"));
		const file = client.createWriteStream("/f", {
			exclusive: true,
			like: { uid, gid, mode: 0o4755 },
		});
		file.end("x");
		await finished(file);
		expect(statSync(join(root, "f")).mode & 0o7777).toBe(0o4755);
	});

	test("an owner it has already is not asked for", async () => {
		const { client, server, root } = await up({ own: "" });
		const { uid, gid } = statSync(join(root, "own"));
		const file = client.createWriteStream("/f", {
			exclusive: true,
			like: { uid, gid, mode: 0o600 },
		});
		file.end("x");
		await finished(file);
		expect(file.ownerKept).toBe(true);
		expect(server.requests.filter((r) => r.type === FXP.FSETSTAT)).toHaveLength(
			1,
		);
	});
});
