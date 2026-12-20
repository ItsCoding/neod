import { describe, expect, it } from "vitest";
import { agentColor, CLAUDE_AGENT_ID } from "./claude-view.js";

describe("claude-view shared", () => {
	it("agentColor keeps only the palette", () => {
		expect(agentColor("green")).toBe("green");
		expect(agentColor("green;x")).toBeUndefined();
		expect(agentColor("Green")).toBeUndefined();
		expect(agentColor(3)).toBeUndefined();
	});
	it("an agent id is letters, digits, - and _, never a path", () => {
		expect(CLAUDE_AGENT_ID.test("a11111111111111111")).toBe(true);
		for (const bad of ["", "a/b", "a.b", "a b", "a@b", "../x", "a".repeat(129)])
			expect(CLAUDE_AGENT_ID.test(bad), bad).toBe(false);
	});
	it("an agent id is never a name every object already has", () => {
		for (const name of [
			"constructor",
			"__proto__",
			"prototype",
			"toString",
			"valueOf",
			"hasOwnProperty",
		])
			expect(CLAUDE_AGENT_ID.test(name), name).toBe(false);
		expect(CLAUDE_AGENT_ID.test("constructor1")).toBe(true);
		expect(CLAUDE_AGENT_ID.test("my-prototype")).toBe(true);
	});
});
