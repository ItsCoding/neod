import { describe, expect, it } from "vitest";
import { shapeOf, shapeReport } from "./claude-shapes.js";

describe("claude-shapes", () => {
	it("describes keys and types and never a value", () => {
		const report = shapeReport([
			{
				label: "meta",
				jsonl: false,
				text: JSON.stringify({
					description: "SECRET-DESC",
					finished: true,
					agentType: "Explore",
					spawnDepth: 1,
					name: "SECRET-NAME",
				}),
			},
		]);
		expect(report).toContain("meta description: string");
		expect(report).toContain("meta agentType: string =Explore");
		expect(report).toContain("meta finished: boolean =true");
		expect(report).toContain("meta spawnDepth: number");
		expect(report).not.toMatch(/SECRET/);
	});

	it("groups tool inputs and results by tool name and keeps no text", () => {
		const jsonl = [
			{
				type: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "t1",
							name: "TaskCreate",
							input: { subject: "SECRET-S" },
						},
					],
				},
			},
			{
				type: "user",
				message: {
					content: [
						{ type: "tool_result", tool_use_id: "t1", content: "SECRET-TEXT" },
					],
				},
				toolUseResult: { task: { id: "1", subject: "SECRET-S" } },
			},
		]
			.map((r) => JSON.stringify(r))
			.join("\n");
		const report = shapeReport([{ label: "main", jsonl: true, text: jsonl }]);
		expect(report).toContain("tool:TaskCreate.input subject: string");
		expect(report).toContain("tool:TaskCreate.result task.id: string");
		expect(report).toContain("rec:assistant");
		expect(report).not.toMatch(/SECRET/);
	});

	it("describes teammate-message and task-notification wrappers by tag and attribute names only", () => {
		const jsonl = JSON.stringify({
			type: "user",
			message: {
				content: [
					{
						type: "text",
						text: '<teammate-message teammate_id="SECRET" color="green">SECRET</teammate-message>\n<task-notification><task-id>SECRET</task-id><status>SECRET</status></task-notification>',
					},
				],
			},
		});
		const report = shapeReport([{ label: "main", jsonl: true, text: jsonl }]);
		expect(report).toContain("xml:teammate-message attrs=color,teammate_id");
		expect(report).toContain(
			"xml:task-notification attrs= children=status,task-id",
		);
		expect(report).not.toMatch(/SECRET/);
	});

	it("prints no enum value that looks like text", () => {
		const report = shapeReport([
			{
				label: "x",
				jsonl: false,
				text: JSON.stringify({ status: "a sentence with spaces" }),
			},
		]);
		expect(report).toContain("x status: string");
		expect(report).not.toContain("sentence");
	});

	it("does not leak a key that is data", () => {
		const shape = shapeOf({ "/home/user/secret/path": 1, ok: 2 });
		expect([...shape.keys()].join(" ")).not.toContain("secret");
	});
});
