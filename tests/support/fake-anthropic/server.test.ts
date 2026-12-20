import { afterEach, describe, expect, test } from "vitest";
import { testPng } from "../png.js";
import { picturesOf, visualTokens } from "./rules.js";
import {
	computerCall,
	type FakeAnthropic,
	startFakeAnthropic,
} from "./server.js";

let fake: FakeAnthropic | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

type Body = Record<string, unknown>;
async function post(
	url: string,
	body: Body,
	key: string | undefined = "k",
	headers: Record<string, string> = {},
) {
	const response = await fetch(`${url}/v1/messages`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-api-key": key,
			...headers,
		},
		body: JSON.stringify({
			model: "claude-sonnet-5-5",
			max_tokens: 100,
			...body,
		}),
	});
	return { status: response.status, json: (await response.json()) as Body };
}
const user = (text: string) => ({ role: "user", content: text });
/** The request tool of the computer toolset (it has a type and no name). */
const toolset = { type: "computer_toolset_20260801" };
const image = (png: Buffer, mediaType = "image/png") => ({
	type: "image",
	source: {
		type: "base64",
		media_type: mediaType,
		data: png.toString("base64"),
	},
});
const toolTurn = (id: string, ...content: unknown[]) => [
	user("go"),
	{
		role: "assistant",
		content: [
			{
				type: "tool_use",
				id,
				name: "computer",
				input: { action: "screenshot" },
			},
		],
	},
	{
		role: "user",
		content: [{ type: "tool_result", tool_use_id: id, content }],
	},
];

describe("fake Anthropic", () => {
	test("answers from the script and records the request", async () => {
		fake = await startFakeAnthropic();
		fake.script([{ content: [{ type: "text", text: "hello" }] }]);
		const { status, json } = await post(fake.url, { messages: [user("hi")] });
		expect(status).toBe(200);
		expect(json.content).toEqual([{ type: "text", text: "hello" }]);
		expect(fake.requests()).toHaveLength(1);
	});

	test("scripts a computer tool_use block and answers it with a tool_use id", async () => {
		fake = await startFakeAnthropic();
		fake.script([
			{ content: [computerCall("left_click", { coordinate: [10, 20] })] },
		]);
		const { json } = await post(fake.url, { messages: [user("hi")] });
		expect(json.stop_reason).toBe("tool_use");
		// The real toolset's shape: the member is the name, the toolset says which tool it belongs to, and there is no `action`.
		expect(json.content).toEqual([
			{
				type: "tool_use",
				id: expect.any(String),
				name: "left_click",
				toolset_name: "computer",
				input: { coordinate: [10, 20] },
			},
		]);
	});

	test("the computer toolset rules: a member call needs the toolset in the request, and its result carries the toolset name", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const turn = (toolsetName?: string) => [
			user("go"),
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "t1",
						name: "screenshot",
						toolset_name: "computer",
						input: {},
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "t1",
						...(toolsetName && { toolset_name: toolsetName }),
						content: "ok",
					},
				],
			},
		];
		const status = async (tools: unknown[], toolsetName?: string) =>
			(await post(fake?.url ?? "", { tools, messages: turn(toolsetName) }))
				.status;
		expect(await status([toolset], "computer")).toBe(200);
		// The toolset is missing from the request, or the result forgot the name.
		expect(await status([], "computer")).toBe(400);
		expect(await status([toolset])).toBe(400);
	});

	test("a streamed member call reaches the client with its toolset name", async () => {
		fake = await startFakeAnthropic();
		fake.script([{ content: [computerCall("key", { text: "Return" })] }]);
		const response = await fetch(`${fake.url}/v1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": "k" },
			body: JSON.stringify({
				model: "claude-sonnet-5-5",
				max_tokens: 100,
				stream: true,
				messages: [user("go")],
			}),
		});
		const text = await response.text();
		expect(text).toContain('"name":"key","toolset_name":"computer"');
	});

	test("refuses a request with an expected-key mismatch", async () => {
		fake = await startFakeAnthropic(0, { expectKey: "right" });
		expect(
			(await post(fake.url, { messages: [user("hi")] }, "wrong")).status,
		).toBe(401);
		expect(
			(await post(fake.url, { messages: [user("hi")] }, "right")).status,
		).toBe(200);
	});

	test("refuses more than four cache markers", async () => {
		fake = await startFakeAnthropic();
		const marked = (text: string) => ({
			type: "text",
			text,
			cache_control: { type: "ephemeral" },
		});
		const { status } = await post(fake.url, {
			system: [marked("a"), marked("b"), marked("c")],
			messages: [{ role: "user", content: [marked("d"), marked("e")] }],
		});
		expect(status).toBe(400);
	});

	test("refuses a rewritten history and records the violation", async () => {
		fake = await startFakeAnthropic();
		fake.script([{ content: [{ type: "text", text: "first" }] }]);
		await post(fake.url, { messages: [user("hi")] });
		const { status } = await post(fake.url, {
			messages: [
				user("hi"),
				{ role: "assistant", content: "changed" },
				user("more"),
			],
		});
		expect(status).toBe(400);
		expect(fake.violations()).toHaveLength(1);
	});

	test("takes a picture in a tool result and sizes it by the model's rule, not by its bytes", async () => {
		// The history here is hand-written, not an answer of the fake, so the history rule would refuse it.
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const png = testPng(560, 280);
		const { status, json } = await post(fake.url, {
			messages: toolTurn("t1", image(png)),
		});
		expect(status).toBe(200);
		expect(visualTokens({ width: 560, height: 280 })).toBe(200);
		expect(json.usage).toMatchObject({ input_tokens: expect.any(Number) });
		const pictures = picturesOf(fake.requests()[0]?.body ?? { messages: [] });
		expect(pictures).toHaveLength(1);
		expect(pictures[0]).toMatchObject({ message: 2, inToolResult: true });
	});

	test("refuses a picture over the long edge, over the visual tokens, undecodable or of an unknown type", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const refused = async (block: unknown) =>
			(await post(fake?.url ?? "", { messages: toolTurn("t1", block) })).status;
		expect(await refused(image(testPng(2600, 8)))).toBe(400);
		// 2000 x 2000 is 72 x 72 = 5184 visual tokens.
		expect(await refused(image(testPng(2000, 2000)))).toBe(400);
		expect(await refused(image(Buffer.from("not a png")))).toBe(400);
		expect(await refused(image(testPng(10, 10), "image/bmp"))).toBe(400);
		expect(await refused(image(testPng(1280, 720)))).toBe(200);
	});

	test("a client that swaps an older screenshot for text, however it words it, has rewritten history (the API clears them itself)", async () => {
		fake = await startFakeAnthropic();
		const system = [{ type: "text", text: "rules" }];
		const tools = [toolset];
		const first = [user("go")];
		fake.script([
			{ content: [computerCall("screenshot")] },
			{ content: [computerCall("screenshot")] },
			{ content: [{ type: "text", text: "done" }] },
		]);
		const one = await post(fake.url, { system, tools, messages: first });
		const id1 = String((one.json.content as { id: string }[])[0]?.id);
		const turn1 = one.json.content as unknown[];
		const withPicture = [
			...first,
			{ role: "assistant", content: turn1 },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: id1,
						toolset_name: "computer",
						content: [{ type: "text", text: "r" }, image(testPng(8, 8))],
					},
				],
			},
		];
		const two = await post(fake.url, { system, tools, messages: withPicture });
		expect(two.status).toBe(200);
		const id2 = String((two.json.content as { id: string }[])[0]?.id);
		const afterSecond = (picture: unknown) => [
			...first,
			{ role: "assistant", content: turn1 },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: id1,
						toolset_name: "computer",
						content: [{ type: "text", text: "r" }, picture],
					},
				],
			},
			{ role: "assistant", content: two.json.content },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: id2,
						toolset_name: "computer",
						content: "ok",
					},
				],
			},
		];
		for (const replacement of ["[screenshot omitted]", "something else"]) {
			const refused = await post(fake.url, {
				system,
				tools,
				messages: afterSecond({ type: "text", text: replacement }),
			});
			expect(refused.status).toBe(400);
			expect(JSON.stringify(refused.json)).toContain("append-only");
		}
		// The same history, with the picture still in it, is accepted.
		expect(
			(
				await post(fake.url, {
					system,
					tools,
					messages: afterSecond(image(testPng(8, 8))),
				})
			).status,
		).toBe(200);
	});

	test("a refusal answers a JSON error and does not use up a scripted turn", async () => {
		fake = await startFakeAnthropic();
		fake.script([{ content: [{ type: "text", text: "after" }] }]);
		fake.refuseNext(1, { status: 429, retryAfterSeconds: 1 });
		expect((await post(fake.url, { messages: [user("hi")] })).status).toBe(429);
		const { json } = await post(fake.url, { messages: [user("hi")] });
		expect(json.content).toEqual([{ type: "text", text: "after" }]);
	});
});

describe("fake Anthropic: context management (server-side tool result clearing)", () => {
	const BETA = { "anthropic-beta": "context-management-2025-06-27" };
	const clearEdit = (extra: Record<string, unknown> = {}) => ({
		type: "clear_tool_uses_20250919",
		trigger: { type: "tool_uses", value: 3 },
		keep: { type: "tool_uses", value: 3 },
		...extra,
	});
	const managed = (edit: unknown = clearEdit()) => ({
		context_management: { edits: [edit] },
	});
	/** `n` tool turns, each calling `name(i)` and answered with a text and a picture (or the given content). */
	const turns = (
		n: number,
		name: (i: number) => string = () => "computer",
		content?: (i: number) => unknown[],
	) => [
		user("go"),
		...Array.from({ length: n }, (_, k) => {
			const i = k + 1;
			return [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: `t${i}`,
							name: name(i),
							input: { n: i },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: `t${i}`,
							content: content?.(i) ?? [
								{ type: "text", text: `result ${i}` },
								image(testPng(560, 280, i)),
							],
						},
					],
				},
			];
		}).flat(),
	];
	const resultTexts = (messages: { content: unknown }[]) =>
		messages.flatMap((message) =>
			Array.isArray(message.content)
				? (message.content as { type: string; content?: unknown[] }[])
						.filter((block) => block.type === "tool_result")
						.map((block) =>
							JSON.stringify(block.content).replace(/"data":"[^"]*"/g, ""),
						)
				: [],
		);

	test("is refused without the beta header, and with a field the API does not know", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const body = { messages: turns(1), ...managed() };
		const refused = await post(fake.url, body);
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.json)).toContain("context_management");
		expect((await post(fake.url, body, "k", BETA)).status).toBe(200);
		// The header may carry other betas too.
		expect(
			(
				await post(fake.url, body, "k", {
					"anthropic-beta": "foo-2025-01-01,context-management-2025-06-27",
				})
			).status,
		).toBe(200);
	});

	test.each([
		["an unknown edit type", { type: "clear_everything" }],
		[
			"camelCase option names (what the SDK takes, not the API)",
			clearEdit({ clearAtLeast: { type: "input_tokens", value: 5 } }),
		],
		[
			"a trigger of an unknown kind",
			clearEdit({ trigger: { type: "images", value: 3 } }),
		],
		[
			"a trigger value of zero",
			clearEdit({ trigger: { type: "tool_uses", value: 0 } }),
		],
		[
			"a keep of an unknown kind",
			clearEdit({ keep: { type: "images", value: 3 } }),
		],
		["a negative keep", clearEdit({ keep: { type: "tool_uses", value: -1 } })],
		[
			"a keep that is not a number",
			clearEdit({ keep: { type: "tool_uses", value: "3" } }),
		],
		[
			"clear_at_least in tool uses",
			clearEdit({ clear_at_least: { type: "tool_uses", value: 1 } }),
		],
		[
			"exclude_tools that is not a list of names",
			clearEdit({ exclude_tools: "web_search" }),
		],
		[
			"clear_tool_inputs that is not a boolean",
			clearEdit({ clear_tool_inputs: "yes" }),
		],
		[
			"a thinking edit with an unknown keep",
			{ type: "clear_thinking_20251015", keep: "some" },
		],
	])("refuses %s", async (_name, edit) => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const refused = await post(
			fake.url,
			{ messages: turns(1), ...managed(edit) },
			"k",
			BETA,
		);
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.json)).toContain("context_management");
	});

	test("refuses edits that are not a list, or a field other than edits", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		for (const context_management of [
			{ edits: clearEdit() },
			{ edits: [clearEdit()], extra: 1 },
			"clear",
		]) {
			expect(
				(
					await post(
						fake.url,
						{ messages: turns(1), context_management },
						"k",
						BETA,
					)
				).status,
			).toBe(400);
		}
	});

	test("clears all but the newest `keep` tool results, so the model's context holds those pictures only; the request as sent is untouched", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const messages = turns(5);
		const { status, json } = await post(
			fake.url,
			{ messages, ...managed() },
			"k",
			BETA,
		);
		expect(status).toBe(200);
		const [seen] = fake.requests();
		// What was sent has five pictures; what the model reads has three, the newest.
		expect(picturesOf(seen?.body ?? { messages: [] })).toHaveLength(5);
		const modelled = picturesOf(seen?.seen ?? { messages: [] });
		expect(modelled).toHaveLength(3);
		expect(modelled.map((p) => p.message)).toEqual([6, 8, 10]);
		const texts = resultTexts(seen?.seen?.messages ?? []);
		expect(texts[0]).toContain("[tool result cleared]");
		expect(texts[1]).toContain("[tool result cleared]");
		expect(texts[2]).toContain("result 3");
		expect(json.context_management).toEqual({
			applied_edits: [
				{
					type: "clear_tool_uses_20250919",
					cleared_tool_uses: 2,
					cleared_input_tokens: expect.any(Number),
				},
			],
		});
		expect(
			(
				json.context_management as {
					applied_edits: { cleared_input_tokens: number }[];
				}
			).applied_edits[0]?.cleared_input_tokens,
		).toBeGreaterThan(0);
	});

	test("does nothing, and says so, while the trigger is not reached", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const { json } = await post(
			fake.url,
			{ messages: turns(3), ...managed() },
			"k",
			BETA,
		);
		expect(json.context_management).toEqual({ applied_edits: [] });
		expect(
			picturesOf(fake.requests()[0]?.seen ?? { messages: [] }),
		).toHaveLength(3);
	});

	test("a request without context_management gets none back, and the model reads what was sent", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const { json } = await post(fake.url, { messages: turns(5) });
		expect(json).not.toHaveProperty("context_management");
		expect(
			picturesOf(fake.requests()[0]?.seen ?? { messages: [] }),
		).toHaveLength(5);
	});

	test("the default trigger is 100,000 input tokens: a short conversation is left alone", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const { json } = await post(
			fake.url,
			{
				messages: turns(8),
				...managed({ type: "clear_tool_uses_20250919" }),
			},
			"k",
			BETA,
		);
		expect(json.context_management).toEqual({ applied_edits: [] });
	});

	test("an input-token trigger clears once the prompt is over it", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const big = (i: number) => [
			{ type: "text", text: "x".repeat(4_000) },
			image(testPng(560, 280, i)),
		];
		const edit = (value: number) =>
			clearEdit({ trigger: { type: "input_tokens", value } });
		const over = await post(
			fake.url,
			{ messages: turns(5, () => "computer", big), ...managed(edit(2_000)) },
			"k",
			BETA,
		);
		expect(
			(over.json.context_management as { applied_edits: unknown[] })
				.applied_edits,
		).toHaveLength(1);
		const under = await post(
			fake.url,
			{ messages: turns(5, () => "computer", big), ...managed(edit(500_000)) },
			"k",
			BETA,
		);
		expect(under.json.context_management).toEqual({ applied_edits: [] });
	});

	test("tools in exclude_tools are never cleared and do not count towards keep", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		// Calls 2 and 4 are `machine_exec`: excluded. The computer calls are 1, 3, 5, 6, 7; keep 3 leaves 5, 6, 7.
		const names = [
			"computer",
			"machine_exec",
			"computer",
			"machine_exec",
			"computer",
			"computer",
			"computer",
		];
		await post(
			fake.url,
			{
				messages: turns(7, (i) => names[i - 1] ?? "computer"),
				...managed(clearEdit({ exclude_tools: ["machine_exec"] })),
			},
			"k",
			BETA,
		);
		const texts = resultTexts(fake.requests()[0]?.seen?.messages ?? []);
		expect(texts.map((t) => t.includes("[tool result cleared]"))).toEqual([
			true,
			false,
			true,
			false,
			false,
			false,
			false,
		]);
	});

	test("clear_tool_inputs also empties the inputs of the cleared calls", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		await post(
			fake.url,
			{
				messages: turns(5),
				...managed(clearEdit({ clear_tool_inputs: true })),
			},
			"k",
			BETA,
		);
		const seen = fake.requests()[0]?.seen?.messages ?? [];
		const inputs = seen.flatMap((m) =>
			m.role === "assistant"
				? (m.content as { input: unknown }[]).map((b) => b.input)
				: [],
		);
		expect(inputs).toEqual([{}, {}, { n: 3 }, { n: 4 }, { n: 5 }]);
	});

	test("clear_at_least: clearing that would free fewer tokens is not applied", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const apply = (value: number) =>
			post(
				fake?.url ?? "",
				{
					messages: turns(5),
					...managed(
						clearEdit({ clear_at_least: { type: "input_tokens", value } }),
					),
				},
				"k",
				BETA,
			);
		expect(
			(
				(await apply(100)).json.context_management as {
					applied_edits: unknown[];
				}
			).applied_edits,
		).toHaveLength(1);
		const none = await apply(10_000_000);
		expect(none.json.context_management).toEqual({ applied_edits: [] });
		expect(
			picturesOf(fake.requests().at(-1)?.seen ?? { messages: [] }),
		).toHaveLength(5);
	});

	test("the prompt cache is figured on what the model reads: clearing moves the cached prefix, and the system block still hits", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const system = [
			{
				type: "text",
				text: "rules ".repeat(2_000),
				cache_control: { type: "ephemeral" },
			},
		];
		const send = async (n: number) =>
			(
				await post(
					fake?.url ?? "",
					{
						system,
						cache_control: { type: "ephemeral" },
						messages: turns(n),
						...managed(),
					},
					"k",
					BETA,
				)
			).json.usage as {
				input_tokens: number;
				cache_creation_input_tokens: number;
				cache_read_input_tokens: number;
			};
		const first = await send(3); // nothing cleared yet
		expect(first.cache_read_input_tokens).toBe(0);
		const append = await send(3); // the same prompt again: a full read
		expect(append.cache_read_input_tokens).toBeGreaterThan(0);
		expect(append.cache_creation_input_tokens).toBe(0);
		const cleared = await send(5); // results 1 and 2 are cleared: the prefix changes at the first of them
		// The system block (and nothing after the first changed result) is still read; the rest is written again.
		expect(cleared.cache_read_input_tokens).toBeGreaterThan(0);
		expect(cleared.cache_creation_input_tokens).toBeGreaterThan(0);
		expect(cleared.cache_read_input_tokens).toBeLessThan(
			append.cache_read_input_tokens,
		);
	});

	test("a streamed answer reports what was cleared in its closing message_delta", async () => {
		fake = await startFakeAnthropic(0, { strictHistory: false });
		const response = await fetch(`${fake.url}/v1/messages`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-api-key": "k",
				...BETA,
			},
			body: JSON.stringify({
				model: "claude-sonnet-5-5",
				max_tokens: 100,
				stream: true,
				messages: turns(5),
				...managed(),
			}),
		});
		expect(response.status).toBe(200);
		const events = (await response.text())
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>);
		const start = events.find((e) => e.type === "message_start");
		expect(start?.message).not.toHaveProperty("context_management");
		const delta = events.find((e) => e.type === "message_delta");
		expect(delta?.context_management).toEqual({
			applied_edits: [
				{
					type: "clear_tool_uses_20250919",
					cleared_tool_uses: 2,
					cleared_input_tokens: expect.any(Number),
				},
			],
		});
	});
});

describe("server tools (web search and fetch)", () => {
	const searchTurn = (stopReason?: "pause_turn") => ({
		content: [
			{ type: "text" as const, text: "Searching." },
			{
				type: "server_tool_use" as const,
				name: "web_search" as const,
				input: { query: "q" },
			},
			{
				type: "web_search_tool_result" as const,
				results: [{ url: "https://e.org/a", title: "A" }],
			},
			{
				type: "server_tool_use" as const,
				name: "web_fetch" as const,
				input: { url: "https://e.org/a" },
			},
			{
				type: "web_fetch_tool_result" as const,
				url: "https://e.org/a",
				text: "page",
			},
			{
				type: "text" as const,
				text: "Found it.",
				citations: [{ url: "https://e.org/a", title: "A", cited_text: "x" }],
			},
		],
		...(stopReason && { stopReason }),
	});

	test("the blocks are the API's: a result names the call before it, usage counts the uses, pause_turn is the stop reason", async () => {
		fake = await startFakeAnthropic();
		fake.script([searchTurn("pause_turn")]);
		const { status, json } = await post(fake.url, { messages: [user("go")] });
		expect(status).toBe(200);
		expect(json.stop_reason).toBe("pause_turn");
		const content = json.content as Array<Record<string, unknown>>;
		expect(content.map((b) => b.type)).toEqual([
			"text",
			"server_tool_use",
			"web_search_tool_result",
			"server_tool_use",
			"web_fetch_tool_result",
			"text",
		]);
		expect(content[2]?.tool_use_id).toBe(content[1]?.id);
		expect(content[4]?.tool_use_id).toBe(content[3]?.id);
		expect(content[5]?.citations).toMatchObject([
			{ type: "web_search_result_location", url: "https://e.org/a" },
		]);
		expect(json.usage).toMatchObject({
			server_tool_use: { web_search_requests: 1, web_fetch_requests: 1 },
		});
	});

	test("streamed, a result arrives whole in its start event, a citation as a delta, and the uses with the closing delta", async () => {
		fake = await startFakeAnthropic();
		fake.script([searchTurn()]);
		const response = await fetch(`${fake.url}/v1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": "k" },
			body: JSON.stringify({
				model: "claude-sonnet-5-5",
				max_tokens: 100,
				stream: true,
				messages: [user("go")],
			}),
		});
		const events = (await response.text())
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>);
		const starts = events
			.filter((e) => e.type === "content_block_start")
			.map((e) => (e.content_block as Record<string, unknown>).type);
		expect(starts).toEqual([
			"text",
			"server_tool_use",
			"web_search_tool_result",
			"server_tool_use",
			"web_fetch_tool_result",
			"text",
		]);
		expect(
			events.some(
				(e) =>
					e.type === "content_block_delta" &&
					(e.delta as Record<string, unknown>).type === "citations_delta",
			),
		).toBe(true);
		const closing = events.find((e) => e.type === "message_delta");
		expect(closing?.usage).toMatchObject({
			server_tool_use: { web_search_requests: 1, web_fetch_requests: 1 },
		});
	});

	test("a paused turn can be continued over and over: each request carries the parts so far as one assistant message", async () => {
		fake = await startFakeAnthropic();
		fake.script([
			searchTurn("pause_turn"),
			searchTurn("pause_turn"),
			searchTurn("pause_turn"),
		]);
		const first = await post(fake.url, { messages: [user("go")] });
		const part = (r: { json: Body }) => r.json.content as unknown[];
		const second = await post(fake.url, {
			messages: [user("go"), { role: "assistant", content: part(first) }],
		});
		expect(second.status).toBe(200);
		// consecutive assistant messages are one turn: the client may send them merged
		const third = await post(fake.url, {
			messages: [
				user("go"),
				{
					role: "assistant",
					content: [...part(first), ...part(second)],
				},
			],
		});
		expect(third.status).toBe(200);
		expect(fake.violations()).toEqual([]);
		// ...but not with something changed in what the model returned
		const edited = await post(fake.url, {
			messages: [
				user("go"),
				{
					role: "assistant",
					content: [...part(first), { type: "text", text: "something else" }],
				},
			],
		});
		expect(edited.status).toBe(400);
	});
	test("an error result is the API's error object, not a list of results", async () => {
		fake = await startFakeAnthropic();
		fake.script([
			{
				content: [
					{
						type: "server_tool_use",
						name: "web_search",
						input: { query: "q" },
					},
					{
						type: "web_search_tool_result",
						results: [],
						error: "max_uses_exceeded",
					},
					{
						type: "server_tool_use",
						name: "web_fetch",
						input: { url: "https://e.org/a" },
					},
					{
						type: "web_fetch_tool_result",
						url: "https://e.org/a",
						text: "",
						error: "url_not_accessible",
					},
				],
			},
		]);
		const { json } = await post(fake.url, { messages: [user("go")] });
		const content = json.content as Array<Record<string, unknown>>;
		expect(content[1]).toMatchObject({
			type: "web_search_tool_result",
			tool_use_id: content[0]?.id,
			content: {
				type: "web_search_tool_result_error",
				error_code: "max_uses_exceeded",
			},
		});
		expect(content[3]).toMatchObject({
			type: "web_fetch_tool_result",
			tool_use_id: content[2]?.id,
			content: {
				type: "web_fetch_tool_result_error",
				error_code: "url_not_accessible",
			},
		});
	});

	test("max_uses of a server tool is a positive integer, as the API says", async () => {
		fake = await startFakeAnthropic();
		for (const max_uses of [0, -1, 1.5]) {
			const res = await post(fake.url, {
				messages: [user("go")],
				tools: [{ type: "web_search_20260209", name: "web_search", max_uses }],
			});
			expect(res.status).toBe(400);
			expect(JSON.stringify(res.json)).toMatch(/max_uses/);
		}
		const ok = await post(fake.url, {
			messages: [user("go")],
			tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 5 }],
		});
		expect(ok.status).toBe(200);
	});

	test("server tools may join the tool list while a conversation goes on, and a client that leaves the API's own blocks out of the history is accepted", async () => {
		fake = await startFakeAnthropic();
		const clientTool = {
			name: "look",
			description: "d",
			input_schema: { type: "object", properties: {} },
		};
		fake.script([
			{ content: [{ type: "text", text: "first" }] },
			searchTurn(),
			{ content: [{ type: "text", text: "third" }] },
		]);
		const one = await post(fake.url, {
			messages: [user("a")],
			tools: [clientTool],
		});
		const withServer = [
			clientTool,
			{ type: "web_search_20260209", name: "web_search", max_uses: 5 },
		];
		// The list changed (server tools joined): not a rewrite of the history.
		const two = await post(fake.url, {
			messages: [
				user("a"),
				{ role: "assistant", content: one.json.content },
				user("b"),
			],
			tools: withServer,
		});
		expect(two.status).toBe(200);
		// The client keeps the text and leaves the server blocks out of what it sends back.
		const text = (two.json.content as Array<Record<string, unknown>>).filter(
			(block) => block.type === "text",
		);
		const three = await post(fake.url, {
			messages: [
				user("a"),
				{ role: "assistant", content: one.json.content },
				user("b"),
				{
					role: "assistant",
					content: text.map((b) => ({ type: "text", text: b.text })),
				},
				user("c"),
			],
			tools: [clientTool],
		});
		expect(three.status).toBe(200);
		expect(fake.violations()).toEqual([]);
		// A changed client tool is still a rewrite.
		const changed = await post(fake.url, {
			messages: [
				user("a"),
				{ role: "assistant", content: one.json.content },
				user("b"),
			],
			tools: [{ ...clientTool, description: "other" }, withServer[1]],
		});
		expect(changed.status).toBe(400);
	});
});
