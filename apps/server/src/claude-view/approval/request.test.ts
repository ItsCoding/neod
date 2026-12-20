import { describe, expect, it } from "vitest";
import {
	parseHookRequest,
	REPLY_BYTES,
	REQUEST_ID,
	replyLine,
	UUID,
} from "./request.js";

const SID = "11111111-1111-4111-8111-111111111111";
const ID = "1766000000-4242-0123456789ab";

// the line neo-approve.sh builds for the bash() input of plugin/approve.test.ts
const bashLine = (extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		v: 1,
		id: ID,
		event: "PermissionRequest",
		session: SID,
		cwd: "/work/demo",
		tool: "Bash",
		toolUse: "toolu_1",
		input: { command: "npm test", description: "Run the tests" },
		suggestions: [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "npm test" }],
				behavior: "allow",
				destination: "localSettings",
			},
		],
		mode: "default",
		wait: 900,
		...extra,
	});

describe("parseHookRequest", () => {
	it("parses a prototype request line and drops unknown fields", () => {
		const parsed = parseHookRequest(bashLine({ evil: "x", agent: "a1" }));
		expect(parsed).toEqual({
			id: ID,
			event: "PermissionRequest",
			session: SID,
			cwd: "/work/demo",
			tool: "Bash",
			toolUse: "toolu_1",
			input: { command: "npm test", description: "Run the tests" },
			suggestions: [
				{
					type: "addRules",
					rules: [{ toolName: "Bash", ruleContent: "npm test" }],
					behavior: "allow",
					destination: "localSettings",
				},
			],
			mode: "default",
			agent: "a1",
			waitSeconds: 900,
		});
		expect(parsed).not.toHaveProperty("evil");
		expect(REQUEST_ID.test(ID)).toBe(true);
		expect(UUID.test(SID)).toBe(true);
	});

	it("takes the form fields of an Elicitation and a missing input as an empty one", () => {
		const parsed = parseHookRequest(
			JSON.stringify({
				v: 1,
				id: ID,
				event: "Elicitation",
				session: SID,
				mcp: "forms",
				message: "Project key?",
				elicitation: "form",
				schema: { type: "object", properties: {} },
				wait: 5,
			}),
		);
		expect(parsed).toMatchObject({
			event: "Elicitation",
			mcp: "forms",
			message: "Project key?",
			elicitation: "form",
			input: {},
			suggestions: [],
			waitSeconds: 5,
		});
	});

	it("refuses wrong versions, ids, sessions, events and oversize fields", () => {
		const bad: Record<string, unknown>[] = [
			{ v: 2 },
			{ id: "1-2-xyz" },
			{ id: "../../etc" },
			{ session: "../../etc" },
			{ session: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" },
			{ event: "Stop" },
			{ tool: "T".repeat(200) },
			{ mcp: "m".repeat(129) },
			{ agent: "a".repeat(129) },
			{ message: "m".repeat(2001) },
			{ tool: "Ba\u0000sh" },
			{ tool: "Bash\u200b" },
			{ input: [1, 2] },
			{ input: "x" },
			{ wait: 0 },
			{ wait: 3601 },
			{ wait: "900" },
		];
		for (const extra of bad)
			expect(parseHookRequest(bashLine(extra)), JSON.stringify(extra)).toBe(
				null,
			);
		expect(parseHookRequest("not json")).toBe(null);
		expect(parseHookRequest("[]")).toBe(null);
		expect(parseHookRequest("null")).toBe(null);
	});

	it("keeps at most 16 suggestions of an array and none otherwise", () => {
		const many = Array.from({ length: 30 }, (_, i) => ({ type: "x", i }));
		expect(
			parseHookRequest(bashLine({ suggestions: many }))?.suggestions,
		).toHaveLength(16);
		expect(
			parseHookRequest(bashLine({ suggestions: "no" }))?.suggestions,
		).toEqual([]);
	});

	it("drops an elicitation mode and a schema of the wrong kind", () => {
		const parsed = parseHookRequest(
			bashLine({ elicitation: "weird", schema: [1] }),
		);
		expect(parsed).not.toHaveProperty("elicitation");
		expect(parsed).not.toHaveProperty("schema");
	});
});

describe("replyLine", () => {
	it("builds a reply line and refuses one over REPLY_BYTES", () => {
		const answers = Object.fromEntries(
			Array.from({ length: 8 }, (_, i) => [`q${i}`, "a".repeat(500)]),
		);
		const line = replyLine({ v: 1, id: ID, verdict: "allow", answers });
		expect(line.endsWith("\n")).toBe(true);
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(REPLY_BYTES);
		expect(JSON.parse(line)).toMatchObject({ id: ID, verdict: "allow" });
		expect(() =>
			replyLine({
				v: 1,
				id: ID,
				verdict: "allow",
				content: Object.fromEntries(
					Array.from({ length: 5 }, (_, i) => [`f${i}`, "c".repeat(2000)]),
				),
			}),
		).toThrow("The answer is too long to send.");
	});

	it("counts bytes, not characters", () => {
		expect(() =>
			replyLine({
				v: 1,
				id: ID,
				verdict: "deny",
				message: "€".repeat(2700),
			}),
		).toThrow("too long");
	});
});
