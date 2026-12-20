import { describe, expect, it } from "vitest";
import {
	CLAUDE_TOOL_RESULT_PATH,
	checkClaudeRead,
	isClaudeReadPath,
} from "./claude-read.js";

const A = "11111111-1111-4111-8111-111111111111";

describe("the paths the transcript reader serves", () => {
	it("allows a tool-results file of a session and nothing beside it", () => {
		for (const ok of [
			`.claude/projects/-w/${A}/tool-results/a.txt`,
			`.claude/projects/-w/${A}/tool-results/toolu_01AbC-9.json`,
			`.claude/projects/-w/${A}/tool-results/0`,
		])
			expect(CLAUDE_TOOL_RESULT_PATH.test(ok), ok).toBe(true);
		for (const bad of [
			`.claude/projects/-w/${A}/tool-results/../x`,
			`.claude/projects/-w/${A}/tool-results/.hidden`,
			`.claude/projects/-w/${A}/subagents/a.jsonl`,
			`.claude/projects/-w/${A}/tool-results/a b`,
			`.claude/projects/-w/${A}/tool-results/a/b`,
			`.claude/projects/-w/${A}/tool-results/`,
			`.claude/projects/-w/not-a-uuid/tool-results/a.txt`,
			`.claude/projects/../x/${A}/tool-results/a.txt`,
			`.claude/projects/-w/${A}/tool-results/${"a".repeat(129)}`,
			`/home/u/.claude/projects/-w/${A}/tool-results/a.txt`,
		])
			expect(isClaudeReadPath(bad), bad).toBe(false);
	});

	it("checkClaudeRead accepts a tool-results path and still refuses others", () => {
		expect(() =>
			checkClaudeRead({
				path: `.claude/projects/-w/${A}/tool-results/b1.txt`,
				from: 0,
				maxBytes: 1_000,
			}),
		).not.toThrow();
		expect(() =>
			checkClaudeRead({ path: ".claude/settings.json", from: 0, maxBytes: 1 }),
		).toThrow();
	});
});
