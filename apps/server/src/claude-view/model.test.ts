import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseSubagentMeta } from "./locate.js";
import { SessionModel, TODOS_TOTAL_CHARS, type ToolCallItem } from "./model.js";
import { parseLine } from "./parse.js";
import type { ViewEvent } from "./types.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const events = (name: string, lane = "main"): ViewEvent[] =>
	readFileSync(join(dir, name), "utf8")
		.split("\n")
		.filter(Boolean)
		.flatMap((l) => parseLine(l, lane).events);

describe("SessionModel", () => {
	it("folds the session into a main lane with tool calls completed by their results", () => {
		const model = new SessionModel();
		model.applyAll(events("session-basic.jsonl"));
		const calls = model
			.lane("main")
			.filter((i): i is ToolCallItem => i.kind === "tool-call");
		expect(calls.map((c) => [c.id, c.name, c.status])).toEqual([
			["toolu_bash1", "Bash", "done"],
			["toolu_agent1", "Agent", "done"],
			["toolu_todo1", "TodoWrite", "running"],
		]);
		expect(calls[0]?.result?.text).toContain("README.md");
		expect(calls[1]?.agentId).toBe("agent1");
	});

	it("streams append and patch operations in the order a live client needs", () => {
		const model = new SessionModel();
		const all = events("session-basic.jsonl");
		const call = all.findIndex(
			(e) => e.kind === "tool-call" && e.id === "toolu_bash1",
		);
		const result = all.findIndex(
			(e) => e.kind === "tool-result" && e.toolCallId === "toolu_bash1",
		);
		const first = model.applyAll(all.slice(0, call + 1));
		expect(
			first.some((p) => p.op === "append" && p.item.id === "toolu_bash1"),
		).toBe(true);
		const patches = model.applyAll(all.slice(call + 1, result + 1));
		expect(patches).toContainEqual(
			expect.objectContaining({
				op: "patch",
				lane: "main",
				id: "toolu_bash1",
				changes: expect.objectContaining({ status: "done" }),
			}),
		);
	});

	it("does not double an event it has seen before (a re-read window)", () => {
		const model = new SessionModel();
		const all = events("session-basic.jsonl");
		model.applyAll(all);
		const before = model.lane("main").length;
		const again = model.applyAll(all);
		expect(model.lane("main").length).toBe(before);
		expect(again.filter((p) => p.op === "append")).toEqual([]);
	});

	it("counts the tokens of an API message once although it is spread over four records", () => {
		const model = new SessionModel();
		model.applyAll(events("session-basic.jsonl"));
		// msg-1 (120 in, 55 out, 1000 cache read, 10 cache creation), msg-2 (200/30/1500/0), msg-3 (10/5)
		expect(model.summary.usage).toEqual({
			input: 330,
			output: 90,
			cacheRead: 2500,
			cacheCreation: 10,
			messages: 3,
		});
		expect(model.summary.contextTokens).toBe(10);
	});

	it("keeps the queued messages until Claude takes them", () => {
		const model = new SessionModel();
		const all = events("session-basic.jsonl");
		const enqueue = all.findIndex(
			(e) => e.kind === "queue" && e.operation === "enqueue",
		);
		model.applyAll(all.slice(0, enqueue + 1));
		expect(model.summary.queued).toEqual(["also check the tests"]);
		model.applyAll(all.slice(enqueue + 1, enqueue + 2));
		expect(model.summary.queued).toEqual([]);
	});

	it("infers the turn state from the transcript", () => {
		const model = new SessionModel();
		const all = events("session-basic.jsonl");
		const states: string[] = [];
		for (const e of all) {
			model.apply(e);
			if (e.kind === "user-message" && e.origin === "human")
				states.push(model.summary.turn);
			if (e.kind === "turn-end") states.push(model.summary.turn);
		}
		expect(states.slice(0, 2)).toEqual(["working", "idle"]);
	});

	it("puts a subagent in its own lane and links it to the Agent call from the meta file, also before the result is known", () => {
		const model = new SessionModel();
		const main = events("session-basic.jsonl");
		const callIndex = main.findIndex(
			(e) => e.kind === "tool-call" && e.name === "Agent",
		);
		model.applyAll(main.slice(0, callIndex + 1));
		const meta = parseSubagentMeta(
			readFileSync(join(dir, "subagent-agent1.meta.json"), "utf8"),
		);
		expect(meta?.toolUseId).toBe("toolu_agent1");
		const patches = model.linkSubagent("agent1", meta ?? {});
		expect(patches).toContainEqual(
			expect.objectContaining({
				op: "patch",
				id: "toolu_agent1",
				changes: { agentId: "agent1" },
			}),
		);
		model.applyAll(events("subagent-agent1.jsonl", "agent1"));
		expect(model.lanes.sort()).toEqual(["agent1", "main"]);
		expect(model.lane("agent1").map((i) => i.kind)).toEqual([
			"user-message",
			"tool-call",
			"assistant-text",
		]);
		expect(model.summary.agents.agent1).toMatchObject({
			agentType: "Explore",
			toolCallId: "toolu_agent1",
			finished: true,
		});
		// the subagent's tokens count in the total, its context size does not replace the main lane's (msg-1: 120 + 1000 + 10)
		expect(model.summary.contextTokens).toBe(1130);
		expect(model.summary.usage.messages).toBe(3);
	});

	it("reset clears everything", () => {
		const model = new SessionModel();
		model.applyAll(events("session-basic.jsonl"));
		expect(model.reset()).toEqual([{ op: "reset" }]);
		expect(model.lane("main")).toEqual([]);
		expect(model.summary.usage.messages).toBe(0);
	});

	it("keeps a result whose call is outside the window as an orphan tool call with that id", () => {
		const model = new SessionModel();
		const patches = model.apply({
			id: "u#0",
			at: "t",
			lane: "main",
			kind: "tool-result",
			toolCallId: "toolu_9",
			text: "ok",
			isError: false,
			truncated: false,
			images: 0,
		});
		expect(patches).toEqual([
			{
				op: "append",
				lane: "main",
				item: expect.objectContaining({
					id: "toolu_9",
					kind: "tool-call",
					orphan: true,
					status: "done",
					name: "",
				}),
			},
		]);
	});

	it("ignores a call that arrives after its orphan result instead of doubling the row", () => {
		const model = new SessionModel();
		const result: ViewEvent = {
			id: "u#0",
			at: "t",
			lane: "main",
			kind: "tool-result",
			toolCallId: "toolu_9",
			text: "ok",
			isError: false,
			truncated: false,
			images: 0,
		};
		model.apply(result);
		const patches = model.apply({
			id: "toolu_9",
			at: "t",
			lane: "main",
			kind: "tool-call",
			messageId: "m",
			name: "Bash",
			input: {},
		});
		expect(patches).toEqual([]);
		expect(model.lane("main")).toHaveLength(1);
	});

	it("carries view, permission and persisted into the call's result", () => {
		const model = new SessionModel();
		model.apply({
			id: "toolu_1",
			at: "t",
			lane: "main",
			kind: "tool-call",
			messageId: "m",
			name: "Bash",
			input: {},
		});
		const patches = model.apply({
			id: "u#0",
			at: "t",
			lane: "main",
			kind: "tool-result",
			toolCallId: "toolu_1",
			text: "ok",
			isError: false,
			truncated: true,
			images: 0,
			view: { stdout: "o" },
			permission: { decision: "accept", source: "hook" },
			persisted: "15.8KB",
		});
		expect(patches[0]).toMatchObject({
			op: "patch",
			id: "toolu_1",
			changes: {
				status: "done",
				result: {
					view: { stdout: "o" },
					permission: { decision: "accept", source: "hook" },
					persisted: "15.8KB",
				},
			},
		});
	});

	it("keeps the todo list per lane", () => {
		const model = new SessionModel();
		model.applyAll(events("session-basic.jsonl"));
		expect(model.summary.todos.main?.map((t) => t.status)).toEqual([
			"in_progress",
			"pending",
		]);
	});
});

describe("the todo texts have a total bound", () => {
	const todos = (lane: string, n: number, chars: number): ViewEvent => ({
		id: `t-${lane}-${n}`,
		at: "t",
		lane,
		kind: "todos",
		items: Array.from({ length: n }, (_, i) => ({
			content: `${i}`.padEnd(chars, "あ"),
			status: "pending" as const,
			activeForm: "い".repeat(chars),
		})),
	});
	const chars = (model: SessionModel) =>
		Object.values(model.summary.todos)
			.flat()
			.reduce((n, t) => n + t.content.length + (t.activeForm?.length ?? 0), 0);

	it("two lanes of 100 items of 500 + 500 characters stay within the total", () => {
		const model = new SessionModel();
		model.apply(todos("main", 100, 500), 0);
		model.apply(todos("agent1", 100, 500), 1);
		expect(chars(model)).toBeLessThanOrEqual(TODOS_TOTAL_CHARS);
		expect(JSON.stringify(model.summary).length).toBeLessThan(256 * 1024);
		// the first lane keeps what came first; the second only what is left
		expect(model.summary.todos.main?.length).toBeGreaterThan(0);
	});

	it("a short list is kept whole, and a list that shrinks gives its room back", () => {
		const model = new SessionModel();
		model.apply(todos("main", 100, 500), 0);
		model.apply(todos("agent1", 3, 10), 1);
		const before = model.summary.todos.agent1?.length ?? 0;
		model.apply(todos("main", 2, 10), 2);
		model.apply(todos("agent1", 3, 10), 3);
		expect(model.summary.todos.main).toHaveLength(2);
		expect(model.summary.todos.agent1).toHaveLength(3);
		expect(before).toBeLessThanOrEqual(3);
	});
});

const textEvent = (id: string, text: string): ViewEvent => ({
	id,
	at: "t",
	lane: "main",
	kind: "assistant-text",
	messageId: "m",
	text,
});
const texts = (model: SessionModel) =>
	model.lane("main").map((i) => (i as { text: string }).text);

describe("SessionModel limits and windows", () => {
	it("evicts the oldest line first, all items of one line together, past maxItems", () => {
		const model = new SessionModel({ maxItems: 3 });
		model.applyAll([textEvent("a", "a"), textEvent("b", "b")], 0);
		model.applyAll([textEvent("c", "c")], 100);
		model.applyAll([textEvent("d", "d")], 200);
		expect(texts(model)).toEqual(["c", "d"]);
		expect(model.evicted).toBe(2);
		expect(model.oldestOffset("main")).toBe(100);
		expect(model.offsetOf("c")).toBe(100);
		expect(model.offsetOf("a")).toBeUndefined();
	});

	it("evicts past maxChars but never the newest line", () => {
		const model = new SessionModel({ maxChars: 1_000 });
		for (let i = 0; i < 5; i++)
			model.applyAll([textEvent(`t${i}`, "x".repeat(400))], i * 1000);
		expect(model.lane("main").length).toBeLessThanOrEqual(2);
		expect(model.lane("main").length).toBeGreaterThanOrEqual(1);
		expect(model.lane("main").at(-1)?.id).toBe("t4");
		const lone = new SessionModel({ maxChars: 100 });
		lone.applyAll([textEvent("big", "x".repeat(5_000))], 0);
		expect(lone.lane("main")).toHaveLength(1);
	});

	it("counts what a patch adds to a call toward the limit", () => {
		const model = new SessionModel({ maxChars: 3_000 });
		model.apply(
			{
				id: "toolu_1",
				at: "t",
				lane: "main",
				kind: "tool-call",
				messageId: "m",
				name: "Bash",
				input: {},
			},
			0,
		);
		model.applyAll([textEvent("t1", "x".repeat(300))], 500);
		model.apply(
			{
				id: "u#0",
				at: "t",
				lane: "main",
				kind: "tool-result",
				toolCallId: "toolu_1",
				text: "y".repeat(4_000),
				isError: false,
				truncated: false,
				images: 0,
			},
			1000,
		);
		// the result made the call's line too big: the call (oldest line) is gone, the newer text stays
		expect(model.lane("main").map((i) => i.id)).toEqual(["t1"]);
	});

	it("does not evict without limits", () => {
		const model = new SessionModel();
		for (let i = 0; i < 50; i++)
			model.applyAll([textEvent(`t${i}`, "x".repeat(1000))], i);
		expect(model.lane("main")).toHaveLength(50);
		expect(model.evicted).toBe(0);
	});

	it("newest and before page the lane within item and byte budgets", () => {
		const model = new SessionModel();
		for (let i = 0; i < 10; i++)
			model.applyAll([textEvent(`i${i}`, "x".repeat(20))], i * 100);
		const size = JSON.stringify(model.lane("main")[0]).length;
		expect(size).toBeGreaterThan(80);
		expect(size).toBeLessThan(125);
		const newest = model.newest("main", 4, 1e6);
		expect(newest.more).toBe(true);
		expect(newest.items.map((i) => i.id)).toEqual(["i6", "i7", "i8", "i9"]);
		expect(model.newest("main", 100, 1e6)).toMatchObject({ more: false });
		expect(model.before("main", "i6", 4, 250)?.items.map((i) => i.id)).toEqual([
			"i4",
			"i5",
		]);
		expect(model.before("main", "i6", 4, 250)?.more).toBe(true);
		expect(model.before("main", "i1", 4, 1e6)).toMatchObject({
			more: false,
			items: [{ id: "i0" }],
		});
		expect(model.before("main", "nope", 4, 1e6)).toBeNull();
	});

	it("skips an item that alone exceeds the byte budget and counts it", () => {
		const model = new SessionModel();
		model.applyAll([textEvent("small", "s")], 0);
		model.applyAll([textEvent("huge", "x".repeat(5_000))], 10);
		const page = model.newest("main", 10, 1_000);
		expect(page.items.map((i) => i.id)).toEqual(["small"]);
		expect(page.omitted).toBe(1);
	});
});

describe("agent teams in the model", () => {
	const meta = {
		toolUseId: "toolu_agent1",
		agentType: "general-purpose",
		name: "scout",
		teamName: "session-33333333",
		color: "blue" as const,
		spawnDepth: 1,
		parentAgentId: "agent0",
	};
	const withCall = () => {
		const model = new SessionModel();
		const main = events("session-basic.jsonl");
		const callIndex = main.findIndex(
			(e) => e.kind === "tool-call" && e.name === "Agent",
		);
		model.applyAll(main.slice(0, callIndex + 1));
		return model;
	};

	it("linkSubagent carries name, team, colour, parent and depth into the summary and links the call", () => {
		const model = withCall();
		const patches = model.linkSubagent("agent1", meta);
		expect(model.summary.agents.agent1).toMatchObject({
			agentId: "agent1",
			toolCallId: "toolu_agent1",
			name: "scout",
			teamName: "session-33333333",
			color: "blue",
			spawnDepth: 1,
			parentAgentId: "agent0",
		});
		expect(patches).toContainEqual(
			expect.objectContaining({
				op: "patch",
				id: "toolu_agent1",
				changes: { agentId: "agent1" },
			}),
		);
	});

	it("linkSubagent with an unchanged meta emits nothing", () => {
		const model = withCall();
		model.linkSubagent("agent1", meta);
		expect(model.linkSubagent("agent1", meta)).toEqual([]);
		// one field changed: one summary patch, no call patch
		const again = model.linkSubagent("agent1", { ...meta, finished: true });
		expect(again).toHaveLength(1);
		expect(again[0]).toMatchObject({ op: "summary" });
	});

	it("a task-notice is a main-lane item and never starts a turn", () => {
		const model = new SessionModel();
		model.apply({
			id: "n1",
			at: "2026-01-01T00:00:00.000Z",
			lane: "main",
			kind: "task-notice",
			status: "completed",
			summary: "done",
		});
		expect(model.lane("main").map((i) => i.kind)).toEqual(["task-notice"]);
		expect(model.summary.turn).toBe("unknown");
	});
});
