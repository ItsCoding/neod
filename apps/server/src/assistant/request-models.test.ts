import { createAnthropic } from "@ai-sdk/anthropic";
import { AssistantModel } from "@neo/shared";
import { generateText, tool } from "ai";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { createRunner, type RunInput } from "./runner.js";
import { thinkingOptions } from "./thinking.js";

/** One run against a `fetch` that records what is sent and answers 400, so no model is ever called. */
export async function requestOf(
	model: AssistantModel,
	extra: Partial<RunInput> = {},
) {
	const sent: { body: Record<string, unknown>; betas: string }[] = [];
	const runner = createRunner({
		apiKey: () => "sk-test",
		baseURL: "http://127.0.0.1:1/v1",
		fetch: async (_input, init) => {
			sent.push({
				body: JSON.parse(String(init?.body)),
				betas: new Headers(init?.headers).get("anthropic-beta") ?? "",
			});
			return new Response(
				JSON.stringify({
					error: { type: "invalid_request_error", message: "stop" },
				}),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		},
	});
	const handle = runner.run({
		model,
		system: "rules",
		messages: [{ role: "user", content: "go" }],
		tools: {
			host_status: tool({
				description: "status",
				inputSchema: z.object({}),
				execute: async () => "x",
			}),
		},
		abortSignal: new AbortController().signal,
		maxSteps: 3,
		maxOutputTokens: 16_000,
		onStep: () => undefined,
		onUsage: () => undefined,
		log: () => undefined,
		...extra,
	});
	await handle.outcome;
	const first = sent[0];
	if (!first) throw new Error("nothing was sent");
	return first;
}

describe.each(AssistantModel.options)("a request for %s", (model) => {
	test("has thinking on, drops the thinking an edit made unusable, and nothing the model refuses", async () => {
		const { body, betas } = await requestOf(model);
		expect(body.model).toBe(model);
		expect(body.thinking).toEqual({
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		expect(betas).toContain("thinking-binding-controls-2026-08-01");
		expect(body.output_config).toEqual({ effort: "medium" });
		expect(body.max_tokens).toBe(16_000);
		for (const refused of ["temperature", "top_p", "top_k", "fallbacks"])
			expect(body).not.toHaveProperty(refused);
		// no forced tool: the model picks
		expect([undefined, { type: "auto" }]).toContainEqual(body.tool_choice);
	});
});

// The setting is a 400 without adaptive thinking, and a 400 without its beta header: the three are never apart.
describe.each(AssistantModel.options)("thinkingOptions for %s", (model) => {
	test.each(["low", "medium", "high", "xhigh", "max"] as const)(
		"at %s effort: adaptive thinking, the setting and its header together",
		async (effort) => {
			const sent: { body: Record<string, unknown>; betas: string }[] = [];
			const provider = createAnthropic({
				apiKey: "sk-test",
				baseURL: "http://127.0.0.1:1/v1",
				fetch: async (_input, init) => {
					sent.push({
						body: JSON.parse(String(init?.body)),
						betas: new Headers(init?.headers).get("anthropic-beta") ?? "",
					});
					return new Response("{}", { status: 400 });
				},
			});
			await generateText({
				model: provider(model),
				prompt: "go",
				maxRetries: 0,
				providerOptions: { anthropic: thinkingOptions(effort) },
			}).catch(() => undefined);
			expect(sent).toHaveLength(1);
			expect(sent[0]?.body.thinking).toEqual({
				type: "adaptive",
				block_binding: { prefix_mismatch_behavior: "drop_block" },
			});
			expect(sent[0]?.body.output_config).toEqual({ effort });
			expect(sent[0]?.betas.split(",")).toContain(
				"thinking-binding-controls-2026-08-01",
			);
		},
	);
});

/** A streamed answer of one text block; `start` goes into the message of `message_start`. */
function streamed(start: Record<string, unknown>, stop: string) {
	const events: [string, Record<string, unknown>][] = [
		[
			"message_start",
			{
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude-sonnet-5-6",
					content: [],
					stop_reason: null,
					usage: { input_tokens: 1, output_tokens: 1 },
					...start,
				},
			},
		],
		[
			"content_block_start",
			{ index: 0, content_block: { type: "text", text: "" } },
		],
		[
			"content_block_delta",
			{ index: 0, delta: { type: "text_delta", text: "ok" } },
		],
		["content_block_stop", { index: 0 }],
		[
			"message_delta",
			{ delta: { stop_reason: stop }, usage: { output_tokens: 2 } },
		],
		["message_stop", {}],
	];
	const body = events
		.map(
			([type, data]) =>
				`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
		)
		.join("");
	return new Response(body, {
		headers: { "content-type": "text/event-stream" },
	});
}

/** The log of one run against an answer whose `message_start` carries `start`. */
async function logOf(start: Record<string, unknown>) {
	const lines: [string, Record<string, unknown>, string?][] = [];
	const runner = createRunner({
		apiKey: () => "sk-test",
		baseURL: "http://127.0.0.1:1/v1",
		fetch: async () => streamed(start, "end_turn"),
	});
	const handle = runner.run({
		model: "claude-sonnet-5-6",
		system: "rules",
		messages: [{ role: "user", content: "go" }],
		tools: {},
		abortSignal: new AbortController().signal,
		maxSteps: 3,
		onStep: () => undefined,
		onUsage: () => undefined,
		log: (message, detail, level) => lines.push([message, detail ?? {}, level]),
	});
	await expect(handle.outcome).resolves.toMatchObject({ status: "complete" });
	return lines;
}

const LEFT_OUT = "thinking left out of this request";
const dropped = (reason: string, at: number) => ({
	type: "thinking_dropped",
	path: `messages.${at}.content.0`,
	reason,
});

describe("the log of each request says how much thinking the API left out, never what", () => {
	test("counts by reason, and ignores what it does not know", async () => {
		const lines = await logOf({
			input_transformations: [
				dropped("prefix_binding_mismatch", 1),
				dropped("prefix_binding_mismatch", 3),
				dropped("model_binding_mismatch", 5),
				dropped("something new, with text of its own", 7),
				{
					type: "thinking_mismatch_allowed",
					path: "messages.9.content.0",
					reason: "prefix_binding_mismatch",
				},
			],
		});
		expect(lines).toEqual([
			[
				LEFT_OUT,
				{
					prefix_binding_mismatch: 2,
					model_binding_mismatch: 1,
					organization_binding_mismatch: 0,
				},
				"info",
			],
		]);
	});

	test("says nought when the API left nothing out", async () => {
		expect(await logOf({ input_transformations: [] })).toEqual([
			[
				LEFT_OUT,
				{
					prefix_binding_mismatch: 0,
					model_binding_mismatch: 0,
					organization_binding_mismatch: 0,
				},
				"info",
			],
		]);
	});

	test("says nothing when the API did not report, so that no nought is made up", async () => {
		expect(await logOf({})).toEqual([]);
	});
});

describe("the web tools", () => {
	const web = { offer: () => ({ search: 5, fetch: 5 }) };
	const types = (body: Record<string, unknown>) =>
		(body.tools as { type?: string }[]).map((t) => t.type).filter(Boolean);

	test.each(["claude-sonnet-5-6", "claude-opus-5-6"] as const)(
		"are the filtering pair for %s",
		async (model) => {
			const { body } = await requestOf(model, { web });
			expect(types(body)).toEqual([
				"web_search_20260209",
				"web_fetch_20260209",
			]);
		},
	);

	test("are the basic pair for Haiku", async () => {
		const { body } = await requestOf("claude-haiku-5-5", { web });
		expect(types(body)).toEqual(["web_search_20250305", "web_fetch_20250910"]);
	});
});
