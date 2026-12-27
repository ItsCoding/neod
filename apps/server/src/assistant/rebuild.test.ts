import type { ResultKind } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import type { FakeBlock } from "../../../../tests/support/fake-anthropic/server.js";
import { createHarness, type Harness } from "../../test/assistant-harness.js";
import { fence } from "./prompt.js";
import { type ToolDef, ToolFailure, type ToolResult } from "./registry.js";

// A thinking block is only taken back into the history it was made in: what the next turn rebuilds from the database has to be
// what the run itself sent, block for block.

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.close();
	harness = undefined;
});

const tool = (name: string, execute: ToolDef<{ q: string }>["execute"]) =>
	({
		name,
		description: `The tool ${name}.`,
		risk: "read",
		input: z.object({ q: z.string() }),
		execute,
	}) satisfies ToolDef<{ q: string }>;

const think = (thinking: string): FakeBlock => ({ type: "thinking", thinking });
const say = (text: string): FakeBlock => ({ type: "text", text });
const use = (name: string, input: Record<string, unknown>): FakeBlock => ({
	type: "tool_use",
	name,
	input,
});

/** Without the cache markers, which move from request to request and are no part of what a block is bound to. */
const unmarked = (value: unknown): unknown =>
	JSON.parse(JSON.stringify(value), (key, inner) =>
		key === "cache_control" ? undefined : inner,
	);

/** Runs a turn of the given answers and a second one; the last request of the first turn and the request of the second. */
async function twoTurns(answers: FakeBlock[][]) {
	harness = await createHarness({
		tools: [
			tool("look", async () => ({ text: "found it" })),
			tool("refuse", async () => {
				throw new ToolFailure("machine vm9 does not exist");
			}),
			tool("crash", async () => {
				throw new Error("ENOENT");
			}),
		],
	});
	harness.fake.script(
		[...answers, [say("Done.")], [say("Again.")]].map((content) => ({
			content,
		})),
	);
	await harness.send("go");
	await harness.send("go on");
	const requests = harness.fake.requests().map((r) => r.body);
	const last = requests[answers.length];
	const next = requests[answers.length + 1];
	return {
		sent: unmarked(last?.messages) as unknown[],
		rebuilt: unmarked(next?.messages) as unknown[],
		tools: [unmarked(last?.tools), unmarked(next?.tools)],
		system: [unmarked(last?.system), unmarked(next?.system)],
	};
}

/** One tool per kind of view, each with a text that its view is made from and, where a view needs them, the facts. */
const VIEWED: [string, ResultKind, ToolResult][] = [
	[
		"host_shell",
		"command",
		{
			text: "Exit code 0.\nok",
			facts: { command: { command: "true" } },
		},
	],
	["stack_logs", "log", { text: "1 lines:\n10:00:00 web | up" }],
	["files_read", "read", { text: "Stack a: f (1 line)\n1\tx" }],
	[
		"files_edit",
		"change",
		{
			text: "Stack a: 1 replacement in f.",
			facts: { change: { path: "f", before: "a", after: "b" } },
		},
	],
	["files_grep", "find", { text: "Stack a: search (1 hit)\nf:1: x" }],
	[
		"machines_list",
		"list",
		{
			text: "vm1 | running | custom | 1 vCPU | 512 MiB | disk 1.0 GiB | ip none",
		},
	],
	[
		"stack_deploy",
		"job",
		{ text: "Deploy succeeded.", facts: { job: { state: "done" } } },
	],
	["machine_get", "pairs", { text: "Name: vm1" }],
];

describe("a result with a view", () => {
	test("is stored with it, and the model gets the text alone, also when the chat is read again", async () => {
		const kept: (boolean | undefined)[] = [];
		harness = await createHarness({
			tools: VIEWED.map(([name, shows, result]) => ({
				...tool(name, async (_input, ctx) => {
					kept.push(ctx.keepsView);
					return { ...result };
				}),
				shows,
			})),
		});
		const calls = VIEWED.map(([name]) => use(name, { q: "a" }));
		harness.fake.script(
			[[think("First."), ...calls], [say("Done.")], [say("Again.")]].map(
				(content) => ({ content }),
			),
		);
		await harness.send("go");
		await harness.send("go on");

		const stored = harness.steps
			.flatMap((step) => step.message.content)
			.filter((part) => part.type.startsWith("tool-"));
		expect(
			stored.map((part) => (part.output as ToolResult).view?.kind),
		).toEqual(VIEWED.map(([, kind]) => kind));
		// the facts have done their work: they are neither stored nor sent
		expect(JSON.stringify(stored)).not.toContain('"facts"');
		// and each tool was told that its view is kept
		expect(kept).toEqual(VIEWED.map(() => true));

		const requests = harness.fake.requests().map((r) => r.body);
		const sent = unmarked(requests[1]?.messages) as unknown[];
		const rebuilt = unmarked(requests[2]?.messages) as unknown[];
		expect(rebuilt.slice(0, sent.length)).toEqual(sent);
		for (const request of [sent, rebuilt])
			expect(JSON.stringify(request)).not.toMatch(/"view"|"facts"|"kind"/);
		for (const [name, , result] of VIEWED)
			expect(JSON.stringify(sent)).toContain(
				JSON.stringify(fence(name, result.text)).slice(1, -1),
			);
	});
});

describe("an input the tool's schema filled in", () => {
	// The model left a field out; the schema filled it in, and that is what the run sends from then on. A later version
	// of a tool that fills in one field more must not change what an older chat sends.
	test("goes back as it was stored, also once the schema fills in more", async () => {
		const first = z.object({ q: z.string(), deep: z.boolean().default(false) });
		const look = tool("look", async () => ({ text: "found it" }));
		harness = await createHarness({
			// the fake would refuse the filled-in form as an answer it did not give
			strictHistory: false,
			tools: [{ ...look, input: first }],
		});
		harness.fake.script(
			[
				[think("First."), use("look", { q: "a" })],
				[say("Done.")],
				[say("Again.")],
			].map((content) => ({ content })),
		);
		await harness.send("go");
		const registered = harness.registry.tool("look") as { input: unknown };
		registered.input = first.extend({ limit: z.number().default(10) });
		await harness.send("go on");

		const calls = harness.fake.requests().map((request) => {
			const messages = request.body.messages as {
				role: string;
				content: { type: string; input?: unknown }[];
			}[];
			return JSON.stringify(
				messages
					.flatMap((message) => message.content)
					.filter((block) => block.type === "tool_use")
					.map((block) => block.input),
			);
		});
		expect(calls[1]).toBe('[{"q":"a","deep":false}]');
		// the newer schema is what is declared now
		expect(JSON.stringify(harness.fake.requests()[2]?.body.tools)).toContain(
			'"limit"',
		);
		expect(calls[2]).toBe(calls[1]);
	});
});

describe("the next turn sends what the run sent", () => {
	test.each([
		["an ordinary tool call", [say("Looking."), use("look", { q: "a" })]],
		["a tool that says why it failed", [use("refuse", { q: "a" })]],
		["a tool that crashed", [use("crash", { q: "a" })]],
		["a call with input that does not fit", [use("look", { nope: 1 })]],
		["a call of a tool there is not", [use("missing", { q: "a" })]],
		[
			"a text with a citation",
			[
				{
					type: "text" as const,
					text: "Debian 13 is out.",
					citations: [
						{
							url: "https://example.com/news",
							title: "News",
							cited_text: "Debian 13",
						},
					],
				},
				use("look", { q: "a" }),
			],
		],
	] as [string, FakeBlock[]][])("%s", async (_, answer) => {
		const found = await twoTurns([[think("First."), ...answer]]);
		// what is compared holds the thinking and the call
		expect(JSON.stringify(found.sent)).toContain('"signature"');
		expect(JSON.stringify(found.sent)).toContain('"tool_result"');
		expect(found.tools[1]).toEqual(found.tools[0]);
		expect(found.system[1]).toEqual(found.system[0]);
		expect(found.rebuilt.slice(0, found.sent.length)).toEqual(found.sent);
	});

	// What the API sends when the thinking text is left out: a block with nothing but its signature.
	test("a thinking block without text", async () => {
		const found = await twoTurns([[think(""), use("look", { q: "a" })]]);
		expect(JSON.stringify(found.sent)).toContain(
			'"type":"thinking","thinking":""',
		);
		expect(found.rebuilt.slice(0, found.sent.length)).toEqual(found.sent);
	});

	test("all of them in one turn", async () => {
		const found = await twoTurns([
			[think("One."), say("Looking."), use("look", { q: "a" })],
			[think("Two."), use("refuse", { q: "b" }), use("look", { q: "c" })],
			[think("Three."), use("crash", { q: "d" })],
		]);
		expect(found.rebuilt.slice(0, found.sent.length)).toEqual(found.sent);
	});
});
