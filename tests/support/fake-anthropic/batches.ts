// The Message Batches endpoints of the fake: create, retrieve, results, cancel, delete and list, as far as the Claude
// Platform docs describe them ("Batch processing", read on 2026-12-25). A batch ends at the first look at it, unless a test
// says it stays in progress or expires. Results come in the reverse order of the requests: the real API promises none.
import type http from "node:http";

export interface FakeBatch {
	id: string;
	status: "in_progress" | "canceling" | "ended";
	requests: { custom_id: string; params: Record<string, unknown> }[];
	deleted: boolean;
	/** Results are no longer there, as 29 days after the creation. */
	archived: boolean;
	createdAt: number;
}

export interface FakeBatches {
	/** What batches still in progress do from now on: end at the next look (default), stay, or expire there. */
	behave(mode: "ends" | "stays" | "expires"): void;
	/** The next `count` requests that end come back errored. */
	error(count: number): void;
	/** Ends every batch still in progress, as succeeded. */
	finish(): void;
	archive(id: string): void;
	/** The next call to a batch endpoint is refused; `echo`: the message repeats the request, as an API error may. */
	refuseNext(status: number, opts?: { echo?: boolean }): void;
	list(): FakeBatch[];
	/** The calls made, as "METHOD path". */
	calls(): string[];
}

type Result =
	| { type: "succeeded"; message: unknown }
	| { type: "errored"; error: unknown }
	| { type: "canceled" | "expired" };

const CUSTOM_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export function fakeBatches(deps: {
	/** The answer to one request, or why the API would not take it. */
	answer(
		params: Record<string, unknown>,
	): { message: unknown } | { invalid: string };
	now?: () => number;
}) {
	const now = deps.now ?? Date.now;
	const batches: (FakeBatch & {
		results: { custom_id: string; result: Result }[];
		canceledAt: number | null;
		endedAt: number | null;
	})[] = [];
	const calls: string[] = [];
	let mode: "ends" | "stays" | "expires" = "ends";
	let errors = 0;
	let refusal: { status: number; echo: boolean } | undefined;
	type Batch = (typeof batches)[number];

	function end(batch: Batch, how: "succeeded" | "expired" | "canceled") {
		batch.results = batch.requests.map(({ custom_id, params }) => {
			if (how !== "succeeded") return { custom_id, result: { type: how } };
			const failed = errors > 0;
			if (failed) errors--;
			const answered = failed
				? { invalid: "Internal server error" }
				: deps.answer(params);
			const result: Result =
				"message" in answered
					? { type: "succeeded", message: answered.message }
					: {
							type: "errored",
							error: {
								type: "error",
								error: {
									type: failed ? "api_error" : "invalid_request_error",
									message: answered.invalid,
								},
							},
						};
			return { custom_id, result };
		});
		batch.status = "ended";
		batch.endedAt = now();
	}

	/** Time passes until the next look. */
	function look(batch: Batch) {
		if (batch.status === "canceling") end(batch, "canceled");
		else if (batch.status === "in_progress" && mode !== "stays")
			end(batch, mode === "expires" ? "expired" : "succeeded");
	}

	const at = (ms: number | null) =>
		ms === null ? null : new Date(ms).toISOString();
	const shown = (batch: Batch, url: string) => {
		const counts = {
			processing: 0,
			succeeded: 0,
			errored: 0,
			canceled: 0,
			expired: 0,
		};
		if (batch.status !== "ended") counts.processing = batch.requests.length;
		for (const { result } of batch.results) counts[result.type]++;
		return {
			id: batch.id,
			type: "message_batch",
			processing_status: batch.status,
			request_counts: counts,
			created_at: at(batch.createdAt),
			expires_at: at(batch.createdAt + 24 * 3600_000),
			ended_at: at(batch.endedAt),
			cancel_initiated_at: at(batch.canceledAt),
			archived_at: batch.archived ? at(now()) : null,
			results_url:
				batch.status === "ended"
					? `${url}/v1/messages/batches/${batch.id}/results`
					: null,
		};
	};

	function handle(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		body: unknown,
		url: string,
	) {
		const [path = "", query = ""] = (req.url ?? "").split("?");
		calls.push(`${req.method} ${path}`);
		const json = (status: number, value: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		const fail = (status: number, type: string, message: string) =>
			json(status, { type: "error", error: { type, message } });
		if (refusal) {
			const { status, echo } = refusal;
			refusal = undefined;
			return fail(
				status,
				status === 401 ? "authentication_error" : "api_error",
				echo ? JSON.stringify(body) : "The fake refused this call.",
			);
		}

		const [, id, action] =
			/^\/v1\/messages\/batches(?:\/([^/]+))?(?:\/(results|cancel))?$/.exec(
				path,
			) ?? [];
		if (!id && req.method === "POST") {
			const { requests } = (body ?? {}) as { requests?: unknown };
			const list = Array.isArray(requests)
				? (requests as FakeBatch["requests"])
				: [];
			const ids = new Set(list.map((r) => r?.custom_id));
			if (
				list.length === 0 ||
				ids.size !== list.length ||
				list.some((r) => !CUSTOM_ID.test(String(r?.custom_id)) || !r?.params)
			)
				return fail(400, "invalid_request_error", "requests: invalid");
			const batch: Batch = {
				id: `msgbatch_fake_${batches.length + 1}`,
				status: "in_progress",
				requests: list,
				deleted: false,
				archived: false,
				createdAt: now(),
				results: [],
				canceledAt: null,
				endedAt: null,
			};
			batches.push(batch);
			return json(200, shown(batch, url));
		}
		if (!id && req.method === "GET") {
			const params = new URLSearchParams(query);
			const limit = Number(params.get("limit") ?? 20);
			const newest = batches.filter((b) => !b.deleted).reverse();
			const after = params.get("after_id");
			const from = after ? newest.findIndex((b) => b.id === after) + 1 : 0;
			const page = newest.slice(from, from + limit);
			return json(200, {
				data: page.map((b) => shown(b, url)),
				has_more: from + limit < newest.length,
				first_id: page[0]?.id ?? null,
				last_id: page.at(-1)?.id ?? null,
			});
		}

		const batch = batches.find((b) => b.id === id && !b.deleted);
		if (!batch) return fail(404, "not_found_error", "No such batch.");
		if (req.method === "GET" && !action) {
			look(batch);
			return json(200, shown(batch, url));
		}
		if (req.method === "GET" && action === "results") {
			if (batch.status !== "ended" || batch.archived)
				return fail(404, "not_found_error", "No results.");
			res.writeHead(200, { "content-type": "application/x-jsonl" });
			return res.end(
				[...batch.results]
					.reverse()
					.map((line) => `${JSON.stringify(line)}\n`)
					.join(""),
			);
		}
		if (req.method === "POST" && action === "cancel") {
			if (batch.status === "ended")
				return fail(400, "invalid_request_error", "The batch has ended.");
			batch.status = "canceling";
			batch.canceledAt = now();
			return json(200, shown(batch, url));
		}
		if (req.method === "DELETE" && !action) {
			if (batch.status !== "ended")
				return fail(400, "invalid_request_error", "Cancel the batch first.");
			batch.deleted = true;
			return json(200, { id: batch.id, type: "message_batch_deleted" });
		}
		return fail(404, "not_found_error", "fake has no handler");
	}

	const control: FakeBatches = {
		behave(next) {
			mode = next;
		},
		error(count) {
			errors = count;
		},
		finish() {
			for (const batch of batches)
				if (batch.status === "in_progress") end(batch, "succeeded");
		},
		archive(id) {
			const batch = batches.find((b) => b.id === id);
			if (batch) batch.archived = true;
		},
		refuseNext(status, opts = {}) {
			refusal = { status, echo: opts.echo ?? false };
		},
		list: () =>
			batches.map(({ id, status, requests, deleted, archived, createdAt }) => ({
				id,
				status,
				requests,
				deleted,
				archived,
				createdAt,
			})),
		calls: () => [...calls],
	};
	return { handle, control };
}
