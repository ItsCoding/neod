import type { ModelMessage } from "ai";
import { describe, expect, test } from "vitest";
import { ATTACH } from "./attachments/kinds.js";
import {
	CLEAR_AFTER_TOOL_USES,
	KEEP_TOOL_USES,
	MAX_REQUEST_BYTES,
	MAX_REQUEST_IMAGES,
	modelOutputOf,
	NOT_RUN_TOOL,
	partsOfStep,
	requestLoad,
	screenshotClearing,
	toModelMessages,
} from "./messages.js";
import { DENIED_TOOL, STOPPED_TOOL } from "./runner.js";
import type { StoredMessage } from "./store.js";

const png = (n: number) => Buffer.from(`png-${n}`);
const readShot = async (id: string) =>
	id.startsWith("gone") ? undefined : png(Number(id.replace("s", "")));

const row = (
	role: StoredMessage["role"],
	content: StoredMessage["content"],
): StoredMessage => ({
	id: "m",
	chatId: "c",
	parentId: null,
	role,
	content,
	status: "complete",
	runId: null,
	createdAt: 0,
});
const call = (id: string, shotIds: string[] = [], text = `result ${id}`) => ({
	type: "tool-screen",
	toolCallId: id,
	toolName: "screen",
	state: "output-available",
	input: { n: 1 },
	output: { text, shotIds },
});
const imageParts = (messages: ModelMessage[]) =>
	messages.flatMap((message) =>
		message.role === "tool"
			? message.content.flatMap((part) =>
					part.type === "tool-result" && part.output.type === "content"
						? part.output.value.filter((item) => item.type === "file")
						: [],
				)
			: [],
	);

describe("modelOutputOf", () => {
	test("a result without screenshots is its text, fenced as data", async () => {
		expect(
			await modelOutputOf("host_status", { text: "all fine" }, readShot),
		).toEqual({
			type: "text",
			value: '<tool-output name="host_status">\nall fine\n</tool-output>',
		});
	});

	test("the line about neod's mark stands after the fence, only where the result was stored with it", async () => {
		const value = async (hid?: boolean) =>
			(
				(await modelOutputOf(
					"host_shell",
					{ text: "K=[redacted]", ...(hid && { hid }) },
					readShot,
				)) as { value: string }
			).value;
		expect(await value()).toBe(
			'<tool-output name="host_shell">\nK=[redacted]\n</tool-output>',
		);
		expect(await value(true)).toContain(
			"</tool-output>\nneod hid a value above",
		);
	});

	test("screenshots follow the text as PNG pictures, every one of them; a missing file says so", async () => {
		const out = await modelOutputOf(
			"computer",
			{ text: "done", shotIds: ["s1", "s2", "gone3"] },
			readShot,
		);
		expect(out).toEqual({
			type: "content",
			value: [
				{
					type: "text",
					text: '<tool-output name="computer">\ndone\n</tool-output>',
				},
				{
					type: "file",
					mediaType: "image/png",
					data: { type: "data", data: png(1).toString("base64") },
				},
				{
					type: "file",
					mediaType: "image/png",
					data: { type: "data", data: png(2).toString("base64") },
				},
				{ type: "text", text: "[screenshot not available]" },
			],
		});
	});
});

describe("the view of a web call", () => {
	const serverCall = (toolName: string, output: unknown) =>
		partsOfStep([
			{
				type: "tool-call",
				toolCallId: "w1",
				toolName,
				input: {},
				providerExecuted: true,
			},
			{
				type: "tool-result",
				toolCallId: "w1",
				toolName,
				input: {},
				output,
				providerExecuted: true,
			},
		] as never)[0]?.output as { view?: unknown };

	test("a search's is its titles and sites", () => {
		expect(
			serverCall("web_search", [
				{ url: "https://docs.example.com/env?q=1", title: "Variables" },
				{ url: "not an address", title: "<img src=x>" },
			]).view,
		).toEqual({
			kind: "web",
			hits: [
				{ title: "Variables", site: "docs.example.com" },
				{ title: "<img src=x>", site: "" },
			],
		});
	});

	test("a fetched page's is its title and address, a secret in the address hidden", () => {
		expect(
			serverCall("web_fetch", {
				type: "web_fetch_result",
				url: "https://example.com/a?token=abcdef123456",
				content: { title: "A page" },
			}).view,
		).toEqual({
			kind: "pairs",
			pairs: [
				{ name: "Title", value: "A page" },
				{ name: "Address", value: "https://example.com/a?token=[redacted]" },
			],
		});
	});
});

describe("partsOfStep", () => {
	test("stores text, reasoning with its signature, and a call with its result or its error", () => {
		const parts = partsOfStep([
			{
				type: "reasoning",
				text: "think",
				providerMetadata: { anthropic: { signature: "sig" } },
			},
			{ type: "text", text: "I will look." },
			{
				type: "tool-call",
				toolCallId: "t1",
				toolName: "screen",
				input: { a: 1 },
			},
			{ type: "tool-call", toolCallId: "t2", toolName: "disk", input: {} },
			{
				type: "tool-result",
				toolCallId: "t1",
				toolName: "screen",
				input: { a: 1 },
				output: { text: "ok" },
			},
			{
				type: "tool-error",
				toolCallId: "t2",
				toolName: "disk",
				input: {},
				error: new Error("The tool failed."),
			},
			{
				type: "source",
				sourceType: "url",
				id: "x",
				url: "https://example.com",
			},
		] as never);
		expect(parts).toEqual([
			{
				type: "reasoning",
				text: "think",
				providerMetadata: { anthropic: { signature: "sig" } },
			},
			{ type: "text", text: "I will look." },
			{
				type: "tool-screen",
				toolCallId: "t1",
				toolName: "screen",
				state: "output-available",
				outcome: "ran",
				input: { a: 1 },
				output: { text: "ok" },
			},
			{
				type: "tool-disk",
				toolCallId: "t2",
				toolName: "disk",
				state: "output-error",
				outcome: "failed",
				input: {},
				errorText: "The tool failed.",
			},
		]);
	});

	test("a call that nothing answered is stored as not run", () => {
		const parts = partsOfStep([
			{ type: "tool-call", toolCallId: "t1", toolName: "screen", input: {} },
		] as never);
		expect(parts[0]).toMatchObject({
			state: "output-error",
			outcome: "failed",
			errorText: NOT_RUN_TOOL,
		});
	});

	// R5 C1: the page tells "Ran", "Denied" and "Stopped" apart from the stored part, with the input the call had.
	test("a denied call and a stopped call keep their input and say so, a failure is a failure", () => {
		const parts = partsOfStep([
			{
				type: "tool-call",
				toolCallId: "d1",
				toolName: "host_shell",
				input: { command: "rm -rf /tmp/x" },
			},
			{
				type: "tool-result",
				toolCallId: "d1",
				toolName: "host_shell",
				input: { command: "rm -rf /tmp/x" },
				output: { text: DENIED_TOOL, denied: true },
			},
			{
				type: "tool-call",
				toolCallId: "s1",
				toolName: "computer",
				input: { action: "left_click" },
			},
			{
				type: "tool-result",
				toolCallId: "s1",
				toolName: "computer",
				input: { action: "left_click" },
				output: { text: STOPPED_TOOL, stopped: true },
			},
			{
				type: "tool-call",
				toolCallId: "f1",
				toolName: "disk",
				input: { n: 1 },
			},
			{
				type: "tool-result",
				toolCallId: "f1",
				toolName: "disk",
				input: { n: 1 },
				output: { text: "No such disk.", failed: true },
			},
		] as never);
		expect(parts).toEqual([
			{
				type: "tool-host_shell",
				toolCallId: "d1",
				toolName: "host_shell",
				state: "output-available",
				outcome: "denied",
				input: { command: "rm -rf /tmp/x" },
				output: { text: DENIED_TOOL, denied: true },
			},
			{
				type: "tool-computer",
				toolCallId: "s1",
				toolName: "computer",
				state: "output-available",
				outcome: "stopped",
				input: { action: "left_click" },
				output: { text: STOPPED_TOOL, stopped: true },
			},
			{
				type: "tool-disk",
				toolCallId: "f1",
				toolName: "disk",
				state: "output-error",
				outcome: "failed",
				input: { n: 1 },
				errorText: "No such disk.",
			},
		]);
	});

	test("what the model reads of a denied or a stopped call is the same after a reload", async () => {
		const parts = partsOfStep([
			{ type: "tool-call", toolCallId: "d1", toolName: "sh", input: {} },
			{
				type: "tool-result",
				toolCallId: "d1",
				toolName: "sh",
				input: {},
				output: { text: DENIED_TOOL, denied: true },
			},
			{ type: "tool-call", toolCallId: "s1", toolName: "sh", input: {} },
			{
				type: "tool-result",
				toolCallId: "s1",
				toolName: "sh",
				input: {},
				output: { text: STOPPED_TOOL, stopped: true },
			},
		] as never);
		const [, tool] = await toModelMessages([row("assistant", parts)], {
			readShot,
		});
		expect(tool).toEqual({
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "d1",
					toolName: "sh",
					output: {
						type: "text",
						value: `<tool-output name="sh">\n${DENIED_TOOL}\n</tool-output>`,
					},
				},
				{
					type: "tool-result",
					toolCallId: "s1",
					toolName: "sh",
					output: {
						type: "text",
						value: `<tool-output name="sh">\n${STOPPED_TOOL}\n</tool-output>`,
					},
				},
			],
		});
	});
});

describe("toModelMessages", () => {
	test("an assistant row becomes an assistant message and a tool message; thinking goes back with its signature", async () => {
		const messages = await toModelMessages(
			[
				row("user", [{ type: "text", text: "look" }]),
				row("assistant", [
					{
						type: "reasoning",
						text: "hm",
						providerMetadata: { anthropic: { signature: "sig" } },
					},
					{ type: "text", text: "ok" },
					call("t1"),
					{
						...call("t2"),
						state: "output-error",
						errorText: "no such machine",
						output: undefined,
					},
					{ type: "data-step", data: {} },
				]),
			],
			{ readShot },
		);
		expect(messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "look" }] },
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "hm",
						providerOptions: { anthropic: { signature: "sig" } },
					},
					{ type: "text", text: "ok" },
					{
						type: "tool-call",
						toolCallId: "t1",
						toolName: "screen",
						input: { n: 1 },
					},
					{
						type: "tool-call",
						toolCallId: "t2",
						toolName: "screen",
						input: { n: 1 },
					},
				],
			},
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "t1",
						toolName: "screen",
						output: {
							type: "text",
							value: '<tool-output name="screen">\nresult t1\n</tool-output>',
						},
					},
					{
						type: "tool-result",
						toolCallId: "t2",
						toolName: "screen",
						output: { type: "error-text", value: "no such machine" },
					},
				],
			},
		]);
	});

	test("system notes and blank text turn into messages and parts the API accepts", async () => {
		const messages = await toModelMessages(
			[
				row("user", [{ type: "text", text: "hi" }]),
				row("system", [{ type: "text", text: "[date 2026-11-21]" }]),
				row("assistant", [
					{ type: "text", text: "  " },
					{ type: "text", text: "yes" },
				]),
			],
			{ readShot },
		);
		expect(messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "hi" }] },
			{ role: "system", content: "[date 2026-11-21]" },
			{ role: "assistant", content: [{ type: "text", text: "yes" }] },
		]);
	});

	test("every screenshot is read and sent, oldest first, in the history as stored: the API clears the old ones, never this server", async () => {
		const reads: string[] = [];
		const rows = [
			row("user", [{ type: "text", text: "go" }]),
			row("assistant", [call("a", ["s1"])]),
			row("assistant", [call("b", ["s2"])]),
			row("assistant", [call("c", ["s3"])]),
			row("assistant", [call("d", ["s4", "s5"])]),
		];
		const messages = await toModelMessages(rows, {
			readShot: async (id) => {
				reads.push(id);
				return readShot(id);
			},
		});
		expect(reads).toEqual(["s1", "s2", "s3", "s4", "s5"]);
		expect(imageParts(messages)).toHaveLength(5);
		expect(
			imageParts(messages).map((p) =>
				p.type === "file" ? (p.data as { data: string }).data : "",
			),
		).toEqual([1, 2, 3, 4, 5].map((n) => png(n).toString("base64")));
		// Nothing in the messages says that a screenshot was left out.
		expect(JSON.stringify(messages)).not.toMatch(/omitted|cleared/);
	});

	test("a user row with attachments is built by the hook when it has one", async () => {
		const messages = await toModelMessages(
			[
				row("user", [
					{ type: "text", text: "see" },
					{ type: "attachment", id: "a1" },
				]),
			],
			{
				readShot,
				userContent: async () => [{ type: "text", text: "see (with file)" }],
			},
		);
		expect(messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "see (with file)" }] },
		]);
	});
});

/** A tool message with one result: text only, or text and one picture. */
const toolMessage = (toolName: string, picture: boolean): ModelMessage => ({
	role: "tool",
	content: [
		{
			type: "tool-result",
			toolCallId: `${toolName}-1`,
			toolName,
			output: picture
				? {
						type: "content",
						value: [
							{ type: "text", text: "shot" },
							{
								type: "file",
								mediaType: "image/png",
								data: { type: "data", data: "AAAA" },
							},
						],
					}
				: { type: "text", value: "text" },
		},
	],
});

describe("screenshotClearing", () => {
	test("clears after ten tool uses and keeps the newest six (tool uses, not pictures), and excludes every tool that is not flagged", () => {
		expect(CLEAR_AFTER_TOOL_USES).toBe(10);
		expect(KEEP_TOOL_USES).toBe(6);
		expect(
			screenshotClearing({
				tools: ["host_status", "computer", "machine_exec", "machine_wait"],
				screenshotTools: ["computer", "machine_wait"],
				messages: [],
			}),
		).toEqual({
			edits: [
				{
					type: "clear_tool_uses_20250919",
					trigger: { type: "tool_uses", value: 10 },
					keep: { type: "tool_uses", value: 6 },
					excludeTools: ["host_status", "machine_exec"],
				},
			],
		});
	});

	test("the screenshot tools come from the registry flag: any registered tool with it is covered, and one without it is left out of the clearing", () => {
		const edit = screenshotClearing({
			tools: ["computer", "snapshots", "plain"],
			screenshotTools: ["snapshots"],
			messages: [],
		})?.edits[0];
		// `snapshots` carries the flag, so it is cleared; `computer` has no flag here, so it is not.
		expect(edit?.excludeTools).toEqual(["computer", "plain"]);
	});

	test("leaves out the exclusion when every tool returns screenshots", () => {
		expect(
			screenshotClearing({
				tools: ["computer"],
				screenshotTools: ["computer"],
				messages: [],
			})?.edits[0]?.excludeTools,
		).toBeUndefined();
	});

	test("sends no edit when nothing returns screenshots: no flagged tool is registered and the history holds no picture", () => {
		expect(
			screenshotClearing({
				tools: ["host_status", "machine_exec"],
				screenshotTools: [],
				messages: [toolMessage("host_status", false)],
			}),
		).toBeUndefined();
		expect(
			screenshotClearing({ tools: [], screenshotTools: [], messages: [] }),
		).toBeUndefined();
	});

	test("a history with pictures still gets the edit when no screen tool is registered (the machines feature was turned off)", () => {
		const edit = screenshotClearing({
			tools: ["host_status"],
			screenshotTools: [],
			messages: [
				toolMessage("computer", true),
				toolMessage("host_status", false),
			],
		})?.edits[0];
		// `computer` is not registered any more but its result held a picture, so it is cleared and not excluded.
		expect(edit?.excludeTools).toEqual(["host_status"]);
	});

	test("a tool name that only the history knows is excluded unless one of its results holds a picture", () => {
		const edit = screenshotClearing({
			tools: ["computer"],
			screenshotTools: ["computer"],
			messages: [
				toolMessage("old_text_tool", false),
				toolMessage("old_picture_tool", true),
				toolMessage("computer", true),
			],
		})?.edits[0];
		expect(edit?.excludeTools).toEqual(["old_text_tool"]);
	});

	test("a registered tool without the flag is never taken for a screenshot tool because of its history", () => {
		const edit = screenshotClearing({
			tools: ["computer", "plain"],
			screenshotTools: ["computer"],
			messages: [toolMessage("plain", true)],
		})?.edits[0];
		expect(edit?.excludeTools).toEqual(["plain"]);
	});

	test("asks for no cache point and no thinking edit, and uses only names the SDK takes", () => {
		const edit =
			screenshotClearing({
				tools: ["computer"],
				screenshotTools: ["computer"],
				messages: [],
			})?.edits[0] ?? {};
		expect(Object.keys(edit).sort()).toEqual(["keep", "trigger", "type"]);
	});
});

describe("requestLoad", () => {
	const body = (messages: unknown[]) => JSON.stringify({ messages });
	const image = { type: "image", source: { type: "base64", data: "AAAA" } };

	test("counts the pictures in tool results and in user content, and the bytes of the whole body", () => {
		const text = body([
			{ role: "user", content: [{ type: "text", text: "hi" }, image] },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "t",
						content: [{ type: "text", text: "x" }, image, image],
					},
				],
			},
			{ role: "user", content: "plain" },
		]);
		expect(requestLoad(text)).toEqual({
			images: 3,
			bytes: Buffer.byteLength(text),
		});
	});

	test('a text that merely says "type":"image" is not a picture, and a body that is not JSON has none', () => {
		const text = body([
			{ role: "user", content: [{ type: "text", text: '{"type":"image"}' }] },
		]);
		expect(requestLoad(text).images).toBe(0);
		expect(requestLoad("not json")).toEqual({ images: 0, bytes: 8 });
	});

	test("the bounds sit below the API's documented limits (100 pictures, 32 MB)", () => {
		expect(MAX_REQUEST_IMAGES).toBeLessThan(100);
		expect(MAX_REQUEST_BYTES).toBeLessThan(32 * 1024 * 1024);
	});

	test("the attachments alone can never go over the request bound: a chat holds at most MAX_REQUEST_IMAGES pictures (R6 minor 7)", () => {
		expect(ATTACH.chatPictures).toBeLessThanOrEqual(MAX_REQUEST_IMAGES);
		// One message takes at most five files, so a single message is far below the bound.
		expect(ATTACH.perMessage).toBeLessThan(MAX_REQUEST_IMAGES);
	});
});
