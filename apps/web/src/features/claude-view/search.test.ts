import type { ThreadItem, ToolCallItem } from "@neo/server";
import { describe, expect, it } from "vitest";
import { itemSearchText, SEARCH_MIN, searchItems } from "./search";

const base = { at: "t", lane: "main" } as const;
const user = (text: string): ThreadItem => ({
	...base,
	id: `u-${text}`,
	kind: "user-message",
	text,
	origin: "human",
	images: 0,
});
const text = (value: string): ThreadItem => ({
	...base,
	id: `a-${value}`,
	kind: "assistant-text",
	messageId: "m",
	text: value,
});
const thinking = (value: string): ThreadItem => ({
	...base,
	id: `t-${value}`,
	kind: "assistant-thinking",
	messageId: "m",
	text: value,
});
const bash = (command: string, stdout: string): ToolCallItem => ({
	...base,
	id: `b-${command}`,
	kind: "tool-call",
	messageId: "m",
	name: "Bash",
	input: { command },
	status: "done",
	result: {
		at: "t",
		text: "",
		isError: false,
		truncated: false,
		images: 0,
		view: { stdout },
	},
});

describe("searchItems", () => {
	it("finds text in messages, thinking, commands and tool output, case-insensitive", () => {
		const items = [
			user("Deploy the API"),
			thinking("check DEPLOY"),
			bash("ls deploy/", "x"),
			text("nothing"),
			bash("echo hi", "the DEPLOYED output"),
		];
		expect(searchItems(items, "deploy")).toEqual([
			items[0]?.id,
			items[1]?.id,
			items[2]?.id,
			items[4]?.id,
		]);
	});

	it("finds a local command, its output and a tool's name", () => {
		const items: ThreadItem[] = [
			{
				...base,
				id: "c",
				kind: "local-command",
				command: "/model",
				args: "opus",
			},
			{
				...base,
				id: "o",
				kind: "local-command-output",
				text: "Set model to Opus",
			},
			{
				...base,
				id: "g",
				kind: "tool-call",
				messageId: "m",
				name: "mcp__files__list",
				input: {},
				status: "done",
			},
		];
		expect(searchItems(items, "opus")).toEqual(["c", "o"]);
		expect(searchItems(items, "files")).toEqual(["g"]);
	});

	it("finds nothing below SEARCH_MIN characters, trims, and ignores empty rows", () => {
		const items = [text("deploy")];
		expect(SEARCH_MIN).toBe(2);
		expect(searchItems(items, "d")).toEqual([]);
		expect(searchItems(items, " d ")).toEqual([]);
		expect(searchItems(items, "  de  ")).toEqual(["a-deploy"]);
		expect(searchItems(items, "")).toEqual([]);
	});

	it("treats the query as text, not a pattern", () => {
		expect(searchItems([text("a.b"), text("axb")], "a.b")).toHaveLength(1);
		expect(searchItems([text("a(b")], "a(b")).toHaveLength(1);
	});

	it("lower-cases what it searches by", () => {
		expect(itemSearchText(text("MiXed"))).toBe("mixed");
	});
});
