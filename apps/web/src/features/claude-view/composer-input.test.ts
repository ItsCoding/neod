import { describe, expect, it } from "vitest";
import { opensScreen, parseComposerInput } from "./composer-input";

describe("parseComposerInput", () => {
	it("reads composer input as a command when it starts with a slash", () => {
		expect(parseComposerInput("/model sonnet")).toEqual({
			kind: "command",
			command: "model",
			args: "sonnet",
		});
		expect(parseComposerInput("/usage")).toEqual({
			kind: "command",
			command: "usage",
			args: "",
		});
		expect(parseComposerInput("  /fc:run  a b  ")).toEqual({
			kind: "command",
			command: "fc:run",
			args: "a b",
		});
		expect(parseComposerInput("hello /x")).toEqual({
			kind: "prompt",
			text: "hello /x",
		});
		expect(parseComposerInput("/")).toEqual({
			kind: "command",
			command: "",
			args: "",
		});
	});
});

describe("opensScreen", () => {
	it("is true for what draws on the terminal screen only, and false for what answers in the transcript", () => {
		for (const name of ["status", "help", "mcp", "config", "diff", "doctor"])
			expect(opensScreen(name), name).toBe(true);
		// a name that is not a built-in is a plugin or skill command: it may open anything
		expect(opensScreen("forecast")).toBe(true);
		expect(opensScreen("fc:run", "x")).toBe(true);
		// the panels of Claude Code 2.1.353: /usage and /cost, and /model while it has no name to switch to
		expect(opensScreen("usage")).toBe(true);
		expect(opensScreen("cost")).toBe(true);
		expect(opensScreen("model")).toBe(true);
		expect(opensScreen("model", "   ")).toBe(true);
		expect(opensScreen("model", "sonnet")).toBe(false);
		for (const name of ["compact", "clear", "context", "effort", "rename"])
			expect(opensScreen(name), name).toBe(false);
	});
});
