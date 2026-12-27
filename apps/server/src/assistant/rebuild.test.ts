import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import type { FakeBlock } from "../../../../tests/support/fake-anthropic/server.js";
import { createHarness, type Harness } from "../../test/assistant-harness.js";
import { type ToolDef, ToolFailure } from "./registry.js";

// A thinking block is only taken back into the history it was made in: what the next turn rebuilds from the database has to be
// what the run itself sent, block for block.

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.close();
	harness = undefined;
});

const tool = (name: string, execute: () => Promise<{ text: string }>) =>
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
