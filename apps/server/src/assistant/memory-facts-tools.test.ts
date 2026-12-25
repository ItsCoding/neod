import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type MemoryApp, startMemoryApp } from "../../test/memory-app.js";
import { memoryFact } from "../db/schema.js";

// The Assistant with Memory on: it searches, reads and keeps facts. A made-up shed only.

const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
const use = (name: string, input: Record<string, unknown>) => ({
	content: [{ type: "tool_use" as const, name, input }],
});

let dir: string;
let app: MemoryApp;

async function start(features: ("memory" | "assistant")[]) {
	app = await startMemoryApp(join(dir, "memory"), {
		features: ["home", "gateway", ...features],
		appDeps: { dataKey: randomBytes(32) },
	});
}
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-tools-"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const request = (at: number) =>
	app.h.fake.requests()[at] as {
		body: { tools: { name: string }[]; messages: unknown };
	};
const memoryTools = () =>
	request(0)
		.body.tools.map((t) => t.name)
		.filter((name) => name.startsWith("memory_"))
		.sort();
const facts = () => app.h.db.select().from(memoryFact).all();

/** One turn of a new chat; returns the chat. */
async function turn(text: string, ...script: unknown[]) {
	const chat = await app.session.createChat();
	app.h.fake.script(script as never);
	await app.session.send(chat, { text });
	return chat;
}

describe("with Memory on", () => {
	beforeEach(() => start(["memory", "assistant"]));

	test("there are the four tools, forgetting and the two that ask; what the owner said is kept as said", async () => {
		const chat = await turn(
			"Note this: the shed key hangs behind the door.",
			use("memory_remember", {
				text: "The shed key hangs behind the door",
				quote: "the shed key hangs behind the door",
			}),
			use("memory_search", { query: "shed key", also: "Schuppen" }),
			say("done"),
		);
		expect(memoryTools()).toEqual([
			"memory_correct",
			"memory_delete",
			"memory_forget",
			"memory_project",
			"memory_read",
			"memory_remember",
			"memory_search",
		]);
		expect(facts()).toMatchObject([
			{ level: "said", origin: "assistant", chatId: chat, projectId: null },
		]);
		// and it stands in the pane in the owner's words, with its chat
		expect(await app.get("assistant.memory.list")).toMatchObject([
			{
				text: "Note this: the shed key hangs behind the door.",
				sourceChatId: chat,
			},
		]);
		const found = JSON.stringify(request(2).body.messages);
		expect(found).toContain("<neod-memory");
		expect(found).toContain("the shed key hangs behind the door.");
	});

	test("a quote from a system note does not count, nor one the owner never typed", async () => {
		await app.run("assistant.memory.add", {
			text: "The barn roof leaks near the chimney",
		});
		await turn(
			"hello",
			use("memory_remember", {
				text: "The barn roof leaks",
				quote: "The barn roof leaks near the chimney",
			}),
			say("done"),
		);
		// the note was there to be read
		expect(JSON.stringify(request(0).body.messages)).toContain("barn roof");
		expect(
			facts()
				.filter((f) => f.origin === "assistant")
				.map((f) => f.level),
		).toEqual(["guess"]);
	});
});

test("with Memory off there are the two tools of before, and no facts", async () => {
	await start(["assistant"]);
	await turn(
		"remember the shed",
		use("memory_remember", { text: "The shed is red." }),
		say("noted"),
	);
	expect(memoryTools()).toEqual(["memory_forget", "memory_remember"]);
	expect(facts()).toEqual([]);
});
