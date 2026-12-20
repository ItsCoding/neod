import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	createLocalExecutor,
	createRoutingExecutor,
	createSocketExecutor,
	type FilesExecutor,
	HelperUnavailable,
} from "./executor.js";
import { serve } from "./helper.js";
import { createOps } from "./ops.js";
import { FilesService } from "./service.js";

let dir: string;
let server: Server | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-files-exec-"));
});
afterEach(async () => {
	await new Promise<void>((done) =>
		server ? server.close(() => done()) : done(),
	);
	server = undefined;
	rmSync(dir, { recursive: true, force: true });
});

/** What systemd does for a neo-files socket unit: one helper per connection, the connection as its stdin and stdout. */
async function listenWithHelper(
	options: { allow?: string[] } = {},
): Promise<string> {
	const path = join(dir, "s.sock");
	server = createServer({ allowHalfOpen: true }, (conn) => {
		const ops = createOps({ root: join(dir, "fs"), ...options });
		conn.on("error", () => {});
		// The real helper has a stdin and a stdout of its own (fd 0 and 1); reading to the end must not close the socket.
		const input = conn.pipe(new PassThrough());
		void serve(input, conn, ops).then(() => {
			ops.cleanupSync();
			conn.end();
		});
		conn.once("close", () => ops.cleanupSync());
	});
	await new Promise<void>((done) => server?.listen(path, done));
	return path;
}

const socketExecutor = (path: string) =>
	createSocketExecutor({
		path,
		label: "The file service for the host",
		unit: "neo-files-host.socket",
	});

describe("the socket executor", () => {
	beforeEach(() => {
		mkdirSync(join(dir, "fs", "data"), { recursive: true });
	});

	test("a call is answered over the unix socket: listing, upload and download", async () => {
		const service = new FilesService({
			executor: socketExecutor(await listenWithHelper()),
			user: "neo",
			maxUploadBytes: 50 * 1024 * 1024,
		});
		const payload = Buffer.alloc(3 * 1024 * 1024, "neo");
		await service.upload({
			dir: "/data",
			name: "big.bin",
			size: payload.length,
			overwrite: false,
			stream: Readable.from([
				payload.subarray(0, 1000),
				payload.subarray(1000),
			]),
		});
		expect(
			readFileSync(join(dir, "fs", "data", "big.bin")).equals(payload),
		).toBe(true);
		const listing = await service.list("/data");
		expect(listing.entries.map((e) => e.name)).toEqual(["big.bin"]);
		const download = await service.download("/data/big.bin");
		const chunks: Buffer[] = [];
		for await (const chunk of download.body) chunks.push(chunk as Buffer);
		download.done();
		expect(Buffer.concat(chunks).equals(payload)).toBe(true);
		// no temporary file is left next to it
		expect(readdirSync(join(dir, "fs", "data"))).toEqual(["big.bin"]);
	});

	test("a listing of 20 000 entries with long names arrives whole (the header line is about 2.5 MiB)", async () => {
		const many = join(dir, "fs", "many");
		mkdirSync(many);
		const pad = "é".repeat(20);
		for (let i = 0; i < 20_000; i++)
			writeFileSync(join(many, `${pad}-${i}`), "");
		const service = new FilesService({
			executor: socketExecutor(await listenWithHelper()),
			user: "neo",
			maxUploadBytes: 10,
		});
		const listing = await service.list("/many");
		expect(listing.entries).toHaveLength(20_000);
		expect(listing.truncated).toBe(false);
		// one more than the limit is cut off, not an error
		writeFileSync(join(many, "one-more"), "");
		const cut = await service.list("/many");
		expect(cut.entries).toHaveLength(20_000);
		expect(cut.truncated).toBe(true);
	}, 60_000);

	test("a folder whose entries are huge is cut off by size, cleanly, not a garbled answer", async () => {
		const hostile = join(dir, "fs", "hostile");
		mkdirSync(hostile);
		// names of control characters: 6 bytes each in the JSON, so 20 000 of them are far above the 3 MiB listing budget
		const name = "\u0001".repeat(200);
		for (let i = 0; i < 20_000; i++)
			writeFileSync(join(hostile, `${name}${i}`), "");
		const service = new FilesService({
			executor: socketExecutor(await listenWithHelper()),
			user: "neo",
			maxUploadBytes: 10,
		});
		const listing = await service.list("/hostile");
		expect(listing.truncated).toBe(true);
		expect(listing.entries.length).toBeGreaterThan(1000);
		expect(listing.entries.length).toBeLessThan(20_000);
	}, 120_000);

	test("a banner before the answer is ignored, and the bytes after the header are the body", async () => {
		const path = join(dir, "noisy.sock");
		server = createServer((conn: Socket) => {
			conn.on("error", () => {});
			conn.once("data", () => {
				conn.write("Welcome\nNEOFILES1 ");
				conn.write('{"ok":true,"result":{"kind":"text"}}\nbody bytes');
				conn.end();
			});
		});
		await new Promise<void>((done) => server?.listen(path, done));
		const call = await socketExecutor(path).start({ op: "read", path: "/f" });
		await expect(call.header).resolves.toMatchObject({ ok: true });
		const chunks: Buffer[] = [];
		for await (const chunk of call.body) chunks.push(chunk as Buffer);
		expect(Buffer.concat(chunks).toString()).toBe("body bytes");
		await call.exited;
	});

	test("a socket that is not there is the file service not running, with the unit to look at", async () => {
		const executor = socketExecutor(join(dir, "missing.sock"));
		const error = await executor.start({ op: "home" }).catch((e: Error) => e);
		expect(error).toBeInstanceOf(HelperUnavailable);
		expect((error as Error).message).toBe(
			"The file service for the host is not running (sudo systemctl status neo-files-host.socket)",
		);
	});

	test("a helper that hangs up without an answer is unavailable", async () => {
		const path = join(dir, "dead.sock");
		server = createServer((conn: Socket) => {
			conn.on("error", () => {});
			conn.once("data", () => conn.destroy());
		});
		await new Promise<void>((done) => server?.listen(path, done));
		const call = await socketExecutor(path).start({ op: "home" });
		await expect(call.header).rejects.toThrow(HelperUnavailable);
	});

	test("a call that never answers is stopped by the time limit", async () => {
		const path = join(dir, "slow.sock");
		const open: Socket[] = [];
		server = createServer((conn: Socket) => {
			conn.on("error", () => {});
			open.push(conn);
		});
		await new Promise<void>((done) => server?.listen(path, done));
		const service = new FilesService({
			executor: socketExecutor(path),
			user: "neo",
			maxUploadBytes: 10,
			quickTimeoutMs: 30,
		});
		const error = await service.home().catch((e: Error) => e);
		expect(error).toMatchObject({
			code: "UNAVAILABLE",
			message: "The host did not answer in time",
		});
		for (const conn of open) conn.destroy();
	});

	test("aborting an upload half way removes the temporary file", async () => {
		const executor = socketExecutor(await listenWithHelper());
		const call = await executor.start({
			op: "upload",
			dir: "/data",
			name: "cut.bin",
			size: 1024 * 1024,
			overwrite: false,
			maxBytes: 10 * 1024 * 1024,
		});
		call.stdin.write(Buffer.alloc(100 * 1024, 1));
		await vi.waitFor(() => {
			expect(
				readdirSync(join(dir, "fs", "data")).some((n) => n.endsWith(".part")),
			).toBe(true);
		});
		call.abort();
		await vi.waitFor(() => {
			expect(readdirSync(join(dir, "fs", "data"))).toEqual([]);
		});
	});

	test("the roots helper serves only its folders", async () => {
		mkdirSync(join(dir, "fs", "srv", "stacks"), { recursive: true });
		writeFileSync(join(dir, "fs", "data", "secret"), "no");
		const executor = socketExecutor(
			await listenWithHelper({ allow: ["/srv/stacks"] }),
		);
		const outside = await executor.start({ op: "read", path: "/data/secret" });
		await expect(outside.header).resolves.toMatchObject({
			ok: false,
			code: "INVALID",
			message: "That place is not served here",
		});
		const inside = await executor.start({ op: "list", path: "/srv/stacks" });
		await expect(inside.header).resolves.toMatchObject({ ok: true });
		// ".." is refused by the path rules before the folders are compared
		const up = await executor.start({
			op: "read",
			path: "/srv/stacks/../../data/secret",
		});
		await expect(up.header).resolves.toMatchObject({
			ok: false,
			code: "INVALID",
		});
		const rename = await executor.start({
			op: "rename",
			from: "/srv/stacks",
			to: "/data/x",
		});
		await expect(rename.header).resolves.toMatchObject({
			ok: false,
			message: "That place is not served here",
		});
	});
});

describe("the routing executor", () => {
	const recording = (name: string, seen: string[]): FilesExecutor => ({
		start: async (request) => {
			seen.push(`${name}:${request.op}`);
			const stdin = new PassThrough();
			return {
				header: Promise.resolve({ ok: true as const, result: {} }),
				body: Readable.from([]),
				stdin,
				abort: () => stdin.destroy(),
				exited: Promise.resolve(0),
			};
		},
	});
	const roots = ["/mnt/neo", "/srv/stacks", "/var/lib/libvirt/images"];

	test("shares, stacks and images go to the roots helper, everything else to the host helper", async () => {
		const seen: string[] = [];
		const executor = createRoutingExecutor({
			host: recording("host", seen),
			roots: recording("roots", seen),
			rootPaths: roots,
		});
		for (const path of [
			"/mnt/neo",
			"/mnt/neo/nas/isos",
			"/srv/stacks/app/compose.yaml",
			"/var/lib/libvirt/images/a.qcow2",
			"/home/user",
			"/mnt",
			"/mnt/neo2",
			"/srv/stacks-old",
			"/etc/passwd",
		]) {
			seen.length = 0;
			await executor.start({ op: "stat", path });
			expect(seen, path).toEqual([
				roots.some((r) => path === r || path.startsWith(`${r}/`))
					? "roots:stat"
					: "host:stat",
			]);
		}
	});

	test("home, uploads and renames are routed by their folders; a move between the two sides is refused", async () => {
		const seen: string[] = [];
		const executor = createRoutingExecutor({
			host: recording("host", seen),
			roots: recording("roots", seen),
			rootPaths: roots,
		});
		await executor.start({ op: "home" });
		await executor.start({
			op: "upload",
			dir: "/mnt/neo/nas",
			name: "a",
			size: 1,
			overwrite: false,
			maxBytes: 1,
		});
		await executor.start({
			op: "rename",
			from: "/srv/stacks/a",
			to: "/srv/stacks/b",
		});
		await executor.start({ op: "rename", from: "/tmp/a", to: "/tmp/b" });
		expect(seen).toEqual([
			"host:home",
			"roots:upload",
			"roots:rename",
			"host:rename",
		]);
		const across = await executor.start({
			op: "rename",
			from: "/home/user/a",
			to: "/mnt/neo/nas/a",
		});
		await expect(across.header).resolves.toMatchObject({
			ok: false,
			code: "CROSS_DEVICE",
		});
		expect(seen).toHaveLength(4);
	});

	test("a copy stays on one side, like a move", async () => {
		const seen: string[] = [];
		const executor = createRoutingExecutor({
			host: recording("host", seen),
			roots: recording("roots", seen),
			rootPaths: roots,
		});
		const copy = (from: string, to: string) =>
			executor.start({ op: "copy", from, to, maxEntries: 10, maxBytes: 10 });
		await copy("/srv/stacks/a", "/mnt/neo/nas/a");
		await copy("/tmp/a", "/home/user/a");
		const across = await copy("/home/user/a", "/mnt/neo/nas/a");
		await expect(across.header).resolves.toMatchObject({
			ok: false,
			code: "CROSS_DEVICE",
		});
		const back = await copy("/srv/stacks/a", "/home/user/a");
		await expect(back.header).resolves.toMatchObject({ code: "CROSS_DEVICE" });
		expect(seen).toEqual(["roots:copy", "host:copy"]);
	});

	test("a zip is routed by the folder its items are in", async () => {
		const seen: string[] = [];
		const executor = createRoutingExecutor({
			host: recording("host", seen),
			roots: recording("roots", seen),
			rootPaths: roots,
		});
		const zip = (dir: string) =>
			executor.start({
				op: "archive",
				dir,
				names: ["a"],
				dryRun: true,
				maxEntries: 10,
				maxBytes: 10,
			});
		await zip("/mnt/neo/nas");
		await zip("/srv/stacks/web");
		await zip("/home/user");
		await zip("/mnt");
		expect(seen).toEqual([
			"roots:archive",
			"roots:archive",
			"host:archive",
			"host:archive",
		]);
	});

	test("the places show which of them exist", async () => {
		mkdirSync(join(dir, "fs", "mnt", "neo"), { recursive: true });
		mkdirSync(join(dir, "fs", "srv", "stacks"), { recursive: true });
		const fs = join(dir, "fs");
		const service = new FilesService({
			user: "user",
			maxUploadBytes: 10,
			places: [
				{ id: "shares", label: "Shares", path: "/mnt/neo" },
				{ id: "stacks", label: "Stacks", path: "/srv/stacks" },
				{ id: "images", label: "Images", path: "/var/lib/libvirt/images" },
			],
			executor: createRoutingExecutor({
				rootPaths: roots,
				host: createLocalExecutor({ root: fs, user: "user" }),
				roots: createLocalExecutor({ root: fs, user: "neo", allow: roots }),
			}),
		});
		const home = await service.home();
		expect(home.places.map((p) => [p.id, p.path, p.as, p.available])).toEqual([
			["home", "/", "login", true],
			["host", "/", "login", true],
			["shares", "/mnt/neo", "neo", true],
			["stacks", "/srv/stacks", "neo", true],
			["images", "/var/lib/libvirt/images", "neo", false],
		]);
	});
});

// A reader that leaves while a chunk is on its way: the call must still end, or the open file is left to the garbage
// collector, which Node 26 answers with an uncaught error.
test("an abandoned download ends the call, which closes the file", async () => {
	mkdirSync(join(dir, "fs"));
	writeFileSync(join(dir, "fs", "big"), Buffer.alloc(8 * 1024 * 1024));
	const call = await createLocalExecutor({ root: join(dir, "fs") }).start({
		op: "download",
		path: "/big",
	});
	await call.header;
	await new Promise((done) => setTimeout(done, 100));
	call.abort();
	await expect(call.exited).resolves.toBe(1);
}, 5000);

// The same when the reader is gone before the answer starts: nothing ever reads the body, so nothing else closes the file.
test("a download nobody waits for any more closes its file", async () => {
	mkdirSync(join(dir, "fs"));
	writeFileSync(join(dir, "fs", "big"), Buffer.alloc(1024));
	const handle = await open(join(dir, "fs", "big"));
	const made = vi.spyOn(Object.getPrototypeOf(handle), "createReadStream");
	await handle.close();
	const stdin = new PassThrough();
	stdin.write(`${JSON.stringify({ op: "download", path: "/big" })}\n`);
	const stdout = new PassThrough();
	stdout.destroy();
	await expect(
		serve(stdin, stdout, createOps({ root: join(dir, "fs") })),
	).resolves.toBe(1);
	const stream = made.mock.results[0]?.value as { destroyed: boolean };
	await vi.waitFor(() => expect(stream.destroyed).toBe(true));
	made.mockRestore();
});
