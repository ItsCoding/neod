import type { DropItemView } from "@neo/shared";
import { getCsrfToken } from "@/lib/session";
import { sha256Hex } from "./sha256";

// The resumable upload of Drop (the protocol of apps/server/src/drop/uploads.ts): begin, then chunks, each with its SHA-256 and the
// offset it starts at, then commit. The server is the memory: whatever goes wrong, the next call starts from the offset the server
// says it has (a 409 carries it), so a flaky mobile link costs one chunk, not the file. An upload that stops after its bytes are
// safe on the server (the connection keeps failing, the copy to a NAS failed, neo restarted) stays there: Retry finishes it.

const MIB = 1024 * 1024;
/** The chunk size asked for: small enough that a lost chunk on a phone is quickly sent again. The server allows up to 50 MiB. */
const DEFAULT_CHUNK = 8 * MIB;
const DEFAULT_RETRIES = 5;
/** How often a move to a NAS is asked about. */
const POLL_MS = 2000;
/** How long one finish (the commit and the move to a NAS) is followed at most before the page stops asking and offers Retry. */
const FINISH_LIMIT_MS = 3 * 60 * 60 * 1000;
/** How long the server may not answer at all (a restart of neo) before the page stops asking and offers Retry. */
const UNREACHABLE_MS = 3 * 60 * 1000;
/** How long one status request may take (answer and body) before it counts as no answer. */
const STATUS_TIMEOUT_MS = 30 * 1000;
/** How often the commit is sent again when the server lost the move it had started (neo restarted during the copy). */
const RECOMMITS = 3;

export type UploadSource =
	| {
			kind: "file" | "image";
			name: string;
			blob: Blob;
	  }
	| {
			kind: "folder";
			name: string;
			/** The files in the order they are sent; `path` is relative to the folder (`a/b.txt`). */
			files: { path: string; file: Blob }[];
	  };

export interface UploadOptions {
	onProgress?: (sent: number, total: number) => void;
	signal?: AbortSignal;
	/** Replaceable for tests. */
	fetch?: typeof fetch;
	csrf?: () => string | null;
	sleep?: (ms: number) => Promise<void>;
	sha256?: (data: ArrayBuffer) => Promise<string>;
	chunkBytes?: number;
	retries?: number;
	/** The clock the time limits are measured with. */
	now?: () => number;
	/** How long one status request may take (default 30 s); tests shorten it. */
	statusTimeoutMs?: number;
	/** Told the server's id of the upload, as soon as it has one. */
	onBegun?: (uploadId: string) => void;
	/** Commit the upload as an item of this room: the owner's item, kept, that the room's feed shows too. */
	roomId?: string;
}

/**
 * An upload that the server refused for good, or that gave up after its retries. `reason` is the server's (`quota`, `bad-input`
 * ...). `uploadId` is set when the upload is still open on the server with what it received: `resumeDropUpload` can finish it
 * (the page offers Retry), nothing has to be sent again from the start.
 */
export class UploadError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly reason?: string,
		readonly uploadId?: string,
	) {
		super(message);
		this.name = "UploadError";
	}
}

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

interface ServerBody {
	error?: string;
	reason?: string;
	received?: number;
}

async function bodyOf(res: Response): Promise<ServerBody> {
	try {
		return (await res.json()) as ServerBody;
	} catch {
		return {};
	}
}

function aborted(signal: AbortSignal | undefined): never | void {
	if (signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
}

/** What the status call answers while an upload is finished. */
interface StatusBody {
	state: string;
	received?: number;
	item?: DropItemView;
	error?: string;
}

/**
 * A signal that aborts when `signal` does or after `ms`, and a `done` that ends the wait. The reason of the abort is the caller's
 * own signal's when it was cancelled; a timeout aborts with a TimeoutError, which the caller does not take for a cancel.
 */
function timeLimit(
	signal: AbortSignal | undefined,
	ms: number,
): { signal: AbortSignal; done: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new DOMException("Timed out", "TimeoutError")),
		ms,
	);
	const onAbort = () => controller.abort(signal?.reason);
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	return {
		signal: controller.signal,
		done: () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		},
	};
}

/** What the calls of one upload share. */
interface Ctx {
	doFetch: typeof fetch;
	headers: (extra?: Record<string, string>) => Record<string, string>;
	sleep: (ms: number) => Promise<void>;
	hash: (data: ArrayBuffer) => Promise<string>;
	backoff: (attempt: number) => Promise<void>;
	retries: number;
	now: () => number;
	statusTimeoutMs: number;
	/** The room the item is committed into (the owner's own item, shown in that room too). */
	roomId?: string;
	signal?: AbortSignal;
	onProgress?: (sent: number, total: number) => void;
}

function contextOf(options: UploadOptions): Ctx {
	const sleep = options.sleep ?? wait;
	const csrf = options.csrf ?? getCsrfToken;
	return {
		doFetch: options.fetch ?? ((...a) => fetch(...a)),
		headers: (extra = {}) => {
			const token = csrf();
			return { ...(token ? { "x-neo-csrf": token } : {}), ...extra };
		},
		sleep,
		hash: options.sha256 ?? sha256Hex,
		backoff: (attempt) => sleep(Math.min(500 * 2 ** attempt, 8000)),
		retries: options.retries ?? DEFAULT_RETRIES,
		now: options.now ?? Date.now,
		statusTimeoutMs: options.statusTimeoutMs ?? STATUS_TIMEOUT_MS,
		roomId: options.roomId,
		signal: options.signal,
		onProgress: options.onProgress,
	};
}

const blobOf = (source: UploadSource): Blob =>
	source.kind === "folder"
		? new Blob(source.files.map((f) => f.file))
		: source.blob;

/** Tells the server to forget an upload (and its bytes). Never throws. */
export function forgetDropUpload(
	id: string,
	options: Pick<UploadOptions, "fetch" | "csrf"> = {},
): void {
	forget(contextOf(options), id);
}

function forget(ctx: Ctx, id: string): void {
	void ctx
		.doFetch(`/api/drop/upload/${id}`, {
			method: "DELETE",
			headers: ctx.headers(),
		})
		.catch(() => {});
}

/** Uploads one file, image or folder and returns the item the server made. Throws `UploadError`, or an `AbortError` on cancel. */
export async function uploadToDrop(
	source: UploadSource,
	options: UploadOptions = {},
): Promise<DropItemView> {
	const ctx = contextOf(options);
	const { signal } = ctx;
	const blob = blobOf(source);
	const total = blob.size;

	// begin
	const beginBody = {
		name: source.name,
		size: total,
		kind: source.kind,
		...(source.kind === "folder"
			? {
					relPaths: source.files.map((f) => ({
						path: f.path,
						size: f.file.size,
					})),
				}
			: {}),
	};
	let begun: { id: string; chunkBytes: number } | undefined;
	for (let attempt = 0; !begun; attempt++) {
		aborted(signal);
		try {
			const res = await ctx.doFetch("/api/drop/upload/begin", {
				method: "POST",
				headers: ctx.headers({ "content-type": "application/json" }),
				body: JSON.stringify(beginBody),
				signal,
			});
			if (res.ok) begun = (await res.json()) as typeof begun;
			else {
				const body = await bodyOf(res);
				if (res.status < 500)
					throw new UploadError(
						body.error ?? "The upload was refused",
						res.status,
						body.reason,
					);
				if (attempt >= ctx.retries)
					throw new UploadError("The server did not answer", res.status);
			}
		} catch (error) {
			if (error instanceof UploadError || signal?.aborted) throw error;
			if (attempt >= ctx.retries)
				throw new UploadError("Could not reach the server", 0);
		}
		if (!begun) await ctx.backoff(attempt);
	}
	const { id } = begun;
	options.onBegun?.(id);
	const step = Math.max(
		1,
		Math.min(options.chunkBytes ?? DEFAULT_CHUNK, begun.chunkBytes),
	);
	return settle(ctx, id, async () => {
		ctx.onProgress?.(0, total);
		await sendChunks(ctx, id, blob, 0, step);
		return finish(ctx, id, total);
	});
}

/**
 * Finishes an upload that stopped with an `UploadError` that has an `uploadId` (Retry): asks the server where it is, sends what it
 * does not have yet, and commits (or follows the move to a NAS that is still running).
 */
export async function resumeDropUpload(
	id: string,
	source: UploadSource,
	options: UploadOptions = {},
): Promise<DropItemView> {
	const ctx = contextOf(options);
	const blob = blobOf(source);
	const total = blob.size;
	return settle(ctx, id, async () => {
		aborted(ctx.signal);
		let res: Response | undefined;
		try {
			res = await ctx.doFetch(`/api/drop/upload/${id}/status`, {
				headers: ctx.headers(),
				signal: ctx.signal,
			});
		} catch (error) {
			if (ctx.signal?.aborted) throw error;
		}
		if (res?.status === 404) {
			throw new UploadError("The server lost track of the upload", 404);
		}
		if (!res?.ok) {
			throw new UploadError(
				"Could not reach the server",
				res?.status ?? 0,
				undefined,
				id,
			);
		}
		const status = (await res.json()) as {
			state: string;
			received?: number;
			item?: DropItemView;
		};
		if (status.state === "done" && status.item) return status.item;
		if (status.state === "open") {
			const received = status.received ?? 0;
			ctx.onProgress?.(Math.min(received, total), total);
			await sendChunks(
				ctx,
				id,
				blob,
				received,
				Math.max(1, options.chunkBytes ?? DEFAULT_CHUNK),
			);
		}
		return finish(ctx, id, total);
	});
}

/** Runs the part of an upload after `begin`. A refused or cancelled upload leaves nothing waiting on the server; one that Retry can finish stays. */
async function settle<T>(
	ctx: Ctx,
	id: string,
	work: () => Promise<T>,
): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (
			ctx.signal?.aborted ||
			(error instanceof UploadError &&
				error.uploadId === undefined &&
				error.status >= 400 &&
				error.status < 500)
		) {
			forget(ctx, id);
		}
		throw error;
	}
}

/** Sends the bytes from `offset` to the end, each chunk until the server has it. */
async function sendChunks(
	ctx: Ctx,
	id: string,
	blob: Blob,
	from: number,
	step: number,
): Promise<void> {
	const total = blob.size;
	let offset = from;
	while (offset < total) {
		const end = Math.min(total, offset + step);
		const data = await blob.slice(offset, end).arrayBuffer();
		const sum = await ctx.hash(data);
		let attempt = 0;
		for (;;) {
			aborted(ctx.signal);
			let res: Response | undefined;
			try {
				res = await ctx.doFetch(`/api/drop/upload/${id}?offset=${offset}`, {
					method: "PUT",
					headers: ctx.headers({
						"content-type": "application/octet-stream",
						"x-neo-sha256": sum,
					}),
					body: data,
					signal: ctx.signal,
				});
			} catch (error) {
				if (ctx.signal?.aborted) throw error;
			}
			if (res?.ok) {
				const { received } = (await bodyOf(res)) as { received: number };
				offset = received;
				break;
			}
			if (res) {
				const body = await bodyOf(res);
				if (res.status === 409 && typeof body.received === "number") {
					// The server has a different number of bytes than we thought: go on from there. If it is where we are, another try
					// of this very chunk is still arriving there: give it a moment.
					const same = body.received === offset;
					offset = body.received;
					if (!same) break;
				} else if (
					res.status >= 400 &&
					res.status < 500 &&
					res.status !== 408 &&
					res.status !== 422 &&
					res.status !== 429
				) {
					throw new UploadError(
						body.error ?? "The upload was refused",
						res.status,
						body.reason,
					);
				}
			}
			if (++attempt > ctx.retries) {
				// What arrived is safe on the server: Retry goes on from there.
				throw new UploadError(
					"The upload stopped: the connection kept failing",
					res?.status ?? 0,
					undefined,
					id,
				);
			}
			await ctx.backoff(attempt);
		}
		ctx.onProgress?.(Math.min(offset, total), total);
	}
}

/**
 * Commits, and follows a move to a NAS until the item exists. If the server answers "open" while the move should be running
 * (neo restarted and lost it), the commit is sent again, at most `RECOMMITS` times. The whole finish is bounded in time.
 */
async function finish(
	ctx: Ctx,
	id: string,
	total: number,
): Promise<DropItemView> {
	const deadline = ctx.now() + FINISH_LIMIT_MS;
	for (let recommits = 0; ; recommits++) {
		const started = await commit(ctx, id);
		if (started !== "committing") return started;
		const outcome = await follow(ctx, id, total, deadline);
		if (outcome !== "open") return outcome;
		if (recommits >= RECOMMITS) {
			throw new UploadError(
				"The copy to the NAS kept stopping (neod restarted during it)",
				0,
				"commit",
				id,
			);
		}
		await ctx.backoff(recommits + 1);
	}
}

/** One commit, sent again while the server is away or busy for a moment. A NAS target answers 202: the move runs in the background. */
async function commit(
	ctx: Ctx,
	id: string,
): Promise<DropItemView | "committing"> {
	for (let attempt = 0; ; attempt++) {
		aborted(ctx.signal);
		let res: Response | undefined;
		try {
			res = await ctx.doFetch(commitUrl(ctx, id), {
				method: "POST",
				headers: ctx.headers({ "content-type": "application/json" }),
				body: "{}",
				signal: ctx.signal,
			});
		} catch (error) {
			if (ctx.signal?.aborted) throw error;
		}
		if (res?.status === 202) return "committing";
		if (res?.ok) return (await res.json()) as DropItemView;
		if (res && res.status < 500 && res.status !== 408 && res.status !== 429) {
			const body = await bodyOf(res);
			if (res.status === 404) {
				throw new UploadError(
					body.error ?? "The server lost track of the upload",
					404,
					body.reason,
				);
			}
			if (res.status === 409 && body.reason === "incomplete") {
				// Bytes are missing (the server lost a chunk it had acknowledged): Retry sends them.
				throw new UploadError(
					body.error ?? "Part of the upload is missing on the server",
					409,
					"incomplete",
					id,
				);
			}
			if (res.status === 401 || res.status === 403) {
				throw new UploadError(
					body.error ?? "The server refused to finish the upload",
					res.status,
					body.reason,
					id,
				);
			}
			// 409 `offset`: a chunk or the clean-up holds the upload for a moment; wait for it. Anything else is a refusal.
			if (res.status !== 409) {
				throw new UploadError(
					body.error ?? "The upload could not be finished",
					res.status,
					body.reason,
				);
			}
		}
		if (attempt >= ctx.retries) {
			throw new UploadError(
				"The upload could not be finished",
				res?.status ?? 0,
				undefined,
				id,
			);
		}
		await ctx.backoff(attempt);
	}
}

/**
 * Asks `status` until the server has made the item, or says the move failed (Retry commits again), or answers "open": the move it
 * had is gone (a restart of neo), and the caller commits again. Bounded by `deadline` and by how long the server may not answer.
 */
async function follow(
	ctx: Ctx,
	id: string,
	total: number,
	deadline: number,
): Promise<DropItemView | "open"> {
	let answered = ctx.now();
	for (;;) {
		aborted(ctx.signal);
		if (ctx.now() >= deadline) {
			throw new UploadError(
				"The copy to the NAS is taking very long; it may still finish (Try again asks again)",
				0,
				"commit",
				id,
			);
		}
		await ctx.sleep(POLL_MS);
		aborted(ctx.signal);
		let res: Response | undefined;
		let body: StatusBody | undefined;
		let refusal: ServerBody | undefined;
		// One status request may take 30 s, answer and body included. A connection that is accepted and never served is no answer:
		// it counts against the 3 minutes like a refused one, and the next poll starts afresh.
		const guard = timeLimit(ctx.signal, ctx.statusTimeoutMs);
		try {
			res = await ctx.doFetch(`/api/drop/upload/${id}/status`, {
				headers: ctx.headers(),
				signal: guard.signal,
			});
			if (res.ok) body = (await res.json()) as StatusBody;
			else if (res.status !== 404 && res.status >= 400 && res.status < 500) {
				refusal = await bodyOf(res);
			}
		} catch (error) {
			if (ctx.signal?.aborted) throw error;
			res = undefined;
			body = undefined;
		} finally {
			guard.done();
		}
		if (res?.ok && body) {
			answered = ctx.now();
			if (body.state === "done" && body.item) return body.item;
			if (body.state === "failed") {
				// The server keeps the upload open for another try: offer Retry, do not throw the bytes away.
				throw new UploadError(
					body.error ?? "The copy to the NAS failed",
					502,
					"commit",
					id,
				);
			}
			if (body.state === "open") {
				if (body.received === total) return "open";
				throw new UploadError(
					"Part of the upload is missing on the server",
					409,
					"incomplete",
					id,
				);
			}
			continue;
		}
		if (res?.status === 404) {
			throw new UploadError("The server lost track of the upload", 404);
		}
		if (res && refusal) {
			throw new UploadError(
				refusal.error ?? "The server refused to say how the upload is",
				res.status,
				refusal.reason,
				id,
			);
		}
		// Away or busy (a restart of neo): wait for it, but not for ever.
		if (ctx.now() - answered >= UNREACHABLE_MS) {
			throw new UploadError(
				"The server stopped answering",
				res?.status ?? 0,
				undefined,
				id,
			);
		}
	}
}

/** The address of a commit: with `?room=` when the upload is for a room. The ids are the server's own (letters, digits, - and _). */
function commitUrl(ctx: Ctx, id: string): string {
	const base = `/api/drop/upload/${id}/commit`;
	return ctx.roomId ? `${base}?room=${encodeURIComponent(ctx.roomId)}` : base;
}
