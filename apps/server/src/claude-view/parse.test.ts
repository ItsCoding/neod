import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	capInput,
	MAX_INPUT_CHARS,
	MAX_RESULT,
	parseLine,
	parseOversizeHead,
	parseRecord,
	SIDECHAIN_LANE,
	stripAnsi,
	VIEW_CAPS,
} from "./parse.js";
import type { ViewEvent } from "./types.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const lines = (name: string) =>
	readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
const events = (name: string, lane = "main"): ViewEvent[] =>
	lines(name).flatMap((l) => parseLine(l, lane).events);
const of = <K extends ViewEvent["kind"]>(list: ViewEvent[], kind: K) =>
	list.filter((e): e is Extract<ViewEvent, { kind: K }> => e.kind === kind);

describe("parseLine on the synthetic session", () => {
	const all = events("session-basic.jsonl");

	it("gives the typed prompt, with its origin", () => {
		const [first] = of(all, "user-message");
		expect(first).toMatchObject({
			id: "u-0001",
			text: "List the files and explain the layout",
			origin: "human",
			lane: "main",
		});
	});

	it("splits one API message over several records into blocks with stable ids", () => {
		const a = all.filter(
			(e) =>
				e.kind === "assistant-text" ||
				e.kind === "assistant-thinking" ||
				e.kind === "tool-call",
		);
		expect(a.map((e) => e.id)).toEqual([
			"a-0001#0",
			"a-0002#0",
			"toolu_bash1",
			"toolu_agent1",
			"a-0005#0",
			"toolu_todo1",
		]);
		expect(
			of(all, "assistant-text").every((e) => e.messageId.startsWith("msg-")),
		).toBe(true);
	});

	it("pairs a tool result with its call by id and keeps the structured subagent id", () => {
		const results = of(all, "tool-result");
		expect(results.map((r) => r.toolCallId)).toEqual([
			"toolu_bash1",
			"toolu_agent1",
		]);
		expect(results[0]).toMatchObject({
			text: "total 8\nREADME.md\nsrc",
			isError: false,
		});
		expect(results[1]).toMatchObject({
			agentId: "agent1",
			text: "The tree has src and docs.",
		});
	});

	it("reads both forms of a local command and its output", () => {
		const commands = of(all, "local-command");
		expect(commands).toEqual([
			expect.objectContaining({ command: "demo", args: "" }),
			expect.objectContaining({ command: "model", args: "sonnet" }),
		]);
		const outputs = of(all, "local-command-output");
		expect(outputs[0]).toMatchObject({
			text: "demo: Demo panel opened (Esc closes it).",
			command: "demo",
			plugin: "demo-plugin",
		});
		expect(outputs[1]).toMatchObject({ text: "Set model to sonnet" });
	});

	it("knows compaction, the end of a turn and a queued message", () => {
		expect(of(all, "compact")[0]).toMatchObject({
			trigger: "manual",
			preTokens: 150000,
			postTokens: 12000,
		});
		expect(of(all, "turn-end")[0]).toMatchObject({ durationMs: 21000 });
		const q = of(all, "queue");
		expect(q.map((e) => e.operation)).toEqual(["enqueue", "remove"]);
		expect(q[1]).toMatchObject({
			reason: "absorbed_mid_turn",
			text: "also check the tests",
		});
		const queued = of(all, "user-message").find((e) => e.origin === "queued");
		expect(queued?.text).toBe("also check the tests");
	});

	it("shows the compaction summary as a notice, never as a user message", () => {
		const users = of(all, "user-message").map((e) => e.text);
		expect(
			users.some((t) => t.includes("Summary: the user listed files")),
		).toBe(false);
		expect(of(all, "notice").some((n) => n.text.includes("summarized"))).toBe(
			true,
		);
	});

	it("unwraps a task notification and a teammate message", () => {
		const users = of(all, "user-message");
		expect(of(all, "task-notice")[0]).toMatchObject({
			status: "completed",
			summary: "Background build finished",
		});
		expect(users.some((u) => u.origin === "task-notification")).toBe(false);
		expect(users.find((u) => u.origin === "teammate")).toMatchObject({
			from: "reviewer",
			text: "The review is done, two minors.",
		});
	});

	it("turns a TodoWrite call into a todos event as well as a tool call", () => {
		const todos = of(all, "todos");
		expect(todos).toHaveLength(1);
		expect(todos[0]?.items).toEqual([
			{
				content: "Run tests",
				status: "in_progress",
				activeForm: "Running tests",
			},
			{ content: "Fix lint", status: "pending", activeForm: "Fixing lint" },
		]);
	});

	it("emits usage once per record with the id of the API message", () => {
		const usage = of(all, "usage");
		expect(usage.filter((u) => u.messageId === "msg-1")).toHaveLength(4);
		expect(
			new Set(usage.filter((u) => u.messageId === "msg-1").map((u) => u.id)),
		).toEqual(new Set(["usage:msg-1"]));
		expect(usage[0]?.usage).toEqual({
			input: 120,
			output: 55,
			cacheRead: 1000,
			cacheCreation: 10,
		});
	});

	it("takes title and permission mode", () => {
		const meta = of(all, "session-meta");
		expect(meta).toEqual([
			expect.objectContaining({ title: "demo session" }),
			expect.objectContaining({ permissionMode: "auto" }),
		]);
	});
});

describe("parseLine robustness", () => {
	it("skips internal, unknown, empty and broken lines without throwing", () => {
		expect(parseLine("")).toEqual({ events: [], skipped: "empty" });
		expect(parseLine("{not json").skipped).toBe("bad-json");
		expect(parseLine('{"type":"api-request"}').skipped).toBe("internal");
		expect(parseLine('{"type":"some-future-record-type"}').skipped).toBe(
			"unknown-type",
		);
		expect(parseLine("[1,2]").skipped).toBe("unknown-type");
		expect(parseLine('{"no":"type"}').skipped).toBe("unknown-type");
	});

	it("refuses a line past the size limit", () => {
		expect(
			parseLine(`{"type":"user","x":"${"a".repeat(2 * 1024 * 1024)}"}`).skipped,
		).toBe("oversize");
	});

	it("reads a subagent file in its own lane", () => {
		const sub = events("subagent-agent1.jsonl", "agent1");
		expect(new Set(sub.map((e) => e.lane))).toEqual(new Set(["agent1"]));
		expect(of(sub, "tool-call").map((c) => c.name)).toEqual(["Read"]);
		expect(of(sub, "tool-result")[0]?.toolCallId).toBe("toolu_sub_read1");
	});

	it("the agentId of a record wins over the default lane", () => {
		const parsed = parseRecord(
			{
				type: "assistant",
				agentId: "zz1",
				uuid: "x",
				message: { id: "m", content: [{ type: "text", text: "hi" }] },
			},
			"main",
		);
		expect(parsed.events[0]?.lane).toBe("zz1");
	});

	it("an agent id outside the id shape is no agent: not a lane, not a tool result's agent", () => {
		for (const bad of ["__proto__", "constructor", "a/b", "../x", "a.b", ""]) {
			const parsed = parseRecord(
				{
					type: "assistant",
					agentId: bad,
					isSidechain: true,
					uuid: "x",
					message: { id: "m", content: [{ type: "text", text: "hi" }] },
				},
				"main",
			);
			expect(parsed.events[0]?.lane, bad).toBe("sidechain");
			const result = parseRecord(
				{
					type: "user",
					uuid: "u",
					message: {
						content: [
							{ type: "tool_result", tool_use_id: "t1", content: "ok" },
						],
					},
					toolUseResult: { agentId: bad },
				},
				"main",
			);
			const r = result.events.find((e) => e.kind === "tool-result");
			expect(r && "agentId" in r, bad).toBe(false);
		}
	});

	it("cuts a big tool result and says so", () => {
		const big = "x".repeat(MAX_RESULT + 500);
		const parsed = parseRecord({
			type: "user",
			uuid: "u",
			message: {
				content: [{ type: "tool_result", tool_use_id: "t1", content: big }],
			},
		});
		const [result] = parsed.events;
		expect(result?.kind).toBe("tool-result");
		if (result?.kind === "tool-result") {
			expect(result.truncated).toBe(true);
			expect(result.text.length).toBeLessThan(MAX_RESULT + 100);
		}
	});

	it("marks a result that Claude Code saved to a file as truncated", () => {
		const parsed = parseRecord({
			type: "user",
			uuid: "u",
			message: {
				content: [
					{
						type: "tool_result",
						tool_use_id: "t1",
						content:
							"<persisted-output>\nOutput too large (15.8KB). Full output saved to: /x/y.txt\n</persisted-output>",
					},
				],
			},
		});
		expect(parsed.events[0]).toMatchObject({
			kind: "tool-result",
			truncated: true,
		});
	});

	it("shows an interruption as a warning notice", () => {
		const parsed = parseRecord({
			type: "user",
			uuid: "u",
			message: { content: "[Request interrupted by user]" },
		});
		expect(parsed.events[0]).toMatchObject({
			kind: "notice",
			tone: "warn",
			text: "Request interrupted by user",
		});
	});

	it("drops a message that is only a system reminder", () => {
		const parsed = parseRecord({
			type: "user",
			uuid: "u",
			message: { content: "<system-reminder>be nice</system-reminder>" },
		});
		expect(parsed.events).toEqual([]);
	});

	it("counts images but never copies their bytes", () => {
		const parsed = parseRecord({
			type: "user",
			uuid: "u",
			message: {
				content: [
					{ type: "text", text: "look" },
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data: "AAAA" },
					},
				],
			},
		});
		expect(parsed.events[0]).toMatchObject({
			kind: "user-message",
			text: "look",
			images: 1,
		});
		expect(JSON.stringify(parsed.events)).not.toContain("AAAA");
	});
});

describe("stripAnsi", () => {
	it("removes colors, cursor moves, OSC titles and stray control characters, keeps text and newlines", () => {
		const dirty =
			"\x1b[31mred\x1b[0m \x1b[2Kline\n\x1b]0;title\x07tab\there\x07\x00";
		expect(stripAnsi(dirty)).toBe("red line\ntab\there");
	});
});

describe("hardening", () => {
	it("caps a huge tool input deeply", () => {
		// a 5 MB line would be dropped by MAX_LINE before it got here; the cap must hold for what a line can carry
		const big = "x".repeat(1_500_000);
		const line = JSON.stringify({
			type: "assistant",
			uuid: "a-1",
			timestamp: "t",
			message: {
				id: "m",
				content: [
					{
						type: "tool_use",
						id: "toolu_1",
						name: "Write",
						input: {
							file_path: "/w/f",
							content: big,
							nested: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } },
						},
					},
				],
			},
		});
		const call = parseLine(line).events.find((e) => e.kind === "tool-call");
		const json = JSON.stringify(call);
		expect(json.length).toBeLessThan(MAX_INPUT_CHARS + 2_000);
		expect((call as { input: { content: string } }).input.content).toMatch(
			/\[\.\.\. \d+ more characters\]$/,
		);
		expect(json).toContain("[nested too deep]");
		expect((call as { input: { file_path: string } }).input.file_path).toBe(
			"/w/f",
		);
	});

	it("keeps 100 array items and 100 object keys, then says how many more", () => {
		const input = {
			list: Array.from({ length: 150 }, (_, i) => `i${i}`),
			map: Object.fromEntries(
				Array.from({ length: 130 }, (_, i) => [`k${i}`, i]),
			),
		};
		const parsed = parseRecord({
			type: "assistant",
			uuid: "a-1",
			message: {
				id: "m",
				content: [{ type: "tool_use", id: "t1", name: "X", input }],
			},
		});
		const call = parsed.events[0] as {
			input: { list: unknown[]; map: Record<string, unknown> };
		};
		expect(call.input.list).toHaveLength(101);
		expect(call.input.list[100]).toBe("[50 more items]");
		expect(Object.keys(call.input.map)).toHaveLength(101);
		expect(call.input.map["…"]).toBe("30 more keys");
	});

	it("turns every string past the character budget into a marker, and keys past it into a count", () => {
		const input = Object.fromEntries(
			Array.from({ length: 10 }, (_, i) => [`k${i}`, "y".repeat(15_000)]),
		);
		const parsed = parseRecord({
			type: "assistant",
			uuid: "a-1",
			message: {
				id: "m",
				content: [{ type: "tool_use", id: "t1", name: "X", input }],
			},
		});
		const kept = (parsed.events[0] as { input: Record<string, string> }).input;
		// the budget runs out inside the third value (a string is cut to what is left); later keys are counted, not listed
		expect(Object.values(kept).some((v) => v.length < 15_000)).toBe(true);
		expect(kept["…"]).toMatch(/more keys$/);
		expect(JSON.stringify(kept).length).toBeLessThan(MAX_INPUT_CHARS + 2_000);
	});

	it("strips ANSI and control characters from assistant text and thinking, keeps newlines and tabs", () => {
		const parsed = parseRecord({
			type: "assistant",
			uuid: "a-1",
			message: {
				id: "m",
				content: [
					{ type: "text", text: "a\u001b[31mb\u0007c\n\td" },
					{ type: "thinking", thinking: "a\u001b[31mb\u0007c\n\td" },
				],
			},
		});
		const texts = parsed.events.flatMap((e) =>
			e.kind === "assistant-text" || e.kind === "assistant-thinking"
				? [e.text]
				: [],
		);
		expect(texts).toEqual(["abc\n\td", "abc\n\td"]);
	});

	it("reads a redacted thinking block as a collapsed row without its data", () => {
		const parsed = parseRecord({
			type: "assistant",
			uuid: "a-1",
			message: {
				id: "m",
				content: [{ type: "redacted_thinking", data: "secret" }],
			},
		});
		expect(parsed.events[0]).toMatchObject({
			kind: "assistant-thinking",
			redacted: true,
			text: "",
		});
		expect(JSON.stringify(parsed.events)).not.toContain("secret");
	});

	it("puts a sidechain record without agentId in the sidechain lane, never in main", () => {
		const parsed = parseRecord({
			type: "user",
			isSidechain: true,
			uuid: "u-1",
			message: { content: "hi" },
		});
		expect(parsed.events[0]?.lane).toBe(SIDECHAIN_LANE);
	});

	it("reads the legacy fixture: summary title, Task tool, no origin, user-form local command, string content", () => {
		const list = events("session-legacy.jsonl");
		expect(
			list.find((e) => e.kind === "session-meta" && e.title),
		).toMatchObject({ title: "legacy title" });
		expect(list.find((e) => e.kind === "tool-call")).toMatchObject({
			name: "Task",
		});
		expect(list.find((e) => e.kind === "user-message")).toMatchObject({
			origin: "unknown",
			text: "hello from an old version",
		});
		expect(list.filter((e) => e.kind === "local-command")).toHaveLength(1);
		expect(list.some((e) => e.lane !== "main")).toBe(true);
		expect(
			list.filter((e) => e.lane === "main" && e.kind === "user-message"),
		).toHaveLength(1);
	});

	it("carries the record version", () => {
		expect(parseLine(lines("session-basic.jsonl")[2] as string).version).toBe(
			"2.1.349",
		);
		expect(
			parseRecord({ type: "user", uuid: "u", version: "x".repeat(40) }).version,
		).toBeUndefined();
	});
});

describe("agent teams (Claude Code 2.1.353)", () => {
	const home = (name: string) =>
		readFileSync(join(dir, "team/.claude/projects/-work-team", name), "utf8")
			.split("\n")
			.filter(Boolean);
	const record = (text: string) =>
		JSON.stringify({
			type: "user",
			uuid: "u1",
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: text },
		});

	it("reads the colour of a teammate message, only from the palette", () => {
		const one = parseLine(
			record(
				'<teammate-message teammate_id="scout" color="green">ok</teammate-message>',
			),
		).events[0];
		expect(one).toMatchObject({
			origin: "teammate",
			from: "scout",
			color: "green",
		});
		const bad = parseLine(
			record(
				'<teammate-message teammate_id="scout" color="x onload">ok</teammate-message>',
			),
		).events[0];
		expect(bad).toMatchObject({ from: "scout" });
		expect(bad).not.toHaveProperty("color");
	});

	it("reads a task notification as a task-notice with its ids", () => {
		const e = home("33333333-3333-4333-8333-333333333333.jsonl")
			.flatMap((l) => parseLine(l).events)
			.find((x) => x.kind === "task-notice");
		expect(e).toMatchObject({
			taskId: "a11111111111111111",
			toolUseId: "toolu_plain1",
			status: "completed",
			summary: 'Agent "echo check" completed',
		});
	});

	it("keeps only well-formed ids in a task-notice and cuts the text", () => {
		const e = parseLine(
			record(
				`<task-notification><task-id>../x</task-id><tool-use-id>a b</tool-use-id><status>${"s".repeat(100)}</status><summary>${"y".repeat(900)}</summary></task-notification>`,
			),
		).events[0];
		expect(e).toMatchObject({ kind: "task-notice" });
		expect(e).not.toHaveProperty("taskId");
		expect(e).not.toHaveProperty("toolUseId");
		expect((e as { status: string }).status).toHaveLength(40);
		expect((e as { summary: string }).summary.length).toBeLessThanOrEqual(500);
	});

	it("a record Claude Code marks as a task notification is a notice even without the tag, and never shows markup", () => {
		const events = parseLine(
			JSON.stringify({
				type: "user",
				uuid: "u9",
				timestamp: "2026-01-01T00:00:00.000Z",
				origin: { kind: "task-notification" },
				message: {
					role: "user",
					content: "<output-file>/tmp/x/tasks/a.output</output-file> finished",
				},
			}),
		).events;
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ kind: "task-notice", status: "" });
		const summary = (events[0] as { summary: string }).summary;
		expect(summary).not.toContain("<");
	});

	const untagged = (content: string) =>
		parseLine(
			JSON.stringify({
				type: "user",
				uuid: "u10",
				timestamp: "2026-01-01T00:00:00.000Z",
				origin: { kind: "task-notification" },
				message: { role: "user", content },
			}),
		).events;

	it("an untagged notification keeps its status, so a failed one is not shown as finished", () => {
		const events = untagged(
			"<task-id>abc123</task-id><output-file>/tmp/x/a.output</output-file><status>failed</status><summary>Background command build failed</summary>",
		);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			kind: "task-notice",
			status: "failed",
			summary: "Background command build failed",
		});
	});

	it("an unclosed or cut element of an untagged notification never leaves a path or result text", () => {
		const unclosed = untagged(
			"Task done <output-file>/tmp/x/a.output and more words",
		)[0] as { summary: string };
		expect(unclosed.summary).toBe("Task done");
		const cut = untagged(
			`<summary>all good</summary><result>${"R".repeat(25_000)}</result>`,
		)[0] as { summary: string };
		expect(cut.summary).toBe("all good");
		expect(cut.summary).not.toContain("R");
		const noCloser = untagged(
			`<status>completed</status><summary>ok</summary><result>${"R".repeat(25_000)}`,
		)[0] as { summary: string; status: string };
		expect(noCloser.status).toBe("completed");
		expect(noCloser.summary).toBe("ok");
	});

	it("each notification of one record is its own notice", () => {
		const one = (n: number) =>
			`<task-notification><task-id>t${n}</task-id><status>completed</status><summary>job ${n}</summary></task-notification>`;
		const events = parseLine(record(`${one(1)}\n${one(2)}`)).events;
		expect(events.map((e) => e.kind)).toEqual(["task-notice", "task-notice"]);
		expect(events.map((e) => (e as { summary: string }).summary)).toEqual([
			"job 1",
			"job 2",
		]);
		expect(new Set(events.map((e) => e.id)).size).toBe(2);
	});

	it("text the owner typed that mentions the tag stays a user message", () => {
		const events = parseLine(
			JSON.stringify({
				type: "user",
				uuid: "u8",
				timestamp: "2026-01-01T00:00:00.000Z",
				origin: { kind: "human" },
				message: {
					role: "user",
					content:
						"what is <task-notification><summary>x</summary></task-notification> ?",
				},
			}),
		).events;
		expect(events.map((e) => e.kind)).toEqual(["user-message"]);
	});

	it("a queued notification is not a queued message of the owner", () => {
		const parsed = parseLine(
			JSON.stringify({
				type: "queue-operation",
				operation: "enqueue",
				timestamp: "2026-01-01T00:00:00.000Z",
				content:
					"<task-notification><status>completed</status><summary>x</summary></task-notification>",
			}),
		);
		expect(parsed.events).toEqual([]);
	});

	it("a teammate's own transcript parses in the lane it is given", () => {
		const events = home("44444444-4444-4444-8444-444444444444.jsonl").flatMap(
			(l) => parseLine(l, "44444444-4444-4444-8444-444444444444").events,
		);
		expect(events.length).toBeGreaterThan(3);
		expect(new Set(events.map((e) => e.lane))).toEqual(
			new Set(["44444444-4444-4444-8444-444444444444"]),
		);
	});
});

describe("parseOversizeHead", () => {
	it("recovers the tool call of an oversize Write line from its head", () => {
		const head = `{"parentUuid":"p","type":"assistant","timestamp":"2026-01-02T00:00:00.000Z","message":{"id":"m","content":[{"type":"tool_use","id":"toolu_W1","name":"Write","input":{"file_path":"/w/f","content":"xxxx`;
		expect(parseOversizeHead(head, 5_000_000)).toEqual([
			expect.objectContaining({
				kind: "tool-call",
				id: "toolu_W1",
				name: "Write",
				input: null,
				oversize: { bytes: 5_000_000 },
				lane: "main",
				at: "2026-01-02T00:00:00.000Z",
			}),
		]);
	});

	it("recovers the result id of an oversize tool result and ignores a sidechain head", () => {
		const head = `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_R1","content":"yyyy`;
		expect(parseOversizeHead(head, 3_000_000)).toEqual([
			expect.objectContaining({
				kind: "tool-result",
				toolCallId: "toolu_R1",
				text: "",
				isError: false,
				truncated: true,
				images: 0,
				oversize: { bytes: 3_000_000 },
			}),
		]);
		expect(
			parseOversizeHead(`{"isSidechain":true,${head.slice(1)}`, 3_000_000),
		).toEqual([]);
	});

	it("reads at most 32 events and nothing from a head that names no tool", () => {
		const many = Array.from(
			{ length: 50 },
			(_, i) => `{"type":"tool_use","id":"toolu_${i}","name":"Read","input":`,
		).join("");
		expect(parseOversizeHead(many, 9)).toHaveLength(32);
		expect(parseOversizeHead('{"type":"assistant","message":', 9)).toEqual([]);
	});
});

describe("capInput bounds the keys too", () => {
	it("100 keys of 200 characters on every one of 6 levels cannot pass nearly whole", () => {
		const keys = Array.from(
			{ length: 100 },
			(_, i) => `${String(i).padStart(3, "0")}${"k".repeat(197)}`,
		);
		// each level shares its child: a tree of 100^6 entries that costs nothing to build and everything to walk whole
		let level: unknown = "leaf";
		for (let d = 0; d < 6; d++) {
			const child = level;
			level = Object.fromEntries(keys.map((k) => [k, child]));
		}
		const capped = capInput(level);
		const size = JSON.stringify(capped).length;
		expect(size).toBeLessThan(MAX_INPUT_CHARS + 2_000);
		expect(size).toBeGreaterThan(1_000);
		expect(JSON.stringify(capped)).toContain("more keys");
	});

	it("many empty entries are bounded as well, and a small input is unchanged", () => {
		const wide = Array.from({ length: 100 }, () =>
			Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => 1)),
		);
		const out = JSON.stringify(capInput(wide));
		expect(out.length).toBeLessThan(MAX_INPUT_CHARS + 2_000);
		const small = { command: "ls -la", flags: ["a", "b"], nested: { n: 1 } };
		expect(capInput(small)).toEqual(small);
	});
});

describe("caps and the cut flag", () => {
	const long = "z".repeat(25_000);
	const assistantLine = JSON.stringify({
		type: "assistant",
		uuid: "u1",
		message: {
			id: "m1",
			content: [
				{ type: "text", text: long },
				{ type: "thinking", thinking: long },
				{ type: "text", text: "short" },
			],
		},
	});

	it("marks a text the view cut, and only that", () => {
		const events = parseLine(assistantLine).events;
		const [first, second, third] = events;
		expect(first).toMatchObject({ kind: "assistant-text", cut: true });
		expect(second).toMatchObject({ kind: "assistant-thinking", cut: true });
		expect(third).not.toHaveProperty("cut");
		expect((first as { text: string }).text.length).toBeLessThan(25_000);
	});

	it("keeps the whole text under bigger caps", () => {
		const caps = { ...VIEW_CAPS, text: 2_000_000 };
		const [first] = parseLine(assistantLine, "main", caps).events;
		expect(first).toMatchObject({ text: long });
		expect(first).not.toHaveProperty("cut");
	});

	it("takes the saved file name of a persisted output only from a path of the right shape", () => {
		const A = "11111111-1111-4111-8111-111111111111";
		const line = (path: string) =>
			JSON.stringify({
				type: "user",
				uuid: "u2",
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_1",
							content: `<persisted-output>\nOutput too large (15.8KB). Full output saved to: ${path}\n</persisted-output>`,
						},
					],
				},
			});
		const view = (path: string) => {
			const result = parseLine(line(path)).events[0];
			return result?.kind === "tool-result" ? result.view : undefined;
		};
		expect(
			view(`/home/u/.claude/projects/-w/${A}/tool-results/b1.txt`),
		).toEqual({
			savedName: "b1.txt",
		});
		expect(view("/x")).toBeUndefined();
		expect(
			view(`/home/u/.claude/projects/-w/${A}/tool-results/.x`),
		).toBeUndefined();
	});
});
