import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { FRAME_MAX, type WorkerReply, type WorkerRequest } from "./protocol.js";
import type { Connection, Transport } from "./transport.js";

// neod's side of the index process. A call never hangs: it gets its reply, or `IndexDown`.

export type IndexDownCode =
	| "unreachable"
	| "closed"
	| "timeout"
	| "waiting"
	/** The index was not looked at yet since neod started. */
	| "starting"
	| "too-large"
	| Extract<WorkerReply, { ok: false }>["code"];

export class IndexDown extends Error {
	constructor(readonly code: IndexDownCode) {
		super(`index ${code}`);
		this.name = "IndexDown";
	}
}

type Reply = WorkerReply & { ok: true };

export interface IndexClient {
	/** Throws `IndexDown`. `anyway`: tries at once, also during the pause after a failure. */
	call(
		request: WorkerRequest,
		options?: { timeoutMs?: number; anyway?: boolean },
	): Promise<Reply>;
	/** The last try to reach the process failed, and none has succeeded since. */
	down(): boolean;
	/** Called when another process answers than before: what it holds may be another index. Returns the way to stop. */
	onProcess(listener: () => void): () => void;
	/**
	 * Ends the process and empties the index folder, which stays. Works with the process dead and the disk full; rejects only
	 * when the folder cannot be emptied.
	 */
	drop(): Promise<void>;
	close(): void;
}

/** After a failed connect or a crash, so long until the next try. */
const PAUSES_MS = [1000, 5000, 30_000, 300_000];
const QUICK_MS = 15_000;
/** Adding, embedding and removing may take a while on a small or busy server. */
const SLOW_MS = 120_000;
const QUIT_MS = 5000;

interface Open {
	connection: Connection;
	pending: Map<
		number,
		{ resolve: (reply: Reply) => void; reject: (error: IndexDown) => void }
	>;
}

export function createIndexClient(deps: {
	transport: Transport;
	/** The index folder, which `drop` empties. */
	dir: string;
	/** Ends a process that does not answer; without one, the transport's own way. */
	kill?: () => void | Promise<void>;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	clock?: () => number;
	quitMs?: number;
}): IndexClient {
	const clock = deps.clock ?? Date.now;
	const kill = deps.kill ?? deps.transport.kill;
	let open: Open | undefined;
	let opening: Promise<Open> | undefined;
	let until = 0;
	let failures = 0;
	let instance: number | undefined;
	let ids = 0;
	let dropping: Promise<void> | undefined;
	let closed = false;
	const restarts = new Set<() => void>();

	function failed(code: IndexDownCode) {
		until =
			clock() + (PAUSES_MS[Math.min(failures, PAUSES_MS.length - 1)] as number);
		failures += 1;
		deps.log?.("memory: the search index cannot be reached", { code });
	}

	/** Ends a connection of our own accord: what still waits on it is answered, and no pause follows. */
	function letGo() {
		const gone = open;
		if (!gone) return;
		open = undefined;
		for (const waiting of gone.pending.values())
			waiting.reject(new IndexDown("closed"));
		gone.pending.clear();
		gone.connection.end();
	}

	function hear(at: Open, frame: Buffer) {
		let message: { id: number; reply: WorkerReply };
		try {
			message = JSON.parse(frame.toString());
		} catch {
			at.connection.end();
			return;
		}
		const waiting = at.pending.get(message.id);
		if (!waiting) return;
		at.pending.delete(message.id);
		failures = 0;
		const { reply } = message;
		if (!reply.ok) return waiting.reject(new IndexDown(reply.code));
		const other = instance !== undefined && reply.instance !== instance;
		instance = reply.instance;
		if (other) for (const listener of restarts) listener();
		waiting.resolve(reply);
	}

	function connected(): Promise<Open> {
		if (open) return Promise.resolve(open);
		opening ??= deps.transport
			.open()
			.then(
				(connection) => {
					if (closed) {
						connection.end();
						throw new IndexDown("closed");
					}
					const at: Open = { connection, pending: new Map() };
					connection.onFrame((frame) => hear(at, frame));
					connection.onClose(() => {
						if (open !== at) return;
						open = undefined;
						// with nothing open it left on its own, idle
						if (at.pending.size === 0) return;
						failed("closed");
						for (const waiting of at.pending.values())
							waiting.reject(new IndexDown("closed"));
						at.pending.clear();
					});
					open = at;
					return at;
				},
				() => {
					failed("unreachable");
					throw new IndexDown("unreachable");
				},
			)
			.finally(() => {
				opening = undefined;
			});
		return opening;
	}

	function send(
		request: WorkerRequest,
		timeoutMs: number,
		anyway = false,
	): Promise<Reply> {
		if (closed) return Promise.reject(new IndexDown("closed"));
		if (!open && !anyway && clock() < until)
			return Promise.reject(new IndexDown("waiting"));
		ids += 1;
		const id = ids;
		const payload = Buffer.from(JSON.stringify({ id, request }));
		if (payload.length > FRAME_MAX)
			return Promise.reject(new IndexDown("too-large"));
		return new Promise((resolve, reject) => {
			let over = false;
			let at: Open | undefined;
			const settle = () => {
				over = true;
				clearTimeout(timer);
			};
			const timer = setTimeout(() => {
				settle();
				at?.pending.delete(id);
				reject(new IndexDown("timeout"));
			}, timeoutMs);
			connected().then(
				(found) => {
					if (over) return;
					at = found;
					at.pending.set(id, {
						resolve: (reply) => {
							settle();
							resolve(reply);
						},
						reject: (error) => {
							settle();
							reject(error);
						},
					});
					at.connection.send(payload);
				},
				(error: IndexDown) => {
					settle();
					reject(error);
				},
			);
		});
	}

	async function call(
		request: WorkerRequest,
		options: { timeoutMs?: number; anyway?: boolean } = {},
	): Promise<Reply> {
		while (dropping) await dropping.catch(() => {});
		const timeout =
			options.timeoutMs ??
			(request.op === "search" || request.op === "wake" ? QUICK_MS : SLOW_MS);
		try {
			return await send(request, timeout, options.anyway);
		} catch (error) {
			if (
				(error as IndexDown).code !== "too-large" ||
				request.op !== "add" ||
				request.rows.length < 2
			)
				throw error;
			// in two halves, each with the number it really reaches
			const half = Math.ceil(request.rows.length / 2);
			const first = request.rows.slice(0, half);
			await call(
				{ ...request, rows: first, upto: first[first.length - 1]?.number ?? 0 },
				options,
			);
			return call({ ...request, rows: request.rows.slice(half) }, options);
		}
	}

	async function empty() {
		let entries: string[];
		try {
			entries = await readdir(deps.dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const entry of entries)
			await rm(join(deps.dir, entry), { recursive: true, force: true });
	}

	async function quitAndEmpty() {
		try {
			await send({ op: "quit" }, deps.quitMs ?? QUIT_MS, true);
		} catch (error) {
			const { code } = error as IndexDown;
			const lives = code !== "unreachable" && code !== "closed";
			if (lives) await kill?.();
		}
		letGo();
		until = 0;
		failures = 0;
		instance = undefined;
		await empty();
	}

	return {
		call,
		down: () => failures > 0,
		onProcess(listener) {
			restarts.add(listener);
			return () => void restarts.delete(listener);
		},
		drop() {
			dropping ??= quitAndEmpty().finally(() => {
				dropping = undefined;
			});
			return dropping;
		},
		close() {
			letGo();
			closed = true;
			deps.transport.close?.();
		},
	};
}
