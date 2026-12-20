import { describe, expect, it } from "vitest";
import { displayOf } from "./display.js";
import { dangerFlags, unknownFields } from "./fields.js";
import { classify } from "./policy.js";
import type { HookRequest } from "./request.js";

const SID = "11111111-1111-4111-8111-111111111111";
const req = (tool: string, input: Record<string, unknown>): HookRequest => ({
	id: "1766000000-4242-0123456789ab",
	event: "PermissionRequest",
	session: SID,
	tool,
	input,
	suggestions: [],
});
const ctx = { root: "/work/demo", knownHosts: new Set<string>() };

describe("unknownFields", () => {
	it("a tool named like an object property is unknown, not a lookup into Object", () => {
		for (const tool of [
			"__proto__",
			"constructor",
			"toString",
			"hasOwnProperty",
		])
			expect(
				Object.keys(unknownFields(tool, { name: "x", toString: 1 })),
			).toEqual([]);
	});

	it("keeps an own __proto__, constructor or prototype key of the input as an unknown field", () => {
		// JSON.parse makes `__proto__` an own property, as the hook's request line does
		const input = JSON.parse(
			'{"file_path":"/work/demo/a.ts","content":"x","__proto__":{"danger":true},"constructor":1,"prototype":2}',
		) as Record<string, unknown>;
		const extra = unknownFields("Write", input);
		expect(Object.keys(extra).sort()).toEqual([
			"__proto__",
			"constructor",
			"prototype",
		]);
		expect(JSON.stringify(extra)).toContain("__proto__");
		const request = req("Write", input);
		expect(classify(request, ctx).reasons).toContain("unknown-input");
		const shown = displayOf(request);
		expect(shown.ok && shown.display.extra?.text).toContain("__proto__");
	});

	it("keeps an own __proto__ in the input of a question and of an option", () => {
		const input = JSON.parse(
			'{"questions":[{"question":"q","header":"h","options":[{"label":"a","description":"d","__proto__":1}],"multiSelect":false,"__proto__":2}]}',
		) as Record<string, unknown>;
		expect(Object.keys(unknownFields("AskUserQuestion", input)).sort()).toEqual(
			["questions[0].__proto__", "questions[0].options[0].__proto__"],
		);
	});

	it("type-checks the nested fields of a question and its options", () => {
		const input = {
			questions: [
				{
					question: "q",
					header: 5,
					multiSelect: "yes",
					options: [{ label: "a", description: { x: 1 } }, "b"],
				},
			],
		};
		expect(Object.keys(unknownFields("AskUserQuestion", input)).sort()).toEqual(
			[
				"questions[0].header",
				"questions[0].multiSelect",
				"questions[0].options[0].description",
			],
		);
		expect(
			Object.keys(
				unknownFields("AskUserQuestion", {
					questions: [
						{
							question: "q",
							header: "h",
							multiSelect: true,
							options: [{ label: "a", description: "d" }],
						},
					],
				}),
			),
		).toEqual([]);
	});
});

describe("dangerFlags", () => {
	it("still sees a flag in an input with an own __proto__", () => {
		const input = JSON.parse(
			'{"command":"ls","__proto__":{},"dangerouslyDisableSandbox":true}',
		) as Record<string, unknown>;
		expect(dangerFlags(input).map((f) => f.name)).toEqual([
			"dangerouslyDisableSandbox",
		]);
	});
});
