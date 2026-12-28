import http from "node:http";
import type { AddressInfo } from "node:net";
import { type FakeBatches, fakeBatches } from "./batches.js";
import {
	type AppliedEdit,
	applyContextManagement,
	asBlocks,
	COMPUTER_TOOLSET_NAME,
	countBreakpoints,
	History,
	invalidContextManagement,
	invalidPicture,
	invalidServerTools,
	invalidToolset,
	MAX_CACHE_BREAKPOINTS,
	PromptCache,
	type RequestBody,
	unansweredToolUse,
} from "./rules.js";

// A fake of the Anthropic Messages API for tests. It answers from a script, records
// every request, and refuses what the real API refuses: a rewritten history, more than four cache markers, a forced tool choice,
// a tool_result without its tool_use, a picture over the model's limits, a malformed `context_management`. It also does what the API
// does with a valid `context_management`: clears old tool results before the model reads the prompt (see rules.ts). In-process
// only; no network beyond the loopback.

/**
 * A citation on text that came from a web tool, as the API sends it: `web_search_result_location` (a page a search found), or, for a
 * page the answer read with `web_fetch`, a `char_location` that names the document by its index (`documentIndex`) and its title.
 */
export type FakeCitation =
	| {
			url: string;
			title: string;
			cited_text?: string;
	  }
	| {
			documentIndex: number;
			documentTitle?: string;
			cited_text?: string;
	  };

export type FakeBlock =
	| { type: "text"; text: string; citations?: FakeCitation[] }
	/**
	 * A server tool call (`web_search` or `web_fetch`): the API runs it itself and sends the call and its result in the same
	 * message. The result block that follows belongs to the nearest call before it.
	 */
	| {
			type: "server_tool_use";
			name: "web_search" | "web_fetch";
			input: Record<string, unknown>;
	  }
	| {
			type: "web_search_tool_result";
			results: { url: string; title: string }[];
			/** The API's error of a call it could not make (`max_uses_exceeded`, `too_many_requests`, ...): the result is this error object. */
			error?: string;
	  }
	| {
			type: "web_fetch_tool_result";
			url: string;
			text: string;
			/** The title of the fetched document (the API sends null when the page has none). */
			title?: string;
			/** The API's error of a fetch it could not make (`url_not_accessible`, `max_uses_exceeded`, ...). */
			error?: string;
	  }
	| {
			type: "tool_use";
			name: string;
			/** Set on a member call of a toolset: the API's `toolset_name` ("computer" for the computer toolset). */
			toolset_name?: string;
			input: Record<string, unknown>;
	  }
	| { type: "thinking"; thinking: string };

/**
 * A model turn that calls one member of the computer toolset (`computer_toolset_20260801`), as the API returns it: the block is
 * named after the action and says which toolset it belongs to, and its input has no `action`. `@ai-sdk/anthropic` turns it into
 * a call of its `computer` tool with `action` in the input. Example: `computerCall("left_click", { coordinate: [10, 20] })`.
 */
export function computerCall(
	action: string,
	input: Record<string, unknown> = {},
): FakeBlock {
	return {
		type: "tool_use",
		name: action,
		toolset_name: COMPUTER_TOOLSET_NAME,
		input,
	};
}

export type FakeUsage = {
	input_tokens: number;
	cache_creation_input_tokens: number;
	cache_read_input_tokens: number;
	output_tokens: number;
	/** Counted from the content when left out. */
	server_tool_use?: {
		web_search_requests?: number;
		web_fetch_requests?: number;
	};
};
export type FakeTurn = {
	content: FakeBlock[];
	usage?: Partial<FakeUsage>;
	delayMs?: number;
	/** A streamed answer ends with this error event after its content, as the API does when a call fails midway. */
	errorAfterContent?: { type: string; message: string };
	/**
	 * The stop reason the answer reports: `max_tokens` as the API does when a call reaches its output limit, `refusal` when the
	 * model declines (Opus and Sonnet 5.6 can). Default: end_turn or tool_use.
	 */
	stopReason?:
		| "max_tokens"
		| "refusal"
		| "pause_turn"
		| "schema_enforcement_failed"
		| "model_context_window_exceeded";
};
/** `headers` has lower-case names, as Node gives them; a value is a string, or an array when the name came more than once. */
export interface RecordedRequest {
	path: string;
	headers: http.IncomingHttpHeaders;
	body: RequestBody & { stream?: boolean; max_tokens?: number };
	/**
	 * What the model reads: `body` with the old tool results cleared as its `context_management` asks (the same as `body` when it
	 * has none). Set once the request has passed the checks.
	 */
	seen?: RequestBody;
	/** The edits the clearing applied (empty when none fired); undefined when the request has no `context_management`. */
	appliedEdits?: AppliedEdit[];
	closedEarly: boolean;
}
export interface FakeRefusal {
	/** 400: the API will not take this request, and says why in `message`. */
	status: 400 | 429 | 500 | 529;
	retryAfterSeconds?: number;
	message?: string;
}
export interface FakeAnthropic {
	url: string;
	port: number;
	/**
	 * Replaces the queue of answers. With `match`, the turns are a queue of their own, used only for requests whose body
	 * contains that text, and before the plain queue.
	 */
	script(turns: FakeTurn[], opts?: { match?: string }): void;
	/** The next `count` calls to `/v1/messages` get this refusal instead of an answer (a JSON error, even when streamed). */
	refuseNext(count: number, refusal: FakeRefusal): void;
	/** The next scripted answer (one per call) is not sent until `release()`. `close()` releases every hold. */
	holdNext(): { release(): void };
	requests(): RecordedRequest[];
	unhandled(): string[];
	/** The requests the fake refused for rewriting history. */
	violations(): string[];
	/** The Message Batches endpoints (`batches.ts`). Their requests are not in `requests()`. */
	batches: FakeBatches;
	close(): Promise<void>;
}

const DEFAULT_TURN: FakeTurn = { content: [{ type: "text", text: "ok" }] };

type Message = ReturnType<typeof toMessage>;

/** `host` is where the fake listens (default 127.0.0.1). */
export async function startFakeAnthropic(
	port = 0,
	opts: { strictHistory?: boolean; expectKey?: string; host?: string } = {},
): Promise<FakeAnthropic> {
	let queue: FakeTurn[] = [];
	const matched = new Map<string, FakeTurn[]>();
	const script = (turns: FakeTurn[], scriptOpts: { match?: string } = {}) => {
		if (scriptOpts.match) {
			matched.set(scriptOpts.match, [...turns]);
			return;
		}
		queue = [...turns];
	};
	let counter = 0;
	// The last server tool call: the answer after a pause brings its result without the call.
	const paused = { call: "" };
	const recorded: RecordedRequest[] = [];
	const missing: string[] = [];
	const cache = new PromptCache();
	const history = new History();
	const broken: string[] = [];
	const refusals: FakeRefusal[] = [];
	// One gate per hold, in the order the holds were armed; `openHolds` has the release of every hold not yet released.
	const armedHolds: Promise<void>[] = [];
	const openHolds = new Set<() => void>();
	const holdNext = () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		openHolds.add(release);
		armedHolds.push(gate);
		return {
			release: () => {
				openHolds.delete(release);
				release();
			},
		};
	};
	const releaseAll = () => {
		for (const release of openHolds) release();
		openHolds.clear();
	};

	/** One request of a batch: answered from the same scripts as a single call. */
	const batches = fakeBatches({
		answer(params) {
			const request = params as unknown as RecordedRequest["body"];
			const invalid =
				validate(request) ??
				(request.stream ? "stream: not supported in a batch" : undefined);
			if (invalid) return { invalid };
			const text = JSON.stringify(request);
			const own = [...matched].find(
				([match, turns]) => turns.length > 0 && text.includes(match),
			)?.[1];
			const turn = own?.shift() ?? queue.shift() ?? DEFAULT_TURN;
			const usage: FakeUsage = {
				...cache.usage(request),
				output_tokens: 5,
				...turn.usage,
			};
			return {
				message: toMessage(
					turn,
					String(request.model),
					++counter,
					usage,
					(thinking) => history.signature(request, thinking),
					undefined,
					paused,
				),
			};
		},
	});

	const server = http.createServer(async (req, res) => {
		const path = (req.url ?? "").split("?")[0] ?? "";
		const json = (
			status: number,
			value: unknown,
			headers: Record<string, string> = {},
		) => {
			res.writeHead(status, { ...headers, "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		const fail = (status: number, type: string, message: string) =>
			json(status, { type: "error", error: { type, message } });
		let body: RecordedRequest["body"] | undefined;
		if (req.method === "POST") {
			try {
				body = await readJson(req);
			} catch {
				return fail(
					400,
					"invalid_request_error",
					"The request body is not valid JSON.",
				);
			}
		}

		// Not recorded in requests(): the count is not a model call.
		if (req.method === "POST" && path === "/v1/messages/count_tokens") {
			return json(200, { input_tokens: 10 });
		}

		if (path.startsWith("/v1/messages/batches")) {
			const apiKey = req.headers["x-api-key"];
			if (
				!apiKey ||
				(opts.expectKey !== undefined && apiKey !== opts.expectKey)
			)
				return fail(401, "authentication_error", "invalid x-api-key");
			return batches.handle(req, res, body, `http://${req.headers.host}`);
		}

		if (req.method === "POST" && path === "/v1/messages" && body) {
			const request = body;
			const entry: RecordedRequest = {
				path,
				headers: req.headers,
				body: request,
				closedEarly: false,
			};
			recorded.push(entry);
			res.on("close", () => {
				if (!res.writableEnded) entry.closedEarly = true;
			});
			if (!req.headers["x-api-key"] && !req.headers.authorization) {
				return fail(
					401,
					"authentication_error",
					"x-api-key header is required",
				);
			}
			const apiKey = req.headers["x-api-key"];
			if (
				opts.expectKey !== undefined &&
				apiKey !== undefined &&
				apiKey !== opts.expectKey
			) {
				return fail(401, "authentication_error", "invalid x-api-key");
			}
			const invalid = validate(request);
			if (invalid) return fail(400, "invalid_request_error", invalid);
			const managementProblem = invalidContextManagement(
				request,
				req.headers["anthropic-beta"],
			);
			if (managementProblem)
				return fail(400, "invalid_request_error", managementProblem);
			const picture = invalidPicture(request);
			if (picture) return fail(400, "invalid_request_error", picture);
			const serverTools = invalidServerTools(request);
			if (serverTools) return fail(400, "invalid_request_error", serverTools);
			const toolset = invalidToolset(request);
			if (toolset) return fail(400, "invalid_request_error", toolset);
			const unanswered = unansweredToolUse(request);
			if (unanswered) {
				broken.push(unanswered);
				return fail(400, "invalid_request_error", unanswered);
			}
			const choice = (request as { tool_choice?: { type?: string } })
				.tool_choice?.type;
			if (choice === "any" || choice === "tool") {
				return fail(
					400,
					"invalid_request_error",
					'tool_choice: type "tool" and "any" are not supported for this model.',
				);
			}
			if (countBreakpoints(request) > MAX_CACHE_BREAKPOINTS) {
				return fail(
					400,
					"invalid_request_error",
					`A maximum of ${MAX_CACHE_BREAKPOINTS} blocks with cache_control may be provided.`,
				);
			}
			if (opts.strictHistory !== false) {
				const rewritten = history.check(request);
				if (rewritten) {
					broken.push(rewritten);
					return fail(400, "invalid_request_error", rewritten);
				}
			}
			// After every check of the request, so a refused call is a valid one that the fake would have answered.
			const refusal = refusals.shift();
			if (refusal) {
				const headers: Record<string, string> =
					refusal.retryAfterSeconds === undefined
						? {}
						: { "retry-after": String(refusal.retryAfterSeconds) };
				const type =
					refusal.status === 429
						? "rate_limit_error"
						: refusal.status === 400
							? "invalid_request_error"
							: "api_error";
				return json(
					refusal.status,
					{
						type: "error",
						error: {
							type,
							message: refusal.message ?? "The fake refused this call.",
						},
					},
					headers,
				);
			}
			const text = JSON.stringify(request);
			const own = [...matched].find(
				([match, turns]) => turns.length > 0 && text.includes(match),
			)?.[1];
			const turn = own?.shift() ?? queue.shift() ?? DEFAULT_TURN;
			// The history was checked as the client sent it; the cache and the usage are figured on what the model reads.
			const edited = applyContextManagement(request);
			entry.seen = edited.body;
			entry.appliedEdits = edited.applied;
			const serverCalls = (name: string) =>
				turn.content.filter(
					(b) => b.type === "server_tool_use" && b.name === name,
				).length;
			const searches = serverCalls("web_search");
			const fetches = serverCalls("web_fetch");
			const usage: FakeUsage = {
				...cache.usage(edited.body),
				output_tokens: 5,
				...(searches + fetches > 0 && {
					server_tool_use: {
						web_search_requests: searches,
						web_fetch_requests: fetches,
					},
				}),
				...turn.usage,
			};
			const message = toMessage(
				turn,
				String(request.model),
				++counter,
				usage,
				(thinking) => history.signature(request, thinking),
				edited.applied,
				paused,
			);
			history.remember(request, message.content, () => entry.closedEarly);
			const held = armedHolds.shift();
			if (held) await held;
			return request.stream
				? sendStream(res, message, turn.delayMs ?? 0, turn.errorAfterContent)
				: json(200, message);
		}

		missing.push(`${req.method} ${path}`);
		json(404, {
			type: "error",
			error: {
				type: "not_found_error",
				message: `fake has no handler for ${path}`,
			},
		});
	});

	await new Promise<void>((resolve) =>
		server.listen(port, opts.host ?? "127.0.0.1", resolve),
	);
	const actual = (server.address() as AddressInfo).port;

	return {
		url: `http://127.0.0.1:${actual}`,
		port: actual,
		script,
		refuseNext: (count, refusal) => {
			for (let i = 0; i < count; i++) refusals.push(refusal);
		},
		holdNext,
		requests: () => [...recorded],
		unhandled: () => [...missing],
		violations: () => [...broken],
		batches: batches.control,
		close: () =>
			new Promise((resolve) => {
				releaseAll();
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

async function readJson(req: http.IncomingMessage) {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const text = Buffer.concat(chunks).toString("utf8");
	return text ? JSON.parse(text) : undefined;
}

/** The checks the real API makes that a test is likely to trip over. Returns a message or undefined. */
function validate(
	body: RequestBody & { max_tokens?: number },
): string | undefined {
	if (typeof body.model !== "string" || body.model === "")
		return "model: Field required (a non-empty string)";
	if (!Number.isInteger(body.max_tokens) || Number(body.max_tokens) < 1)
		return "max_tokens: Field required (a positive integer)";
	if (!Array.isArray(body.messages) || body.messages.length === 0)
		return "messages: Field required (a non-empty array)";
	// A system message in messages sits after a user message, and is last or followed by an assistant turn.
	for (const [i, message] of body.messages.entries()) {
		if (message.role !== "system") continue;
		if (i === 0)
			return "messages.0: a system message cannot be first; use the top-level system";
		if (body.messages[i - 1]?.role !== "user")
			return `messages.${i}: a system message must follow a user message`;
		if (
			i < body.messages.length - 1 &&
			body.messages[i + 1]?.role !== "assistant"
		) {
			return `messages.${i}: a system message must be last or be followed by an assistant turn`;
		}
	}
	const seen = new Set<string>();
	for (const message of body.messages) {
		for (const block of asBlocks(message.content)) {
			if (message.role === "assistant" && block.type === "tool_use")
				seen.add(String(block.id));
			if (
				message.role === "user" &&
				block.type === "tool_result" &&
				!seen.has(String(block.tool_use_id))
			) {
				return `messages: tool_result block references tool_use_id "${String(block.tool_use_id)}" with no matching tool_use in an earlier assistant message`;
			}
		}
	}
	return undefined;
}

type WireCitation =
	| {
			type: "web_search_result_location";
			url: string;
			title: string;
			encrypted_index: string;
			cited_text: string;
	  }
	| {
			type: "char_location";
			document_index: number;
			document_title: string | null;
			cited_text: string;
			start_char_index: number;
			end_char_index: number;
	  };
/** A content block as the API sends it. */
type WireBlock =
	| { type: "text"; text: string; citations?: WireCitation[] }
	| {
			type: "tool_use";
			id: string;
			name: string;
			toolset_name?: string;
			input: Record<string, unknown>;
	  }
	| { type: "thinking"; thinking: string; signature: string }
	| {
			type: "server_tool_use";
			id: string;
			name: string;
			input: Record<string, unknown>;
	  }
	| {
			type: "web_search_tool_result";
			tool_use_id: string;
			content: Record<string, unknown>[] | Record<string, unknown>;
	  }
	| {
			type: "web_fetch_tool_result";
			tool_use_id: string;
			content: Record<string, unknown>;
	  };

function toMessage(
	turn: FakeTurn,
	model: string,
	n: number,
	usage: FakeUsage,
	sign: (thinking: string) => string,
	appliedEdits: AppliedEdit[] | undefined,
	paused: { call: string },
) {
	let serverCall = paused.call;
	const content = turn.content.map((block, i): WireBlock => {
		if (block.type === "tool_use")
			return {
				type: "tool_use" as const,
				id: `toolu_fake_${n}_${i}`,
				name: block.name,
				...(block.toolset_name !== undefined && {
					toolset_name: block.toolset_name,
				}),
				input: block.input,
			};
		if (block.type === "thinking")
			return {
				type: "thinking" as const,
				thinking: block.thinking,
				signature: sign(block.thinking),
			};
		if (block.type === "server_tool_use") {
			serverCall = `srvtoolu_fake_${n}_${i}`;
			paused.call = serverCall;
			return {
				type: "server_tool_use",
				id: serverCall,
				name: block.name,
				input: block.input,
			};
		}
		if (block.type === "web_search_tool_result" && block.error !== undefined)
			return {
				type: "web_search_tool_result",
				tool_use_id: serverCall,
				content: {
					type: "web_search_tool_result_error",
					error_code: block.error,
				},
			};
		if (block.type === "web_fetch_tool_result" && block.error !== undefined)
			return {
				type: "web_fetch_tool_result",
				tool_use_id: serverCall,
				content: {
					type: "web_fetch_tool_result_error",
					error_code: block.error,
				},
			};
		if (block.type === "web_search_tool_result")
			return {
				type: "web_search_tool_result",
				tool_use_id: serverCall,
				content: block.results.map((r) => ({
					type: "web_search_result",
					url: r.url,
					title: r.title,
					encrypted_content: "enc-fake",
					page_age: null,
				})),
			};
		if (block.type === "web_fetch_tool_result")
			return {
				type: "web_fetch_tool_result",
				tool_use_id: serverCall,
				content: {
					type: "web_fetch_result",
					url: block.url,
					content: {
						type: "document",
						title: block.title ?? null,
						source: {
							type: "text",
							media_type: "text/plain",
							data: block.text,
						},
					},
					retrieved_at: "2026-11-22T00:00:00Z",
				},
			};
		if (block.citations && block.citations.length > 0)
			return {
				type: "text",
				text: block.text,
				citations: block.citations.map((c): WireCitation => {
					if ("documentIndex" in c)
						return {
							type: "char_location",
							document_index: c.documentIndex,
							document_title: c.documentTitle ?? null,
							cited_text: c.cited_text ?? "",
							start_char_index: 0,
							end_char_index: (c.cited_text ?? "").length,
						};
					return {
						type: "web_search_result_location",
						url: c.url,
						title: c.title,
						encrypted_index: "idx-fake",
						cited_text: c.cited_text ?? "",
					};
				}),
			};
		return { type: "text", text: block.text };
	});
	const usesTool = content.some((b) => b.type === "tool_use");
	return {
		id: `msg_fake_${n}`,
		type: "message",
		role: "assistant",
		model,
		content,
		stop_reason: turn.stopReason ?? (usesTool ? "tool_use" : "end_turn"),
		stop_sequence: null,
		usage,
		// Only when the request asked for context management, as the API does.
		...(appliedEdits && {
			context_management: { applied_edits: appliedEdits },
		}),
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendStream(
	res: http.ServerResponse,
	message: Message,
	delayMs: number,
	error: { type: string; message: string } | undefined,
) {
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	const send = async (event: string, data: unknown) => {
		if (res.destroyed) return;
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		if (delayMs > 0) await sleep(delayMs);
	};
	const delta = (index: number, value: Record<string, unknown>) =>
		send("content_block_delta", {
			type: "content_block_delta",
			index,
			delta: value,
		});

	// What was cleared is reported by the closing message_delta, not by message_start.
	const { context_management: contextManagement, ...started } = message;
	await send("message_start", {
		type: "message_start",
		message: {
			...started,
			content: [],
			stop_reason: null,
			usage: { ...message.usage, output_tokens: 0 },
		},
	});
	for (const [index, block] of message.content.entries()) {
		if (block.type === "text") {
			await send("content_block_start", {
				type: "content_block_start",
				index,
				content_block: { type: "text", text: "" },
			});
			// With a delay the text arrives a few characters at a time, so a test can stop it halfway.
			const pieces: string[] =
				delayMs > 0 ? (block.text.match(/[\s\S]{1,8}/g) ?? []) : [block.text];
			for (const piece of pieces)
				await delta(index, { type: "text_delta", text: piece });
			for (const citation of block.citations ?? [])
				await delta(index, { type: "citations_delta", citation });
		} else if (
			block.type === "web_search_tool_result" ||
			block.type === "web_fetch_tool_result"
		) {
			// A server tool's result arrives whole in the start event.
			await send("content_block_start", {
				type: "content_block_start",
				index,
				content_block: block,
			});
		} else if (block.type === "thinking") {
			await send("content_block_start", {
				type: "content_block_start",
				index,
				content_block: { type: "thinking", thinking: "", signature: "" },
			});
			await delta(index, { type: "thinking_delta", thinking: block.thinking });
			await delta(index, {
				type: "signature_delta",
				signature: block.signature,
			});
		} else {
			await send("content_block_start", {
				type: "content_block_start",
				index,
				content_block: {
					type:
						block.type === "server_tool_use" ? "server_tool_use" : "tool_use",
					id: block.id,
					name: block.name,
					...("toolset_name" in block && {
						toolset_name: block.toolset_name,
					}),
					input: {},
				},
			});
			await delta(index, {
				type: "input_json_delta",
				partial_json: JSON.stringify(block.input),
			});
		}
		await send("content_block_stop", { type: "content_block_stop", index });
	}
	if (error) {
		await send("error", { type: "error", error });
		res.end();
		return;
	}
	await send("message_delta", {
		type: "message_delta",
		delta: { stop_reason: message.stop_reason, stop_sequence: null },
		usage: {
			output_tokens: message.usage.output_tokens,
			...(message.usage.server_tool_use && {
				server_tool_use: message.usage.server_tool_use,
			}),
		},
		...(contextManagement && { context_management: contextManagement }),
	});
	await send("message_stop", { type: "message_stop" });
	res.end();
}
