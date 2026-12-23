/**
 * What the client does with a server that lies, stalls or drops. Each case ends the connection (or the one call) with the one
 * sentence of the plan, leaves no promise pending, and keeps memory bounded.
 */
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SftpClient, SftpConnectionError, SftpStatusError } from "./client.js";
import { createFakeSftpServer, type HostileMode } from "./fake-server.js";
import { encodeResponse, FrameParser, FX, FXP } from "./packets.js";
import {
	ANY,
	collect,
	makeRoot,
	pattern,
	type Served,
	scripted,
	serve,
	settle,
} from "./test-support.js";

const VIOLATION = "web-02 sent an answer neod does not accept";

let s: Served | undefined;
const roots: Array<() => void> = [];
afterEach(() => {
	s?.dispose();
	s = undefined;
	for (const r of roots.splice(0)) r();
});

/** A client on a server that turns hostile. `timeoutMs` is short so that stalls end quickly. */
const hostile = async (
	mode: HostileMode,
	opts: {
		after?: number;
		files?: Record<string, string | Buffer>;
		timeoutMs?: number;
		server?: Parameters<typeof serve>[1];
	} = {},
): Promise<Served> => {
	s = await serve(
		opts.files ?? { "f.bin": pattern(2 * 1024 * 1024), small: "x" },
		{ hostile: { mode, after: opts.after }, ...opts.server },
		{ timeoutMs: opts.timeoutMs ?? 500 },
	);
	return s;
};

/** The error of a call that must fail. */
const failure = async (p: Promise<unknown>): Promise<unknown> => {
	try {
		await p;
	} catch (err) {
		return err;
	}
	throw new Error("did not fail");
};
const violation = (err: unknown): void => {
	expect(err).toBeInstanceOf(SftpConnectionError);
	expect(err).toMatchObject({ reason: "violation", message: VIOLATION });
};
/** The connection is closed from our side: the client is dead and has let go of both streams. */
const gone = (served: Served): void => {
	expect(served.client.alive).toBe(false);
	expect(served.server.io.stdin.destroyed).toBe(true);
};

describe("a hello that is not version 3", () => {
	test.each(["version-4", "version-2", "garbage-at-start"] as const)(
		"%s",
		async (mode) => {
			const root = makeRoot();
			const server = createFakeSftpServer({ root, hostile: { mode } });
			const err = await failure(
				SftpClient.open(server.io, { name: "web-02", timeoutMs: 500 }),
			);
			violation(err);
			expect(server.io.stdin.destroyed).toBe(true);
			server.close();
		},
	);

	test("a limits answer with a packet size of 10 bytes", async () => {
		const root = makeRoot();
		const server = createFakeSftpServer({
			root,
			hostile: { mode: "limits-tiny" },
		});
		violation(
			await failure(
				SftpClient.open(server.io, { name: "web-02", timeoutMs: 500 }),
			),
		);
		server.close();
	});

	test("no hello at all times out and closes", async () => {
		const root = makeRoot();
		const server = createFakeSftpServer({
			root,
			hostile: { mode: "no-hello" },
		});
		const started = Date.now();
		const err = await failure(
			SftpClient.open(server.io, { name: "web-02", timeoutMs: 100 }),
		);
		expect(err).toMatchObject({
			reason: "timeout",
			message: "web-02 did not answer in time",
		});
		expect(Date.now() - started).toBeLessThan(1500);
		expect(server.io.stdin.destroyed).toBe(true);
		server.close();
	});

	test("a stream that ends before the hello is a lost connection", async () => {
		const io = { stdin: new PassThrough(), stdout: new PassThrough() };
		const opening = SftpClient.open(io, { name: "web-02", timeoutMs: 500 });
		io.stdout.end();
		expect(await failure(opening)).toMatchObject({
			reason: "lost",
			message: "The connection to web-02 dropped",
		});
	});
});

describe("packets that break the frame", () => {
	test.each([
		"oversized-packet",
		"huge-length",
		"zero-length",
		"truncated-packet",
	] as const)("%s closes the connection", async (mode) => {
		const served = await hostile(mode);
		const calls = [
			served.client.stat("/small"),
			served.client.stat("/small"),
			served.client.realpath("/"),
		];
		const results = await Promise.allSettled(calls);
		// The first call got the broken answer; every call ends with an error, none stays pending.
		for (const r of results) expect(r.status).toBe("rejected");
		violation((results[0] as PromiseRejectedResult).reason);
		gone(served);
		violation(await failure(served.client.stat("/small")));
	});

	test("a packet over the limit the client was opened with is refused even when the server says it may send more", async () => {
		const served = await hostile("oversized-packet", {
			server: {
				limits: {
					maxPacket: 10_000_000,
					maxRead: 65_536,
					maxWrite: 65_536,
					maxHandles: 16,
				},
			},
		});
		violation(await failure(served.client.stat("/small")));
	});
});

describe("answers that do not belong", () => {
	test.each(["unknown-type", "unknown-id", "wrong-type"] as const)(
		"%s",
		async (mode) => {
			const served = await hostile(mode);
			violation(await failure(served.client.stat("/small")));
			gone(served);
		},
	);

	test("an answer that arrives twice: the first counts, the second ends the connection", async () => {
		const served = await hostile("duplicate-reply");
		const closed = new Promise((r) => served.client.once("close", r));
		await expect(served.client.stat("/small")).resolves.toMatchObject({
			size: 1,
		});
		await closed;
		gone(served);
		violation(await failure(served.client.stat("/small")));
	});

	test("an unrequested answer from a server that has no request open", async () => {
		const io = { stdin: new PassThrough(), stdout: new PassThrough() };
		const opening = SftpClient.open(io, { name: "web-02", timeoutMs: 500 });
		io.stdout.write(Buffer.from([0, 0, 0, 5, FXP.VERSION, 0, 0, 0, 3]));
		const client = await opening;
		const closed = new Promise((r) => client.once("close", r));
		io.stdout.write(
			encodeResponse({
				type: FXP.STATUS,
				id: 4242,
				code: 0,
				message: "",
				lang: "",
			}),
		);
		await closed;
		expect(client.alive).toBe(false);
		expect(io.stdin.destroyed).toBe(true);
		// The client stopped reading: nobody listens to the server any more.
		expect(io.stdout.listenerCount("data")).toBe(0);
	});

	test("a flood of unrequested packets is read only up to the first", async () => {
		const io = { stdin: new PassThrough(), stdout: new PassThrough() };
		const opening = SftpClient.open(io, { name: "web-02", timeoutMs: 500 });
		io.stdout.write(Buffer.from([0, 0, 0, 5, FXP.VERSION, 0, 0, 0, 3]));
		const client = await opening;
		const one = encodeResponse({
			type: FXP.DATA,
			id: 1,
			data: Buffer.alloc(100_000),
		});
		for (let i = 0; i < 200; i++) io.stdout.write(one);
		await new Promise((r) => setTimeout(r, 50));
		expect(client.alive).toBe(false);
		expect(io.stdout.destroyed).toBe(true);
	});
});

describe("values that cannot be true", () => {
	test("a size above 2^53", async () => {
		const served = await hostile("lying-size");
		violation(await failure(served.client.stat("/small")));
	});

	test("a NAME with no names and a NAME with four billion", async () => {
		for (const mode of ["zero-names", "huge-name-count"] as const) {
			const served = await hostile(mode, { files: { "d/a": "" } });
			violation(await failure(served.client.readdir("/d", { maxEntries: 10 })));
			gone(served);
			served.dispose();
			s = undefined;
		}
	});

	test("a handle of 300 bytes", async () => {
		const served = await hostile("huge-handle");
		violation(await failure(served.client.readdir("/", { maxEntries: 10 })));
	});

	test("the same handle for two open files", async () => {
		const served = await hostile("same-handle");
		const a = served.client.createReadStream("/f.bin", ANY);
		const b = served.client.createReadStream("/f.bin", ANY);
		a.on("error", () => undefined);
		const results = await Promise.allSettled([collect(a), collect(b)]);
		const errors = results.filter(
			(r): r is PromiseRejectedResult => r.status === "rejected",
		);
		expect(errors.length).toBeGreaterThan(0);
		for (const e of errors) violation(e.reason);
		expect(served.client.alive).toBe(false);
	});

	test("more data than was asked for", async () => {
		const served = await hostile("data-too-long");
		violation(
			await failure(collect(served.client.createReadStream("/f.bin", ANY))),
		);
		gone(served);
	});

	test("no data and no end of file", async () => {
		const served = await hostile("data-empty");
		violation(
			await failure(collect(served.client.createReadStream("/f.bin", ANY))),
		);
		gone(served);
	});

	test("a status text of 10 KiB with escape sequences is cut to 200 printable characters", async () => {
		const served = await hostile("long-status-text");
		const err = await failure(served.client.stat("/small"));
		expect(err).toBeInstanceOf(SftpStatusError);
		const text = (err as SftpStatusError).text;
		expect(text.length).toBeLessThanOrEqual(200);
		expect(
			[...text].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127),
		).toBe(false);
		expect((err as Error).message.length).toBeLessThan(400);
		expect(served.client.alive).toBe(true);
	});
});

describe("a file that never ends", () => {
	test("is cut off with a clear error at the cap the caller set, not ended as if complete", async () => {
		const served = await hostile("endless-read", { files: { f: "x" } });
		const cap = 100_000;
		const stream = served.client.createReadStream("/f", { maxBytes: cap });
		let got = 0;
		let error: unknown;
		let ended = false;
		await new Promise<void>((resolve) => {
			stream.on("data", (chunk: Buffer) => {
				got += chunk.length;
				// The test's own stop, so that a missing cap does not fill the memory.
				if (got > 10 * cap) stream.destroy();
			});
			stream.on("end", () => {
				ended = true;
			});
			stream.on("error", (err) => {
				error = err;
			});
			stream.on("close", resolve);
		});
		expect(got).toBeLessThanOrEqual(cap);
		expect(error).toMatchObject({
			reason: "too-large",
			message: "The file is larger than allowed",
		});
		expect(ended).toBe(false);
		// Not the server's fault as far as the protocol goes: the handle is closed and the connection stays.
		expect(served.client.alive).toBe(true);
		expect(served.server.stats.openHandles).toBe(0);
		// Never more than one byte beyond the cap was asked for.
		const asked = served.server.requests.reduce(
			(sum, r) => (r.type === FXP.READ ? sum + r.length : sum),
			0,
		);
		expect(asked).toBe(cap + 1);
	});
});

describe("a read that fails beyond the end of the file", () => {
	/** Some servers answer a read past the end with "failure" where OpenSSH says end-of-file. */
	const chunk = 32 * 1024;
	const run = async (dataReads: number) => {
		const s = await scripted();
		const stream = s.client.createReadStream("/f", ANY);
		stream.on("error", () => undefined);
		await new Promise((r) => setImmediate(r));
		const [open] = s.take();
		await s.send({
			type: FXP.HANDLE,
			id: open?.id ?? 0,
			handle: Buffer.from("h"),
		});
		const reads = s.take();
		const answer = async (i: number, code?: number) => {
			const id = reads[i]?.id ?? 0;
			await s.send(
				code === undefined
					? { type: FXP.DATA, id, data: Buffer.alloc(chunk, i) }
					: { type: FXP.STATUS, id, code, message: "", lang: "" },
			);
		};
		for (let i = 0; i < dataReads; i++) await answer(i);
		await answer(dataReads, FX.EOF);
		// Nobody has taken a byte yet when the failure arrives.
		await answer(dataReads + 1, FX.FAILURE);
		expect(stream.errored).toBeNull();
		const parts: Buffer[] = [];
		stream.on("data", (part: Buffer) => parts.push(part));
		await once(stream, "end");
		expect(Buffer.concat(parts).length).toBe(dataReads * chunk);
		s.client.close();
	};

	test("after the stream has all it needs: the data is not thrown away", async () => {
		await run(1);
	});

	test("while the reader is behind: the data is not thrown away", async () => {
		await run(4);
	});

	/** Opens a download on a scripted server, sends its 16 first reads and collects what comes out. */
	const download = async () => {
		const s = await scripted();
		const stream = s.client.createReadStream("/f", ANY);
		const parts: Buffer[] = [];
		const result = { error: undefined as unknown, ended: false };
		stream.on("data", (part: Buffer) => parts.push(part));
		stream.on("end", () => {
			result.ended = true;
		});
		stream.on("error", (err) => {
			result.error = err;
		});
		await settle();
		const [open] = s.take();
		await s.send({
			type: FXP.HANDLE,
			id: open?.id ?? 0,
			handle: Buffer.from("h"),
		});
		const reads = s.take();
		const data = (id: number, length: number) =>
			s.send({ type: FXP.DATA, id, data: Buffer.alloc(length, 1) });
		const status = (id: number, code: number) =>
			s.send({ type: FXP.STATUS, id, code, message: "", lang: "" });
		const size = () => Buffer.concat(parts).length;
		return { s, reads, data, status, result, size };
	};

	test("of a file that ends inside the first piece: the failures arrive before the end is known", async () => {
		const d = await download();
		const [first, ...beyond] = d.reads;
		await d.data(first?.id ?? 0, 1000);
		for (const r of beyond) await d.status(r.id, FX.FAILURE);
		// The rest of the first piece, asked for after the short answer: the server says where the file ends.
		const [rest] = d.s.take();
		expect(rest).toMatchObject({ type: FXP.READ, offset: 1000 });
		await d.status(rest?.id ?? 0, FX.EOF);
		expect(d.result.error).toBeUndefined();
		expect(d.result.ended).toBe(true);
		expect(d.size()).toBe(1000);
		d.s.client.close();
	});

	test("but a failure before the end is an error, once the stream gets there", async () => {
		const d = await download();
		const [first, second] = d.reads;
		await d.status(second?.id ?? 0, FX.FAILURE);
		// It waits for its turn: the handle stays open.
		expect(d.s.take()).toEqual([]);
		await d.data(first?.id ?? 0, chunk);
		expect(d.size()).toBe(chunk);
		// No more is asked for after the failure: only the CLOSE follows. The stream reports once that is answered.
		const after = d.s.take();
		expect(after.map((r) => r.type)).toEqual([FXP.CLOSE]);
		await d.status(after[0]?.id ?? 0, FX.OK);
		expect(d.result.error).toMatchObject({ reason: "failure" });
		expect(d.result.ended).toBe(false);
		d.s.client.close();
	});
});

describe("names", () => {
	test.each(["names-slash", "names-nul", "names-empty", "names-long"] as const)(
		"%s ends the connection and no name is returned",
		async (mode) => {
			const served = await hostile(mode, { files: { "d/a": "" } });
			violation(await failure(served.client.readdir("/d", { maxEntries: 10 })));
			gone(served);
		},
	);

	test.each([
		"names-control",
		"names-invalid-utf8",
		"names-duplicate",
		"names-dotdot",
	] as const)(
		"%s is left out of the listing, the good names stay",
		async (mode) => {
			const served = await hostile(mode, { files: { "d/a": "" } });
			const res = await served.client.readdir("/d", { maxEntries: 10 });
			// `.` and `..` belong to every listing; any other name that is left out makes it partial.
			expect(res).toMatchObject(
				mode === "names-dotdot"
					? { complete: true }
					: { complete: false, skipped: 1, cut: false },
			);
			const shown = res.complete ? res.entries : res.partialEntries;
			expect(shown.map((e) => e.name)).toEqual(["good", "also-good"]);
			expect(served.client.alive).toBe(true);
			expect(served.server.stats.openHandles).toBe(0);
		},
	);
});

describe("endless listings", () => {
	test("fresh names forever stop at the cap with cut set, after a few requests", async () => {
		const served = await hostile("endless-readdir", { files: { "d/a": "" } });
		const res = await served.client.readdir("/d", { maxEntries: 120 });
		if (res.complete) throw new Error("not marked as partial");
		expect(res.partialEntries).toHaveLength(120);
		expect(res.cut).toBe(true);
		expect(
			served.server.requests.filter((r) => r.type === FXP.READDIR).length,
		).toBeLessThanOrEqual(5);
		expect(served.client.alive).toBe(true);
		expect(served.server.stats.openHandles).toBe(0);
	});

	test.each(["endless-readdir-dup", "endless-readdir-dots"] as const)(
		"%s ends after a bounded number of requests",
		async (mode) => {
			const served = await hostile(mode, { files: { "d/a": "" } });
			const res = await served.client.readdir("/d", { maxEntries: 100 });
			if (res.complete) throw new Error("not marked as partial");
			expect(res.cut).toBe(true);
			expect(res.partialEntries.length).toBeLessThanOrEqual(1);
			const requests = served.server.requests.filter(
				(r) => r.type === FXP.READDIR,
			).length;
			expect(requests).toBeLessThanOrEqual(30);
			expect(served.client.alive).toBe(true);
		},
	);
});

describe("a server that stops answering", () => {
	test("every pending call ends with the timeout and the connection is closed", async () => {
		const served = await hostile("stall", { timeoutMs: 150 });
		const started = Date.now();
		const calls = Array.from({ length: 20 }, (_, i) =>
			i % 2
				? served.client.stat("/small")
				: served.client.readdir("/", { maxEntries: 5 }),
		);
		const results = await Promise.allSettled(calls);
		for (const r of results)
			expect(r).toMatchObject({
				status: "rejected",
				reason: { reason: "timeout", message: "web-02 did not answer in time" },
			});
		expect(Date.now() - started).toBeLessThan(2000);
		gone(served);
	});

	test("so many calls at once that the queue cap is hit still all end with an error", async () => {
		const served = await hostile("stall", { timeoutMs: 150 });
		const results = await Promise.allSettled(
			Array.from({ length: 400 }, () => served.client.stat("/small")),
		);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		expect(
			results.some(
				(r) =>
					r.status === "rejected" &&
					(r.reason as SftpStatusError).reason === "busy",
			),
		).toBe(true);
	});

	test("a download whose reads are not answered ends with the timeout", async () => {
		const served = await hostile("stall-reads", { timeoutMs: 150 });
		expect(
			await failure(collect(served.client.createReadStream("/f.bin", ANY))),
		).toMatchObject({ reason: "timeout" });
		gone(served);
	});

	test("an upload whose writes are not answered ends with the timeout", async () => {
		const served = await hostile("stall-writes", { timeoutMs: 150 });
		const stream = served.client.createWriteStream("/up", { exclusive: true });
		const ended = new Promise<unknown>((resolve) =>
			stream.once("error", resolve),
		);
		stream.write(pattern(100_000));
		stream.end();
		expect(await ended).toMatchObject({ reason: "timeout" });
		gone(served);
	});

	test("a transfer with no progress for transferTimeoutMs ends even if single requests are still within their limit", async () => {
		const root = makeRoot({ "f.bin": pattern(1_000_000) });
		const server = createFakeSftpServer({
			root,
			hostile: { mode: "stall-reads" },
		});
		const client = await SftpClient.open(server.io, {
			name: "web-02",
			timeoutMs: 10_000,
			transferTimeoutMs: 150,
		});
		roots.push(() => {
			client.close();
			server.close();
		});
		const started = Date.now();
		expect(
			await failure(collect(client.createReadStream("/f.bin", ANY))),
		).toMatchObject({ reason: "timeout" });
		expect(Date.now() - started).toBeLessThan(2000);
	});
});

describe("the connection drops in the middle of a transfer", () => {
	test("during a download: the stream errors, every request ends, nothing stays open", async () => {
		const served = await hostile("drop-during-read", { after: 3 });
		const stream = served.client.createReadStream("/f.bin", ANY);
		const err = await failure(collect(stream));
		expect(err).toMatchObject({
			reason: "lost",
			message: "The connection to web-02 dropped",
		});
		expect(stream.destroyed).toBe(true);
		expect(served.client.alive).toBe(false);
		// A call made now fails at once, and a second stream fails too.
		await expect(served.client.stat("/small")).rejects.toMatchObject({
			reason: "lost",
		});
		await expect(
			collect(served.client.createReadStream("/small", ANY)),
		).rejects.toMatchObject({ reason: "lost" });
	});

	test("during an upload: the stream errors, never finishes, and the client is dead", async () => {
		const served = await hostile("drop-during-write", { after: 3 });
		const stream = served.client.createWriteStream("/up.bin", {
			exclusive: true,
		});
		let finished = false;
		stream.on("finish", () => {
			finished = true;
		});
		const ended = new Promise<unknown>((resolve) =>
			stream.once("error", resolve),
		);
		for (let i = 0; i < 40; i++) stream.write(pattern(30_000));
		stream.end();
		expect(await ended).toMatchObject({ reason: "lost" });
		expect(finished).toBe(false);
		expect(served.client.alive).toBe(false);
	});

	test("a pending call and a transfer at the same time all end", async () => {
		const served = await hostile("drop-during-read", {
			after: 2,
			server: { latencyMs: 20 },
		});
		const settled = await Promise.allSettled([
			collect(served.client.createReadStream("/f.bin", ANY)),
			served.client.stat("/small"),
			served.client.readdir("/", { maxEntries: 5 }),
		]);
		expect(
			settled.filter((r) => r.status === "rejected").length,
		).toBeGreaterThanOrEqual(1);
		// Whatever was not answered before the end is rejected, never left pending: allSettled returned.
		expect(served.client.alive).toBe(false);
	});
});

describe("memory", () => {
	test("a stream cut into 1-byte chunks is parsed without keeping more than one packet", async () => {
		// Behaviour test of the whole path: a 1 MiB answer arrives one byte at a time and still decodes.
		const io = { stdin: new PassThrough(), stdout: new PassThrough() };
		const sentFrames: Buffer[] = [];
		io.stdin.on("data", (c: Buffer) => sentFrames.push(c));
		const opening = SftpClient.open(io, { name: "web-02", timeoutMs: 1000 });
		for (const b of Buffer.from([0, 0, 0, 5, FXP.VERSION, 0, 0, 0, 3]))
			io.stdout.write(Buffer.from([b]));
		const client = await opening;
		const call = client.realpath("/");
		await new Promise((r) => setTimeout(r, 20));
		// The INIT packet is 9 bytes; the request after it is length, type 16 (REALPATH), id, path.
		const sent = Buffer.concat(sentFrames).subarray(9);
		expect(sent.readUInt8(4)).toBe(FXP.REALPATH);
		const id = sent.readUInt32BE(5);
		const answer = encodeResponse({
			type: FXP.NAME,
			id,
			entries: [
				{ filename: Buffer.from("/x"), longname: Buffer.alloc(0), attrs: {} },
			],
		});
		for (const b of answer) io.stdout.write(Buffer.from([b]));
		expect(await call).toBe("/x");
	});
});

/** The id of the one request a scripted server has just received. */
const nextId = async (
	server: Awaited<ReturnType<typeof scripted>>,
): Promise<number> => {
	await settle();
	const [req] = server.take();
	if (!req) throw new Error("no request");
	return req.id;
};

/** A listing of a folder that holds one entry with this name. */
const listingOf = async (filename: Buffer) => {
	const server = await scripted();
	const listing = server.client.readdir("/d", { maxEntries: 10 });
	listing.catch(() => undefined);
	const status = async (code: number) =>
		server.send({
			type: FXP.STATUS,
			id: await nextId(server),
			code,
			message: "",
			lang: "",
		});
	await server.send({
		type: FXP.HANDLE,
		id: await nextId(server),
		handle: Buffer.from("d"),
	});
	await server.send({
		type: FXP.NAME,
		id: await nextId(server),
		entries: [{ filename, longname: Buffer.alloc(0), attrs: {} }],
	});
	// A name that ends the connection leaves nothing to answer.
	if (server.client.alive) {
		await status(FX.EOF);
		await status(FX.OK);
	}
	return { listing, client: server.client };
};

const namesOf = async (filename: Buffer): Promise<string[]> => {
	const res = await (await listingOf(filename)).listing;
	if (!res.complete) throw new Error("a partial listing");
	return res.entries.map((e) => e.name);
};

describe("names at the edges", () => {
	test("255 bytes is a name, 256 is not", async () => {
		expect(await namesOf(Buffer.alloc(255, 0x61))).toEqual(["a".repeat(255)]);
		const { listing, client } = await listingOf(Buffer.alloc(256, 0x61));
		violation(await failure(listing));
		expect(client.alive).toBe(false);
	});

	test("a byte order mark at the start stays part of the name (without it the name is another file)", async () => {
		const names = await namesOf(Buffer.from([0xef, 0xbb, 0xbf, 0x66]));
		expect(names).toHaveLength(1);
		expect(Buffer.from(names[0] ?? "")).toEqual(
			Buffer.from([0xef, 0xbb, 0xbf, 0x66]),
		);
	});

	test("characters that change the direction of text are kept: they are legal names, showing them safely is the screen's job", async () => {
		const bytes = Buffer.from([0x61, 0xe2, 0x80, 0xae, 0x62]); // "a", U+202E, "b"
		const names = await namesOf(bytes);
		expect(Buffer.from(names[0] ?? "")).toEqual(bytes);
	});
});

describe("paths the server answers with", () => {
	const answerWith = async (
		call: "realpath" | "readlink",
		filename: Buffer,
	) => {
		const server = await scripted();
		const result = server.client[call]("/x");
		result.catch(() => undefined);
		await server.send({
			type: FXP.NAME,
			id: await nextId(server),
			entries: [{ filename, longname: Buffer.alloc(0), attrs: {} }],
		});
		return { result, client: server.client };
	};

	// 0x0a is a newline, 0x1b starts an escape sequence, 0xff is in no UTF-8 text.
	test.each([
		["realpath", "a newline", [0x2f, 0x61, 0x0a]],
		["realpath", "an escape character", [0x2f, 0x1b, 0x61]],
		["realpath", "bytes that are not UTF-8", [0x2f, 0xff]],
		["readlink", "a newline", [0x61, 0x0a]],
		["readlink", "an escape character", [0x1b, 0x61]],
		["readlink", "bytes that are not UTF-8", [0x66, 0xff]],
	] as const)(
		"%s with %s fails that call and is never returned",
		async (call, _what, bytes) => {
			const { result, client } = await answerWith(call, Buffer.from(bytes));
			const err = await failure(result);
			expect(err).toBeInstanceOf(SftpStatusError);
			expect(err).toMatchObject({
				reason: "other",
				message: "The path on the server has characters neod cannot show",
			});
			expect(client.alive).toBe(true);
		},
	);
});

describe("an error nobody expected while an answer is read", () => {
	test("ends the connection with the one sentence, not the process", async () => {
		const server = await scripted();
		const failed = failure(server.client.stat("/f"));
		await settle();
		const push = vi
			.spyOn(FrameParser.prototype, "push")
			.mockImplementationOnce(() => {
				throw new TypeError("a bug in a decoder");
			});
		try {
			await server.raw(Buffer.from([0]));
		} finally {
			push.mockRestore();
		}
		const err = await failed;
		violation(err);
		expect(err).toMatchObject({ detail: "internal" });
		expect(server.client.alive).toBe(false);
	});
});
