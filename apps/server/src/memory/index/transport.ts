import { readdir, readFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { FRAME_MAX, type WorkerReply, type WorkerRequest } from "./protocol.js";

// How neod reaches the index process: its socket on a server, a worker in the same process on the mock host and in tests.

export interface Connection {
	/** One message; the transport frames it. */
	send(frame: Buffer): void;
	onFrame(callback: (frame: Buffer) => void): void;
	onClose(callback: () => void): void;
	end(): void;
}

export interface Transport {
	open(): Promise<Connection>;
	/** Ends a process that no longer answers. A worker in this process has none. */
	kill?(): Promise<void>;
	/** Ends what the transport itself holds: a worker in this process. */
	close?(): void;
}

interface Handler {
	handle(request: WorkerRequest): Promise<WorkerReply>;
	close?(): Promise<void>;
}

export function encodeFrame(payload: Buffer): Buffer {
	const header = Buffer.alloc(4);
	header.writeUInt32BE(payload.length);
	return Buffer.concat([header, payload]);
}

/** Takes the bytes as they arrive and gives whole messages. A message over the limit ends the reading. */
export function frameReader(
	onFrame: (frame: Buffer) => void,
	onOversize: () => void,
): (chunk: Buffer) => void {
	let chunks: Buffer[] = [];
	let held = 0;
	let wanted: number | null = null;
	let over = false;
	const whole = () =>
		chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks);
	/** The first `length` bytes held; the rest stays. */
	const take = (length: number) => {
		const all = whole();
		chunks = [all.subarray(length)];
		held -= length;
		return all.subarray(0, length);
	};
	return (chunk) => {
		if (over) return;
		chunks.push(chunk);
		held += chunk.length;
		for (;;) {
			if (wanted === null) {
				if (held < 4) return;
				wanted = take(4).readUInt32BE(0);
				if (wanted > FRAME_MAX) {
					over = true;
					chunks = [];
					onOversize();
					return;
				}
			}
			if (held < wanted) return;
			const frame = take(wanted);
			wanted = null;
			onFrame(frame);
		}
	};
}

/**
 * Kills the index process, found by its command among the processes neod may see (its own user's). The unit has a PID
 * namespace of its own, so the process cannot tell neod a number that means anything outside it.
 */
export async function killIndexProcesses(
	proc = "/proc",
	kill: (pid: number) => void = (pid) => process.kill(pid, "SIGKILL"),
): Promise<void> {
	for (const entry of await readdir(proc).catch(() => [] as string[])) {
		if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
		const command = await readFile(join(proc, entry, "cmdline"), "utf8").catch(
			() => "",
		);
		if (!command.split("\0")[1]?.endsWith("/dist/memory/index/main.js"))
			continue;
		try {
			kill(Number(entry));
		} catch {
			// it is gone already, or somebody else's
		}
	}
}

export function socketTransport(path: string): Transport {
	return {
		kill: () => killIndexProcesses(),
		open: () =>
			new Promise((resolve, reject) => {
				const socket = connect(path);
				socket.once("error", reject);
				socket.once("connect", () => {
					socket.off("error", reject);
					// what goes wrong later closes the socket, which is what is heard
					socket.on("error", () => {});
					resolve({
						send: (frame) => void socket.write(encodeFrame(frame)),
						onFrame: (callback) =>
							void socket.on(
								"data",
								frameReader(callback, () => socket.destroy()),
							),
						onClose: (callback) => void socket.once("close", callback),
						end: () => void socket.destroy(),
					});
				});
			}),
	};
}

/**
 * The index process's side of one connection. `onQuit` is called when a `quit` was handled, with a promise that resolves
 * once its reply has left.
 */
export function serveConnection(
	socket: Socket,
	handle: Handler["handle"],
	onQuit?: (sent: Promise<void>) => void,
): void {
	socket.on("error", () => {});
	const answer = async (frame: Buffer) => {
		let message: { id: number; request: WorkerRequest };
		try {
			message = JSON.parse(frame.toString());
		} catch {
			socket.destroy();
			return;
		}
		const reply = await handle(message.request);
		let payload = Buffer.from(JSON.stringify({ id: message.id, reply }));
		if (payload.length > FRAME_MAX)
			payload = Buffer.from(
				JSON.stringify({
					id: message.id,
					reply: { ok: false, code: "failed" } satisfies WorkerReply,
				}),
			);
		const sent = new Promise<void>((resolve) => {
			socket.write(encodeFrame(payload), () => resolve());
		});
		if (message.request.op === "quit") onQuit?.(sent);
	};
	socket.on(
		"data",
		frameReader(
			(frame) => void answer(frame),
			() => socket.destroy(),
		),
	);
}

/** A worker in this process, spoken to as the other one is: through JSON. After a `quit` the next `open` makes a new one. */
export function inProcessTransport(worker: () => Handler): Transport {
	let running: Handler | undefined;
	return {
		close() {
			void running?.close?.().catch(() => {});
			running = undefined;
		},
		async open() {
			running ??= worker();
			const mine = running;
			let heard: (frame: Buffer) => void = () => {};
			let ended = false;
			return {
				send(frame) {
					const { id, request } = JSON.parse(frame.toString()) as {
						id: number;
						request: WorkerRequest;
					};
					if (request.op === "quit" && running === mine) running = undefined;
					void mine.handle(request).then((reply) => {
						if (!ended) heard(Buffer.from(JSON.stringify({ id, reply })));
					});
				},
				onFrame(callback) {
					heard = callback;
				},
				onClose() {},
				end() {
					ended = true;
				},
			};
		},
	};
}
