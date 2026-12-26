import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryViewRow } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIndexClient, IndexDown } from "./client.js";
import { FRAME_MAX, type WorkerReply, type WorkerRequest } from "./protocol.js";
import { plainStore } from "./store-memory.js";
import {
	encodeFrame,
	frameReader,
	inProcessTransport,
	killIndexProcesses,
	serveConnection,
	socketTransport,
} from "./transport.js";
import { createWorker } from "./worker.js";

let dir: string;
let index: string;
let path: string;
let now = 0;
let server: Server | undefined;
const sockets: Socket[] = [];
const closers: (() => unknown)[] = [];

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-client-"));
	index = join(dir, "memory-index");
	await mkdir(index);
	path = join(dir, "s.sock");
	now = 0;
});
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	for (const socket of sockets.splice(0)) socket.destroy();
	await new Promise((done) => (server ? server.close(done) : done(undefined)));
	server = undefined;
	await rm(dir, { recursive: true, force: true });
});

const OK = (instance = 42): WorkerReply => ({
	ok: true,
	model: "missing",
	instance,
	counts: { pieces: 0, meaning: 0, unembedded: 0 },
});

type Behave = (
	message: { id: number; request: WorkerRequest },
	socket: Socket,
) => void;

/** A stand-in for the index process on a real socket. */
async function listen(behave: Behave) {
	server = createServer((socket) => {
		sockets.push(socket);
		socket.on("error", () => {});
		socket.on(
			"data",
			frameReader(
				(frame) => behave(JSON.parse(frame.toString()), socket),
				() => socket.destroy(),
			),
		);
	});
	await new Promise<void>((done) => server?.listen(path, done));
}

const reply = (id: number, value: WorkerReply = OK()) =>
	encodeFrame(Buffer.from(JSON.stringify({ id, reply: value })));

function client(more: Partial<Parameters<typeof createIndexClient>[0]> = {}) {
	const made = createIndexClient({
		transport: socketTransport(path),
		dir: index,
		clock: () => now,
		kill: () => {},
		...more,
	});
	closers.push(() => made.close());
	return made;
}

const wake = { op: "wake" } as const;
const code = async (call: Promise<unknown>) => {
	const error = await call.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(IndexDown);
	return (error as IndexDown).code;
};

describe("the index client", () => {
	it("takes frames that arrive split and joined", async () => {
		const waiting: number[] = [];
		await listen(({ id }, socket) => {
			waiting.push(id);
			if (waiting.length < 3) return;
			const [first, second, third] = waiting.map((n) => reply(n, OK(n)));
			// one byte at a time, then two frames in one piece
			for (const byte of first as Buffer) socket.write(Buffer.from([byte]));
			setTimeout(
				() => socket.write(Buffer.concat([second as Buffer, third as Buffer])),
				10,
			);
		});
		const calls = client();
		const replies = await Promise.all([1, 2, 3].map(() => calls.call(wake)));
		expect(replies.map((r) => r.instance)).toEqual(waiting);
	});

	it("closes the connection on an oversized frame", async () => {
		await listen((_, socket) => {
			const header = Buffer.alloc(4);
			header.writeUInt32BE(FRAME_MAX + 1);
			socket.write(header);
		});
		expect(await code(client().call(wake))).toBe("closed");
	});

	it("says down when the worker dies mid call, and works after the pause", async () => {
		let dies = true;
		await listen(({ id }, socket) => {
			if (dies) return socket.destroy();
			socket.write(reply(id));
		});
		const calls = client();
		expect(await code(calls.call(wake))).toBe("closed");
		dies = false;
		expect(await code(calls.call(wake))).toBe("waiting");
		now += 999;
		expect(await code(calls.call(wake))).toBe("waiting");
		now += 1;
		expect((await calls.call(wake)).instance).toBe(42);
	});

	it("waits 1, 5, 30 and then 300 seconds between tries that fail", async () => {
		let tries = 0;
		const calls = client({
			transport: {
				open: async () => {
					tries++;
					throw new Error("ENOENT /run/neo-memory/index.sock");
				},
			},
		});
		for (const wait of [1000, 5000, 30_000, 300_000, 300_000]) {
			expect(await code(calls.call(wake))).toBe("unreachable");
			now += wait - 1;
			expect(await code(calls.call(wake))).toBe("waiting");
			now += 1;
		}
		expect(tries).toBe(5);
	});

	it("does not wait after the worker left with no call open", async () => {
		await listen(({ id }, socket) => socket.end(reply(id)));
		const calls = client();
		await calls.call(wake);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await calls.call(wake)).ok).toBe(true);
	});

	it("leaves no call open after a timeout", async () => {
		let first: number | undefined;
		await listen(({ id }, socket) => {
			if (first === undefined) {
				first = id;
				return;
			}
			socket.write(reply(first, OK(1)));
			socket.write(reply(id, OK(2)));
		});
		const calls = client();
		expect(await code(calls.call(wake, { timeoutMs: 20 }))).toBe("timeout");
		expect((await calls.call(wake)).instance).toBe(2);
	});

	it("ends a connection that opens only after it was closed", async () => {
		let opened = () => {};
		const send = vi.fn();
		const end = vi.fn();
		const calls = client({
			transport: {
				open: () =>
					new Promise((resolve) => {
						opened = () =>
							resolve({ send, end, onFrame: () => {}, onClose: () => {} });
					}),
			},
		});
		const call = code(calls.call(wake));
		await new Promise((resolve) => setTimeout(resolve, 5));
		calls.close();
		opened();
		expect(await call).toBe("closed");
		expect(end).toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
		expect(await code(calls.call(wake))).toBe("closed");
	});

	it("says when another process answers, and not for the same one", async () => {
		let run = 7;
		await listen(({ id }, socket) => socket.write(reply(id, OK(run))));
		const calls = client();
		const heard = vi.fn();
		calls.onProcess(heard);
		await calls.call(wake);
		await calls.call(wake);
		expect(heard).not.toHaveBeenCalled();
		run = 8;
		await calls.call(wake);
		expect(heard).toHaveBeenCalledTimes(1);
	});

	it("tries at once when asked to, also during a pause", async () => {
		let tries = 0;
		const calls = client({
			transport: {
				open: async () => {
					tries++;
					throw new Error("gone");
				},
			},
		});
		await code(calls.call(wake));
		expect(await code(calls.call(wake))).toBe("waiting");
		expect(await code(calls.call(wake, { anyway: true }))).toBe("unreachable");
		expect(tries).toBe(2);
	});

	it("closes the worker in this process with itself", async () => {
		const close = vi.fn(async () => {});
		const calls = client({
			transport: inProcessTransport(() => ({
				handle: async () => OK(),
				close,
			})),
		});
		await calls.call(wake);
		calls.close();
		expect(close).toHaveBeenCalled();
	});

	it("passes on what the worker refuses", async () => {
		await listen(({ id }, socket) =>
			socket.write(reply(id, { ok: false, code: "no-space" })),
		);
		expect(await code(client().call(wake))).toBe("no-space");
	});

	it("empties the folder but keeps it when dropped", async () => {
		const ops: string[] = [];
		await listen(({ id, request }, socket) => {
			ops.push(request.op);
			socket.write(reply(id));
		});
		await mkdir(join(index, "1"));
		await writeFile(join(index, "1", "store.json"), "text");
		await writeFile(join(index, "current"), "1");
		const kill = vi.fn();
		await client({ kill }).drop();
		expect(ops).toEqual(["quit"]);
		expect(kill).not.toHaveBeenCalled();
		expect(await readdir(index)).toEqual([]);
	});

	it("kills a worker that does not answer the drop, and still empties the folder", async () => {
		await listen(({ id, request }, socket) => {
			if (request.op === "wake") socket.write(reply(id));
		});
		await writeFile(join(index, "current"), "1");
		const kill = vi.fn();
		const calls = client({ kill, quitMs: 20 });
		await calls.call(wake);
		await calls.drop();
		expect(kill).toHaveBeenCalled();
		expect(await readdir(index)).toEqual([]);
	});

	it("ends such a process the transport's way, and knows that the last try failed until one answers", async () => {
		const kill = vi.fn(async () => {});
		let gone = true;
		const inner = inProcessTransport(() => ({
			handle: async () => OK(),
			close: async () => {},
		}));
		const calls = client({
			kill: undefined,
			transport: {
				kill,
				open: async () => {
					if (gone) throw new Error("gone");
					return inner.open();
				},
			},
		});
		expect(calls.down()).toBe(false);
		expect(await code(calls.call(wake))).toBe("unreachable");
		expect(calls.down()).toBe(true);
		gone = false;
		now += 1000;
		await calls.call(wake);
		expect(calls.down()).toBe(false);
	});

	it("finds the index process by its command, and no other", async () => {
		const proc = join(dir, "proc");
		const commands: Record<string, string> = {
			"100":
				"/opt/neo/node/bin/node\0/opt/neo/current/app/dist/memory/index/main.js\0",
			"101": "/opt/neo/node/bin/node\0/opt/neo/current/app/dist/main.js\0",
			"102": "grep\0-r\0/dist/memory/index/main.js\0",
		};
		for (const [pid, command] of Object.entries(commands)) {
			await mkdir(join(proc, pid), { recursive: true });
			await writeFile(join(proc, pid, "cmdline"), command);
		}
		await mkdir(join(proc, "self"), { recursive: true });
		const killed: number[] = [];
		await killIndexProcesses(proc, (pid) => killed.push(pid));
		expect(killed).toEqual([100]);
	});

	it("empties the folder with the process gone, also while it is waiting to try again", async () => {
		await writeFile(join(index, "current"), "1");
		const calls = client();
		expect(await code(calls.call(wake))).toBe("unreachable");
		await calls.drop();
		expect(await readdir(index)).toEqual([]);
		// a drop starts afresh: no pause stands after it
		expect(await code(calls.call(wake))).toBe("unreachable");
	});

	it("sends rows that do not fit one frame in parts", async () => {
		const uptos: [number, number][] = [];
		await listen(({ id, request }, socket) => {
			if (request.op === "add") uptos.push([request.rows.length, request.upto]);
			socket.write(reply(id));
		});
		const rows: MemoryViewRow[] = Array.from({ length: 400 }, (_, i) => ({
			uuid: `u${i}`,
			number: i + 1,
			at: 1,
			kind: "message",
			text: "x".repeat(64_000),
		}));
		await client().call({
			op: "add",
			to: "live",
			session: { session: "s1", project: "p1", device: "d1" },
			rows,
			upto: 420,
		});
		expect(uptos).toEqual([
			[200, 200],
			[200, 420],
		]);
	});

	it("speaks with a worker, over the socket and in the same process", async () => {
		const worker = () =>
			createWorker({
				dir: index,
				store: plainStore,
				embedder: async () => null,
				clock: () => now,
			});
		const served = worker();
		closers.push(() => served.close());
		server = createServer((socket) => {
			sockets.push(socket);
			serveConnection(socket, served.handle);
		});
		await new Promise<void>((done) => server?.listen(path, done));
		for (const transport of [
			socketTransport(path),
			inProcessTransport(worker),
		]) {
			const calls = client({ transport });
			await calls.call({
				op: "add",
				to: "live",
				session: { session: "s1", project: "p1", device: "d1" },
				rows: [
					{ uuid: "u1", number: 1, at: 1, kind: "message", text: "nginx" },
				],
				upto: 1,
			});
			const found = await calls.call({
				op: "search",
				q: "nginx",
				filter: { projects: null },
			});
			expect(found.hits).toHaveLength(1);
			calls.close();
		}
		// after a drop the next call starts a worker of its own, on an empty index
		const calls = client({ transport: inProcessTransport(worker) });
		await calls.call(wake);
		await calls.drop();
		expect((await calls.call(wake)).counts.pieces).toBe(0);
	});
});
