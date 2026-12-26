import type { ToolRisk } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { createHarness, type Harness } from "../../test/assistant-harness.js";
import type { ToolDef } from "./registry.js";

// A tool that needs full rights (`ToolDef.fullRights`) runs only while the chat is on Auto: a call of it below Auto runs
// nothing and asks nothing. The model is told of it at every level, because the tool list of a conversation may not change.

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

const ran = vi.fn();
const tool = (over: Partial<ToolDef<unknown>> = {}): ToolDef<unknown> => ({
	name: "strong_tool",
	description: "Does something strong.",
	risk: "always" as ToolRisk,
	input: z.object({}),
	fullRights: true,
	execute: async () => {
		ran();
		return { text: "did it" };
	},
	...over,
});
const plain: ToolDef<unknown> = {
	name: "look",
	description: "Looks.",
	risk: "read",
	input: z.object({}),
	execute: async () => ({ text: "looked" }),
};
const call = (name: string) => ({
	type: "tool_use" as const,
	id: `toolu_${name}_${Math.round(Math.random() * 1e9)}`,
	name,
	input: {},
});
const text = (value: string) => ({ type: "text" as const, text: value });

/** The tools of a request but the server's web tools, which the API lets join and leave. */
const offered = (harness: Harness, request: number) =>
	((harness.fake.requests()[request]?.body.tools ?? []) as { name: string }[])
		.map((t) => t.name)
		.filter((name) => !name.startsWith("web_"));
/** Why a turn failed, as the chat keeps it. */
const failures = (harness: Harness) =>
	harness
		.stored()
		.flatMap((m) => m.content.filter((part) => part.type === "error"));

describe("tools that need full rights", () => {
	test("the tools of a conversation stay the same when the owner switches the level between messages", async () => {
		h = await createHarness({ level: "normal", tools: [tool(), plain] });
		h.fake.script([{ content: [text("ok")] }]);
		await h.send("hello");
		h.setLevel("auto");
		h.fake.script([{ content: [text("ok")] }]);
		await h.send("again");
		h.setLevel("ask");
		h.fake.script([{ content: [text("ok")] }]);
		await h.send("and again");

		expect(failures(h)).toEqual([]);
		expect(offered(h, 1)).toEqual(offered(h, 0));
		expect(offered(h, 2)).toEqual(offered(h, 0));
	});

	test("on Auto a tool of the class always still asks the owner", async () => {
		ran.mockClear();
		const askOwner = vi.fn(async () => true);
		h = await createHarness({
			level: "auto",
			tools: [tool(), plain],
			askOwner,
		});
		h.fake.script([
			{ content: [call("strong_tool")] },
			{ content: [text("done")] },
		]);

		await h.send("do it");

		expect(askOwner).toHaveBeenCalledOnce();
		expect(ran).toHaveBeenCalledOnce();
	});

	test.each(["ask", "normal"] as const)(
		"a call on %s runs nothing and asks nobody",
		async (level) => {
			ran.mockClear();
			const askOwner = vi.fn(async () => true);
			h = await createHarness({
				level,
				tools: [tool(), plain],
				askOwner,
			});
			h.fake.script([
				{ content: [call("strong_tool")] },
				{ content: [text("done")] },
			]);

			await h.send("do it");

			expect(askOwner).not.toHaveBeenCalled();
			expect(ran).not.toHaveBeenCalled();
			expect(JSON.stringify(h.fake.requests()[1]?.body.messages)).toContain(
				"This needs the chat to be on Auto.",
			);
			expect(failures(h)).toEqual([]);
		},
	);

	test("a switch away from Auto while the owner is asked runs nothing", async () => {
		ran.mockClear();
		h = await createHarness({
			level: "auto",
			tools: [tool(), plain],
			askOwner: async () => {
				h?.setLevel("normal");
				return true;
			},
		});
		h.fake.script([
			{ content: [call("strong_tool")] },
			{ content: [text("done")] },
		]);

		await h.send("do it");

		expect(ran).not.toHaveBeenCalled();
	});

	test("a switch of the level in the middle of a run keeps it going, and the next call is judged by the new level", async () => {
		ran.mockClear();
		h = await createHarness({
			level: "auto",
			tools: [
				tool(),
				{
					...plain,
					execute: async () => {
						h?.setLevel("normal");
						return { text: "looked" };
					},
				},
			],
		});
		h.fake.script([
			{ content: [call("look")] },
			{ content: [call("strong_tool")] },
			{ content: [text("done")] },
		]);

		await h.send("look");

		expect(ran).not.toHaveBeenCalled();
		expect(failures(h)).toEqual([]);
		expect(offered(h, 1)).toEqual(offered(h, 0));
	});
});
