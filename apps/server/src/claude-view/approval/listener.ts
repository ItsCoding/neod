import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { SOCKET_PATH, SOCKET_PATH_MAX } from "@neo/host";
import type { ApprovalConnection } from "./inbox.js";

// neo's end of the hook's request: one private unix socket per machine (mode 0600 in a folder of mode 0700) that the machine's
// `approve.sock` forward leads to. A connection is one request: one line in, at most one reply line out on the same connection,
// then it is closed. Everything that arrives is untrusted text from the machine's login user; it is only framed here (size and
// time limits) and handed on as a string.

/** The limits of the hooks' requests, here and in the listener of a saved server (`../server-listener.ts`). */
export const APPROVAL_SOCKET_LIMITS = {
	connections: 32,
	lineBytes: 1_048_576,
	firstLineMs: 10_000,
} as const;

export interface ListenerOptions {
	dir: string;
	target: string;
	/** The one request line of a connection (without its newline), and the connection to answer it on. */
	onRequest(line: string, connection: ApprovalConnection): void;
	/** How long a connection may take to send its line; default 10 s. */
	firstLineMs?: number;
	/** The longest line, default 1 MiB. */
	maxLineBytes?: number;
	/** Connections at once, default 32; more are closed at once. */
	maxConnections?: number;
}

/** `<dir>/a-<12 hex of sha256(target)>.sock`; the target's name never becomes part of a path. */
export function localSocketPath(dir: string, target: string): string {
	const path = `${dir}/a-${createHash("sha256").update(target).digest("hex").slice(0, 12)}.sock`;
	if (
		!SOCKET_PATH.test(path) ||
		Buffer.byteLength(path) > 100 ||
		path.length > SOCKET_PATH_MAX
	)
		throw new Error("The approval socket path is not usable");
	return path;
}

class Connection implements ApprovalConnection {
	readonly #socket: Socket;
	#closed = false;
	readonly #callbacks: (() => void)[] = [];

	constructor(socket: Socket) {
		this.#socket = socket;
		let told = false;
		const done = () => {
			this.#closed = true;
			if (told) return;
			told = true;
			for (const cb of this.#callbacks.splice(0)) {
				try {
					cb();
				} catch {
					// a callback that throws does not stop the others
				}
			}
		};
		socket.on("close", done);
		socket.on("error", done);
	}

	reply(line: string): boolean {
		if (this.#closed || this.#socket.destroyed || !this.#socket.writable)
			return false;
		this.#socket.write(line);
		return true;
	}

	close(): void {
		if (this.#socket.destroyed) return;
		// a normal end flushes what was written; the destroy after it is for a client that does not read
		this.#socket.end();
		const timer = setTimeout(() => this.#socket.destroy(), 1_000);
		timer.unref();
	}

	onClose(cb: () => void): void {
		if (this.#closed) queueMicrotask(cb);
		else this.#callbacks.push(cb);
	}
}

export async function listenApprovals(
	o: ListenerOptions,
): Promise<{ path: string; close(): Promise<void> }> {
	const path = localSocketPath(o.dir, o.target);
	const firstLineMs = o.firstLineMs ?? APPROVAL_SOCKET_LIMITS.firstLineMs;
	const maxLineBytes = o.maxLineBytes ?? APPROVAL_SOCKET_LIMITS.lineBytes;
	await mkdir(o.dir, { recursive: true, mode: 0o700 });
	await chmod(o.dir, 0o700);
	// a socket a crashed neo left is replaced; anything else at the path stops the listen
	try {
		if (!(await lstat(path)).isSocket())
			throw new Error(`${path} exists and is not a socket`);
		await rm(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		const connection = new Connection(socket);
		let buffer = Buffer.alloc(0);
		let done = false;
		const timer = setTimeout(() => {
			if (!done) socket.destroy();
		}, firstLineMs);
		timer.unref();
		socket.on("close", () => {
			clearTimeout(timer);
			sockets.delete(socket);
		});
		socket.on("error", () => {});
		socket.on("data", (chunk: Buffer) => {
			// what follows the first line is read and dropped (the connection must still notice its end)
			if (done) return;
			buffer = Buffer.concat([buffer, chunk]);
			const newline = buffer.indexOf(10);
			if (newline < 0) {
				if (buffer.length > maxLineBytes) {
					done = true;
					socket.destroy();
				}
				return;
			}
			done = true;
			clearTimeout(timer);
			if (newline > maxLineBytes) {
				socket.destroy();
				return;
			}
			const line = buffer.subarray(0, newline).toString("utf8");
			buffer = Buffer.alloc(0);
			try {
				o.onRequest(line, connection);
			} catch {
				// a handler that throws closes this one connection and nothing else
				connection.close();
			}
		});
	});
	server.maxConnections =
		o.maxConnections ?? APPROVAL_SOCKET_LIMITS.connections;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => resolve());
	});
	await chmod(path, 0o600);
	return {
		path,
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(path, { force: true });
		},
	};
}
