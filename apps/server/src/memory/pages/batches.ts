import { anthropicBaseURL } from "../../assistant/runner.js";
import type { Still } from "../draw/model.js";
import { neverSent } from "../never-sent.js";
import type { PageRequest } from "./prompt.js";

// The Message Batches calls of page writing, on `fetch`: no tool, no retry, and no word of a request, an answer or the key in
// any error. `ai` 7.1.5 has batch calls too, but no way to delete a batch and one answer shape for all requests of a batch,
// and both are needed. Every address is built here from the one of the API: the key goes nowhere an answer names.
// Claude Platform docs, "Batch processing" and the batch endpoints, read on 2026-12-25.

export type BatchStatus = "in_progress" | "canceling" | "ended" | "gone";

export interface BatchMessage {
	model: string;
	stop_reason: string | null;
	content: { type: string; text?: string }[];
	usage?: unknown;
}

export type BatchResult =
	| { id: string; message: BatchMessage }
	| { id: string; failed: "errored" | "canceled" | "expired" };

export class BatchError extends Error {
	constructor(
		readonly code: "no-key" | "gone" | "api" | "held",
		readonly status: number | null,
		/** A batch may have been made although the call failed: no answer came, or the server's own error. */
		readonly mayHaveRun: boolean,
	) {
		super(
			status === null
				? `The request to Anthropic failed (${code}).`
				: `The request to Anthropic failed (HTTP ${status}).`,
		);
		this.name = "BatchError";
	}
}

export interface Batches {
	/**
	 * The ids are random and kept before the call: they are all a batch can be known by where no answer came. `still` as
	 * in `draw/model.ts`: asked right before the requests go; no is `held`, and nothing is sent.
	 */
	submit(
		requests: { id: string; params: PageRequest }[],
		still: Still,
	): Promise<string>;
	/** `gone`: deleted, unknown, or older than the 29 days its results are kept for. */
	status(batch: string): Promise<BatchStatus>;
	/** In any order: match them by `id`. */
	results(batch: string): AsyncIterable<BatchResult>;
	cancel(batch: string): Promise<void>;
	/**
	 * Deletes what Anthropic keeps of it. Only an `ended` one can be deleted: a running one is cancelled first by the
	 * caller, and neither it nor a `canceling` one can be deleted until it has ended. That takes a while, so what is still
	 * to be deleted is kept over restarts.
	 */
	remove(batch: string): Promise<void>;
	/**
	 * The batches of the key's workspace made since then, newest first. They may be anybody's who uses that workspace: the
	 * list does not say whose. One is neod's only when the results of an `ended` one hold an id neod sent; a batch that
	 * cannot be told to be neod's is never cancelled and never deleted.
	 */
	since(at: number): Promise<{ batch: string; ended: boolean }[]>;
}

export interface BatchesDeps {
	apiKey(): string | undefined;
	/** For tests: the fake's `/v1` address. */
	baseURL?: string;
	fetch?: typeof fetch;
}

const TIMEOUT_MS = 2 * 60_000;
/** The clocks of this server and of Anthropic need not agree. */
const SKEW_MS = 10 * 60_000;
const PAGES_MAX = 20;

interface Shown {
	id: string;
	processing_status: string;
	created_at: string;
	archived_at?: string | null;
}

export function createBatches(deps: BatchesDeps): Batches {
	const send = deps.fetch ?? fetch;

	/** The body of the answer, as text. */
	async function call(
		method: "GET" | "POST" | "DELETE",
		path: string,
		body?: unknown,
	): Promise<string> {
		const key = deps.apiKey();
		if (!key) throw new BatchError("no-key", null, false);
		let status: number | null = null;
		try {
			const response = await send(
				`${anthropicBaseURL(deps.baseURL)}/messages/batches${path}`,
				{
					method,
					headers: {
						"x-api-key": key,
						"anthropic-version": "2023-06-01",
						...(body === undefined
							? {}
							: { "content-type": "application/json" }),
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					redirect: "error",
					signal: AbortSignal.timeout(TIMEOUT_MS),
				},
			);
			status = response.status;
			if (response.ok) return await response.text();
			// what an error says may repeat the request: it is not read
			await response.body?.cancel();
		} catch (error) {
			// without an answer it may have arrived, unless it cannot have left
			throw new BatchError("api", status, status !== null || !neverSent(error));
		}
		if (status === 404) throw new BatchError("gone", status, false);
		if (status === 401 || status === 403)
			throw new BatchError("no-key", status, false);
		throw new BatchError("api", status, status >= 500);
	}

	async function read<T>(
		method: "GET" | "POST",
		path: string,
		body?: unknown,
	): Promise<T> {
		const text = await call(method, path, body);
		try {
			return JSON.parse(text) as T;
		} catch {
			// the parser's message repeats what it read
			throw new BatchError("api", 200, true);
		}
	}

	const at = (batch: string) => `/${encodeURIComponent(batch)}`;

	async function status(batch: string): Promise<BatchStatus> {
		let shown: Shown;
		try {
			shown = await read<Shown>("GET", at(batch));
		} catch (error) {
			if (error instanceof BatchError && error.code === "gone") return "gone";
			throw error;
		}
		if (shown.archived_at) return "gone";
		return shown.processing_status === "ended" ||
			shown.processing_status === "canceling"
			? shown.processing_status
			: "in_progress";
	}

	return {
		async submit(requests, still) {
			if (!still()) throw new BatchError("held", null, false);
			const made = await read<Partial<Shown>>("POST", "", {
				requests: requests.map(({ id, params }) => ({
					custom_id: id,
					params,
				})),
			});
			if (typeof made?.id !== "string") throw new BatchError("api", 200, true);
			return made.id;
		},

		status,

		async *results(batch) {
			const text = await call("GET", `${at(batch)}/results`);
			for (const line of text.split("\n")) {
				let read: {
					custom_id?: unknown;
					result?: { type?: unknown; message?: BatchMessage };
				};
				try {
					read = JSON.parse(line);
				} catch {
					continue;
				}
				const id = read?.custom_id;
				const type = read?.result?.type;
				if (typeof id !== "string") continue;
				const message = read.result?.message;
				if (type === "succeeded" && Array.isArray(message?.content))
					yield { id, message };
				else
					yield {
						id,
						failed:
							type === "canceled" || type === "expired" ? type : "errored",
					};
			}
		},

		async cancel(batch) {
			try {
				await call("POST", `${at(batch)}/cancel`, {});
			} catch (error) {
				// one that has ended or is gone cannot be cancelled, and need not be
				const now = await status(batch);
				if (now !== "ended" && now !== "gone") throw error;
			}
		},

		async remove(batch) {
			try {
				await call("DELETE", at(batch));
			} catch (error) {
				if (!(error instanceof BatchError && error.code === "gone"))
					throw error;
			}
		},

		async since(from) {
			const found: { batch: string; ended: boolean }[] = [];
			let after: string | null = null;
			for (let page = 0; page < PAGES_MAX; page++) {
				const listed: {
					data?: Shown[];
					has_more?: boolean;
					last_id?: string | null;
				} = await read(
					"GET",
					`?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ""}`,
				);
				for (const shown of listed.data ?? []) {
					// newest first: from here on all are older
					if (Date.parse(shown.created_at) < from - SKEW_MS) return found;
					found.push({
						batch: shown.id,
						ended: shown.processing_status === "ended",
					});
				}
				after = listed.has_more ? (listed.last_id ?? null) : null;
				if (!after) break;
			}
			return found;
		},
	};
}
