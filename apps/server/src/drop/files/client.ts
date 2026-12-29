import { Agent, request as httpRequest, type IncomingMessage } from "node:http";
import { pipeline, Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { DropError } from "../errors.js";
import {
	BAD_PATH,
	BAD_REQUEST,
	type HealthReply,
	type ListEntry,
	NOT_A_FILE,
	type SlotSpec,
	type StatReply,
	type Tree,
	type WalkEntry,
} from "./protocol.js";

export interface FilesClientOptions {
	/** The unix socket of the file process. */
	socketPath: string;
	/** Called when the process does not answer at all (a placement uses it to start it again). */
	onDown?: () => void;
	/** How long `/health` may take. Default 5 s. */
	healthMs?: number;
}

type Body = Buffer | AsyncIterable<Uint8Array> | undefined;

/** The connection failed before any answer: the process is not there. */
const DOWN = new Set([
	"ECONNREFUSED",
	"ENOENT",
	"ECONNRESET",
	"EPIPE",
	"ENOTSOCK",
]);

/** A refusal of the file process as the D1 error types (the HTTP routes and tRPC already know those). */
export function translate(code: string, message: string): Error {
	switch (code) {
		case "ENOENT":
			return new DropError("not-found", "No such file");
		case "ELOOP":
			return new DropError("forbidden", "A symlink is in the way");
		case "ENOTDIR":
		case "EISDIR":
		case NOT_A_FILE:
			return new DropError("forbidden", "That is not what it should be");
		case "EACCES":
		case "EPERM":
		case "EROFS":
			return new DropError("forbidden", "Drop may not write there");
		case BAD_PATH:
			return new DropError("forbidden", "Bad path");
		case "EEXIST":
		case "ENOTEMPTY":
			return new DropError("incomplete", "That already exists");
		case "ENOSPC":
		case "EDQUOT":
			return new DropError(
				"quota",
				"The disk of the neod host is full, this upload cannot go on",
			);
		case "EFBIG":
			return new DropError("too-large", "More bytes than declared");
		case BAD_REQUEST:
		case "EINVAL":
			return new DropError("bad-input", "Bad request");
		default:
			return new NeoError(
				"INTERNAL",
				`Drop storage failed: ${message || code}`,
			);
	}
}

const notAnswering = () =>
	new NeoError("UNAVAILABLE", "Drop storage is not answering");

/**
 * neo's side of the Drop file process: every file operation of Drop is a call here. Paths are relative to a tree (`root` or
 * `staging`). Refusals come back as `DropError` (the D1 types); a process that does not answer is `UNAVAILABLE`.
 */
export class FilesClient {
	/**
	 * One connection per request (no keep-alive: a reused connection that the server just closed would fail a request that
	 * cannot be repeated), at most 64 at once: a unix socket's accept queue is short on some systems (128 on macOS), and a burst
	 * of calls beyond it would be refused.
	 */
	private readonly agent = new Agent({ maxSockets: 64 });

	constructor(private readonly options: FilesClientOptions) {}

	/** The one call with a time limit: it is asked in a row that everything else of Drop waits behind. */
	async health(): Promise<HealthReply> {
		const signal = AbortSignal.timeout(this.options.healthMs ?? 5_000);
		try {
			return await this.json<HealthReply>(
				await this.send("GET", "/health", undefined, {}, signal),
			);
		} catch (error) {
			throw signal.aborted ? notAnswering() : error;
		}
	}

	stat(tree: Tree, path: string): Promise<StatReply> {
		return this.post("/stat", { tree, path });
	}

	/** `stat`, or `undefined` when there is nothing at `path`. */
	async statOrNone(tree: Tree, path: string): Promise<StatReply | undefined> {
		try {
			return await this.stat(tree, path);
		} catch (error) {
			if (error instanceof DropError && error.reason === "not-found") {
				return undefined;
			}
			throw error;
		}
	}

	async exists(tree: Tree, path: string): Promise<boolean> {
		return (await this.statOrNone(tree, path)) !== undefined;
	}

	async list(tree: Tree, path: string): Promise<ListEntry[]> {
		const reply = await this.post<{ entries: ListEntry[] }>("/list", {
			tree,
			path,
		});
		return reply.entries;
	}

	async mkdir(
		tree: Tree,
		path: string,
		options: { parents?: boolean } = {},
	): Promise<void> {
		await this.post("/mkdir", {
			tree,
			path,
			parents: options.parents === true,
		});
	}

	/** Writes `body` to a new file (it must not exist), or with `offset` into a file that may exist, from that position. */
	async write(
		tree: Tree,
		path: string,
		body: Body,
		options: { offset?: number; truncate?: boolean; parents?: boolean } = {},
	): Promise<{ written: number }> {
		const query = new URLSearchParams({ tree, path });
		if (options.offset !== undefined)
			query.set("offset", String(options.offset));
		if (options.truncate) query.set("truncate", "1");
		if (options.parents) query.set("parents", "1");
		return this.json(await this.send("PUT", `/write?${query}`, body));
	}

	/**
	 * Writes the bytes of `body` into the files of an upload (`slots`, each with its `start` in the concatenation of the files),
	 * from position `pos`. Files and folders are created as the bytes reach them.
	 */
	async writeSlots(
		tree: Tree,
		dir: string,
		pos: number,
		slots: (SlotSpec & { start: number })[],
		body: AsyncIterable<Uint8Array>,
	): Promise<{ written: number }> {
		const head = Buffer.from(JSON.stringify({ tree, dir, pos, slots }));
		const length = Buffer.alloc(4);
		length.writeUInt32BE(head.length, 0);
		async function* framed(): AsyncGenerator<Uint8Array> {
			yield Buffer.concat([length, head]);
			yield* body;
		}
		return this.json(await this.send("PUT", "/write-slots", framed()));
	}

	/** Cuts files back to `size` bytes each (0 removes the file). */
	async trim(tree: Tree, dir: string, files: SlotSpec[]): Promise<void> {
		await this.post("/trim", { tree, dir, files });
	}

	/** Whether every file is there with its size (empty ones are made); `path` names the first that is not. */
	verify(
		tree: Tree,
		dir: string,
		files: SlotSpec[],
	): Promise<{ ok: true } | { ok: false; path: string }> {
		return this.post("/verify", { tree, dir, files });
	}

	/** Streams a regular file, or `start`..`end` (inclusive) of it. `size` is the size of the whole file. */
	async read(
		tree: Tree,
		path: string,
		range: { start?: number; end?: number } = {},
	): Promise<{ stream: Readable; size: number }> {
		const res = await this.send(
			"POST",
			"/read",
			Buffer.from(JSON.stringify({ tree, path, ...range })),
			{ "content-type": "application/json" },
		);
		if ((res.statusCode ?? 500) >= 400) throw await this.failure(res);
		return { stream: res, size: Number(res.headers["x-drop-size"] ?? 0) };
	}

	async rename(tree: Tree, from: string, to: string): Promise<void> {
		await this.post("/rename", { tree, from, to });
	}

	/** Copies a staged file or folder into the root, to a place that does not exist yet. */
	copyTree(
		from: string,
		to: string,
	): Promise<{ files: number; bytes: number; skipped: number }> {
		return this.post("/copyTree", { from, to });
	}

	/** Removes a file or folder tree; `false` when there was nothing. */
	async rmTree(tree: Tree, path: string): Promise<boolean> {
		return (await this.post<{ removed: boolean }>("/rmTree", { tree, path }))
			.removed;
	}

	async statfs(tree: Tree): Promise<{ freeBytes: number; totalBytes: number }> {
		return this.post("/statfs", { tree });
	}

	walk(
		tree: Tree,
		path: string,
	): Promise<{ mtimeMs: number; entries: WalkEntry[]; skipped: number }> {
		return this.post("/walk", { tree, path });
	}

	// ---------------------------------------------------------------------------------------------------------------------

	private post<T = Record<string, never>>(
		path: string,
		body: Record<string, unknown>,
	): Promise<T> {
		return this.send("POST", path, Buffer.from(JSON.stringify(body)), {
			"content-type": "application/json",
		}).then((res) => this.json<T>(res));
	}

	private async json<T>(res: IncomingMessage): Promise<T> {
		const chunks: Buffer[] = [];
		for await (const piece of res) chunks.push(piece as Buffer);
		const text = Buffer.concat(chunks).toString("utf8");
		if ((res.statusCode ?? 500) >= 400) throw failureOf(text);
		return JSON.parse(text) as T;
	}

	private async failure(res: IncomingMessage): Promise<Error> {
		const chunks: Buffer[] = [];
		for await (const piece of res) chunks.push(piece as Buffer);
		return failureOf(Buffer.concat(chunks).toString("utf8"));
	}

	/**
	 * Sends one request on its own connection and resolves with the response as soon as its headers are in. A body that is an
	 * iterator is streamed; if the iterator throws, the request is cut off and the error is the iterator's.
	 */
	private send(
		method: string,
		path: string,
		body: Body,
		headers: Record<string, string> = {},
		signal?: AbortSignal,
	): Promise<IncomingMessage> {
		return new Promise((resolve, reject) => {
			let answered = false;
			let sourceError: unknown;
			const req = httpRequest({
				socketPath: this.options.socketPath,
				method,
				path,
				agent: this.agent,
				signal,
				headers:
					body instanceof Buffer
						? { ...headers, "content-length": String(body.length) }
						: headers,
			});
			req.on("response", (res) => {
				answered = true;
				resolve(res);
			});
			req.on("error", (error: NodeJS.ErrnoException) => {
				// An answer that is already here wins: the process refused a body it was still being sent.
				if (answered) return;
				if (sourceError !== undefined) return reject(sourceError);
				if (error.code && DOWN.has(error.code)) {
					this.options.onDown?.();
					return reject(notAnswering());
				}
				reject(error);
			});
			if (body === undefined) {
				req.end();
			} else if (body instanceof Buffer) {
				req.end(body);
			} else {
				pipeline(Readable.from(body), req, (error) => {
					if (error) {
						sourceError ??= error;
						req.destroy(error);
					}
				});
			}
		});
	}
}

function failureOf(text: string): Error {
	try {
		const parsed = JSON.parse(text) as { code?: string; message?: string };
		return translate(parsed.code ?? "EINTERNAL", parsed.message ?? "");
	} catch {
		return new NeoError("INTERNAL", "Drop storage failed");
	}
}
