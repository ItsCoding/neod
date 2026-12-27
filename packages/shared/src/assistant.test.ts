import { describe, expect, test } from "vitest";
import {
	AssistantApproval,
	AssistantChat,
	AssistantDataPart,
	AssistantErrorPart,
	AssistantMessage,
	AssistantModel,
	AssistantSettings,
	AssistantUsage,
	AssistantWatchEvent,
	type AutonomyLevel,
	AutonomyLevel as AutonomyLevelSchema,
	ChatState,
	ChosenModel,
	currentModelName,
	decideApproval,
	MemoryEntry,
	RunFailureReason,
	RunState,
	StoredToolOutcome,
	storedModelName,
	type ToolRisk,
	ToolRisk as ToolRiskSchema,
} from "./assistant.js";

describe("decideApproval (spec 2.3)", () => {
	// [risk, level, machine granted, expected]
	const table: Array<[ToolRisk, AutonomyLevel, boolean, "run" | "ask"]> = [
		// read: runs everywhere
		["read", "ask", false, "run"],
		["read", "ask", true, "run"],
		["read", "normal", false, "run"],
		["read", "normal", true, "run"],
		["read", "auto", false, "run"],
		["read", "auto", true, "run"],
		// safe change: asks in Ask only; the grant does not matter
		["safe", "ask", false, "ask"],
		["safe", "ask", true, "ask"],
		["safe", "normal", false, "run"],
		["safe", "normal", true, "run"],
		["safe", "auto", false, "run"],
		["safe", "auto", true, "run"],
		// control (screen input, guest exec, guest file write): asks in Ask; in Normal only with the grant
		["control", "ask", false, "ask"],
		["control", "ask", true, "ask"],
		["control", "normal", false, "ask"],
		["control", "normal", true, "run"],
		["control", "auto", false, "run"],
		["control", "auto", true, "run"],
		// host shell: runs only in Auto; the grant does not matter
		["shell", "ask", false, "ask"],
		["shell", "ask", true, "ask"],
		["shell", "normal", false, "ask"],
		["shell", "normal", true, "ask"],
		["shell", "auto", false, "run"],
		["shell", "auto", true, "run"],
		// always-ask: asks at every level, with or without the grant
		["always", "ask", false, "ask"],
		["always", "ask", true, "ask"],
		["always", "normal", false, "ask"],
		["always", "normal", true, "ask"],
		["always", "auto", false, "ask"],
		["always", "auto", true, "ask"],
	];

	test.each(table)(
		"%s in %s (machine granted: %s) is %s",
		(risk, level, machineGranted, expected) => {
			expect(decideApproval({ level, risk, machineGranted })).toBe(expected);
		},
	);

	test("covers every risk class by every level, with and without a grant", () => {
		const seen = new Set(table.map(([r, l, g]) => `${r}/${l}/${g}`));
		const classes = ToolRiskSchema.options.filter((risk) => risk !== "web");
		for (const risk of classes)
			for (const level of AutonomyLevelSchema.options)
				for (const granted of [false, true])
					expect(seen.has(`${risk}/${level}/${granted}`)).toBe(true);
		expect(table).toHaveLength(
			classes.length * AutonomyLevelSchema.options.length * 2,
		);
	});

	// The web class (web access spec 4.1): [level, machine granted, web granted, expected]. Only the conversation's web grant
	// matters, and only in Normal; the machine grant never lifts it.
	const web: Array<[AutonomyLevel, boolean, boolean, "run" | "ask"]> = [
		["ask", false, false, "ask"],
		["ask", true, false, "ask"],
		["ask", false, true, "ask"],
		["ask", true, true, "ask"],
		["normal", false, false, "ask"],
		["normal", true, false, "ask"],
		["normal", false, true, "run"],
		["normal", true, true, "run"],
		["auto", false, false, "run"],
		["auto", true, false, "run"],
		["auto", false, true, "run"],
		["auto", true, true, "run"],
	];

	test.each(web)(
		"web in %s (machine granted: %s, web granted: %s) is %s",
		(level, machineGranted, webGranted, expected) => {
			expect(
				decideApproval({ level, risk: "web", machineGranted, webGranted }),
			).toBe(expected);
		},
	);

	test("a missing web grant is no grant", () => {
		expect(
			decideApproval({ level: "normal", risk: "web", machineGranted: true }),
		).toBe("ask");
	});

	test("the web grant lifts no other class", () => {
		for (const risk of ["control", "shell", "always"] as const)
			expect(
				decideApproval({
					level: "normal",
					risk,
					machineGranted: false,
					webGranted: true,
				}),
			).toBe("ask");
	});
});

describe("enumerations", () => {
	test("AutonomyLevel and ToolRisk hold the spec's values", () => {
		expect(AutonomyLevelSchema.options).toEqual(["ask", "normal", "auto"]);
		expect(ToolRiskSchema.options).toEqual([
			"read",
			"safe",
			"control",
			"shell",
			"always",
			"web",
		]);
	});

	test("RunState holds the run states; a chat is a run state or idle", () => {
		expect(RunState.options).toEqual([
			"running",
			"waiting",
			"paused",
			"stopping",
			"done",
			"failed",
			"interrupted",
		]);
		expect(RunState.safeParse("idle").success).toBe(false);
		expect(ChatState.safeParse("idle").success).toBe(true);
		expect(ChatState.safeParse("running").success).toBe(true);
		expect(ChatState.safeParse("stopped").success).toBe(false);
	});
});

describe("AssistantSettings", () => {
	test("an empty object gets the spec defaults", () => {
		expect(AssistantSettings.parse({})).toEqual({
			defaultModel: "claude-sonnet-5-6",
			defaultLevel: "normal",
			warnChatUsd: 5,
			warnMonthUsd: 100,
			maxSteps: 150,
			houseRules: "",
		});
	});

	test("keeps values it is given", () => {
		const parsed = AssistantSettings.parse({
			defaultModel: "claude-opus-5-6",
			defaultLevel: "ask",
			warnChatUsd: 2.5,
			warnMonthUsd: 40,
			maxSteps: 30,
			houseRules: "Answer briefly.",
		});
		expect(parsed.defaultModel).toBe("claude-opus-5-6");
		expect(parsed.defaultLevel).toBe("ask");
		expect(parsed.warnChatUsd).toBe(2.5);
		expect(parsed.maxSteps).toBe(30);
		expect(parsed.houseRules).toBe("Answer briefly.");
	});

	test("refuses a model that is not one of the three Anthropic models", () => {
		expect(AssistantSettings.safeParse({ defaultModel: "gpt-5" }).success).toBe(
			false,
		);
		expect(
			AssistantSettings.safeParse({ defaultModel: "claude-haiku-5-5" }).success,
		).toBe(true);
	});

	test("reads an older name of a model as today's, and stores today's under the older name", () => {
		for (const [older, current] of [
			["claude-sonnet-5-5", "claude-sonnet-5-6"],
			["claude-opus-5-5", "claude-opus-5-6"],
		] as const) {
			expect(
				AssistantSettings.parse({ defaultModel: older }).defaultModel,
			).toBe(current);
			expect(ChosenModel.parse(current)).toBe(current);
			expect(currentModelName(older)).toBe(current);
			expect(storedModelName(current)).toBe(older);
			expect(AssistantModel.safeParse(older).success).toBe(false);
		}
		expect(storedModelName("claude-haiku-5-5")).toBe("claude-haiku-5-5");
		expect(currentModelName("__proto__")).toBe("__proto__");
	});

	test("refuses a step limit below one, or one that is not a whole number", () => {
		expect(AssistantSettings.safeParse({ maxSteps: 0 }).success).toBe(false);
		expect(AssistantSettings.safeParse({ maxSteps: 2.5 }).success).toBe(false);
	});

	test("refuses a warning of zero or less", () => {
		expect(AssistantSettings.safeParse({ warnChatUsd: 0 }).success).toBe(false);
		expect(AssistantSettings.safeParse({ warnMonthUsd: -1 }).success).toBe(
			false,
		);
	});
});

describe("AssistantChat", () => {
	const chat = {
		id: "c1",
		title: "Disk check",
		model: "claude-sonnet-5-6",
		level: "normal",
		state: "idle",
		costMicros: 1500,
		needsYou: false,
		grantedMachines: ["debian-1"],
		webGranted: false,
		createdAt: 1,
		updatedAt: 2,
	};

	test("parses a chat", () => {
		expect(AssistantChat.parse(chat)).toEqual(chat);
	});

	test("refuses an unknown level, state or model", () => {
		expect(AssistantChat.safeParse({ ...chat, level: "yolo" }).success).toBe(
			false,
		);
		expect(AssistantChat.safeParse({ ...chat, state: "stopped" }).success).toBe(
			false,
		);
		expect(AssistantChat.safeParse({ ...chat, model: "gpt" }).success).toBe(
			false,
		);
	});

	test("refuses a negative cost", () => {
		expect(AssistantChat.safeParse({ ...chat, costMicros: -1 }).success).toBe(
			false,
		);
	});
});

describe("AssistantMessage", () => {
	const message = {
		id: "m1",
		chatId: "c1",
		parentId: null,
		role: "user",
		content: [{ type: "text", text: "hello" }],
		status: "complete",
		runId: null,
		createdAt: 1,
	};

	test("parses a message whose content is UI message parts", () => {
		expect(AssistantMessage.parse(message)).toEqual(message);
	});

	test("refuses an unknown role, and parts without a type", () => {
		expect(
			AssistantMessage.safeParse({ ...message, role: "tool" }).success,
		).toBe(false);
		expect(
			AssistantMessage.safeParse({ ...message, content: [{ text: "x" }] })
				.success,
		).toBe(false);
	});
});

describe("AssistantUsage", () => {
	const usage = {
		chatId: "c1",
		runId: "r1",
		model: "claude-opus-5-6",
		inputTokens: 100,
		outputTokens: 20,
		cacheWriteTokens: 0,
		cacheReadTokens: 50,
		costMicros: 800,
		createdAt: 1,
	};

	test("parses the tokens and the cost of one model call", () => {
		expect(AssistantUsage.parse(usage)).toEqual(usage);
		expect(AssistantUsage.parse({ ...usage, runId: null }).runId).toBeNull();
	});

	test("refuses a negative token count and a model outside the three", () => {
		expect(
			AssistantUsage.safeParse({ ...usage, inputTokens: -1 }).success,
		).toBe(false);
		expect(AssistantUsage.safeParse({ ...usage, model: "gpt-5" }).success).toBe(
			false,
		);
	});
});

describe("MemoryEntry", () => {
	const entry = {
		id: "k1",
		text: "The NAS is at 192.168.1.20",
		createdAt: 1,
		sourceChatId: "c1",
		sourceTitle: "Network",
		manual: false,
	};

	test("parses an entry the Assistant wrote, and one the owner wrote", () => {
		expect(MemoryEntry.parse(entry)).toEqual(entry);
		expect(
			MemoryEntry.parse({
				...entry,
				sourceChatId: null,
				sourceTitle: null,
				manual: true,
			}).manual,
		).toBe(true);
	});

	test("refuses empty text", () => {
		expect(MemoryEntry.safeParse({ ...entry, text: "" }).success).toBe(false);
	});
});

describe("stream data parts", () => {
	test.each([
		{ type: "data-run-state", data: { chatId: "c1", state: "running" } },
		{
			type: "data-cost",
			data: { chatId: "c1", costMicros: 5, monthMicros: 9 },
		},
		{
			type: "data-console-action",
			data: {
				machine: "vm1",
				kind: "click",
				x: 10,
				y: 20,
				label: "Open menu",
				at: 3,
			},
		},
		{
			type: "data-console-action",
			data: {
				machine: "vm1",
				kind: "type",
				x: null,
				y: null,
				label: "Type text",
				at: 4,
			},
		},
		{
			type: "data-step",
			data: {
				stepNo: 1,
				machine: "vm1",
				shotId: "s1",
				x: 10,
				y: 20,
				label: "Click",
			},
		},
		{
			type: "data-step",
			data: {
				stepNo: 2,
				machine: "vm1",
				shotId: null,
				x: null,
				y: null,
				label: "Wait",
			},
		},
		{
			type: "data-job",
			transient: true,
			data: { toolCallId: "call-1", jobId: "abcdefghijkl" },
		},
	])("accepts $type", (part) => {
		expect(AssistantDataPart.parse(part)).toEqual(part);
	});

	test("the re-auth part and watch event are gone", () => {
		expect(
			AssistantDataPart.safeParse({
				type: "data-reauth",
				data: { chatId: "c1", waiting: true },
			}).success,
		).toBe(false);
		expect(
			AssistantWatchEvent.safeParse({
				type: "reauth",
				chatId: "c1",
				waiting: true,
			}).success,
		).toBe(false);
	});

	test("refuses a part with an unknown type, or a run state that is not one", () => {
		expect(
			AssistantDataPart.safeParse({ type: "data-other", data: {} }).success,
		).toBe(false);
		expect(
			AssistantDataPart.safeParse({
				type: "data-run-state",
				data: { chatId: "c1", state: "idle" },
			}).success,
		).toBe(false);
	});

	test("the step's shot and coordinates are null when there is none", () => {
		expect(
			AssistantDataPart.safeParse({
				type: "data-step",
				data: {
					stepNo: 1,
					machine: "vm1",
					shotId: null,
					x: 1,
					y: 2,
					label: "",
				},
			}).success,
		).toBe(true);
	});
});

describe("AssistantWatchEvent", () => {
	const chat = {
		id: "c1",
		title: "t",
		model: "claude-sonnet-5-6",
		level: "normal",
		state: "running",
		costMicros: 0,
		needsYou: true,
		grantedMachines: [],
		webGranted: false,
		createdAt: 1,
		updatedAt: 1,
	};

	test("parses each event kind", () => {
		const events = [
			{ type: "slot", owner: "c1", state: "waiting" },
			{ type: "slot", owner: null, state: "idle" },
			{ type: "chat", chat },
			{ type: "cost", chatId: "c1", costMicros: 5, monthMicros: 9 },
			{
				type: "approval",
				chatId: "c1",
				approvalId: "a1",
				tool: "host_shell",
				summary: "df -h",
				risk: "shell",
				input: { command: "df -h" },
			},
		];
		for (const event of events)
			expect(AssistantWatchEvent.parse(event)).toEqual(event);
	});

	test("an approval carries the exact input and the machine of the call", () => {
		const event = {
			type: "approval",
			chatId: "c1",
			approvalId: "a1",
			tool: "computer",
			summary: "computer on web01",
			risk: "control",
			machine: "web01",
			input: { action: "type", text: "hunter2 and a long exact text" },
		};
		expect(AssistantWatchEvent.parse(event)).toEqual(event);
		expect(AssistantApproval.parse(event)).toMatchObject({
			machine: "web01",
			input: { action: "type", text: "hunter2 and a long exact text" },
		});
		// A call that acts on no machine has none.
		expect(
			AssistantWatchEvent.safeParse({
				type: "approval",
				chatId: "c1",
				approvalId: "a2",
				tool: "host_shell",
				summary: "df",
				risk: "shell",
				input: { command: "df -h" },
			}).success,
		).toBe(true);
		expect(
			AssistantWatchEvent.safeParse({ ...event, machine: "" }).success,
		).toBe(false);
	});

	test("a card that closed is an event with how it ended", () => {
		for (const answer of ["allow", "deny", "ended"]) {
			const event = {
				type: "approval-closed",
				chatId: "c1",
				approvalId: "a1",
				answer,
			};
			expect(AssistantWatchEvent.parse(event)).toEqual(event);
		}
		expect(
			AssistantWatchEvent.safeParse({
				type: "approval-closed",
				chatId: "c1",
				approvalId: "a1",
				answer: "maybe",
			}).success,
		).toBe(false);
	});

	test("a chat that was removed and the machine of a run are events", () => {
		for (const event of [
			{ type: "chat-removed", chatId: "c1" },
			{ type: "machine", chatId: "c1", machine: "web01" },
			{ type: "machine", chatId: "c1", machine: null },
		])
			expect(AssistantWatchEvent.parse(event)).toEqual(event);
		expect(
			AssistantWatchEvent.safeParse({ type: "chat-removed", chatId: "" })
				.success,
		).toBe(false);
	});

	test("the approval data part names the call and how it ended", () => {
		for (const state of ["pending", "allowed", "denied", "ended"]) {
			const part = {
				type: "data-approval",
				data: { chatId: "c1", approvalId: "a1", state },
			};
			expect(AssistantDataPart.parse(part)).toEqual(part);
		}
		expect(
			AssistantDataPart.safeParse({
				type: "data-approval",
				data: { chatId: "c1", approvalId: "a1", state: "maybe" },
			}).success,
		).toBe(false);
	});

	test("a stored tool part has one of four outcomes", () => {
		expect(StoredToolOutcome.options).toEqual([
			"ran",
			"denied",
			"stopped",
			"failed",
		]);
	});

	test("a stored failure part has a reason and a fixed sentence", () => {
		const part = {
			type: "error",
			reason: "model-error",
			message: "The model call failed.",
			text: "",
		};
		expect(AssistantErrorPart.parse(part)).toEqual(part);
		expect(
			AssistantErrorPart.safeParse({ ...part, reason: "other" }).success,
		).toBe(false);
	});

	test("the failure reasons are the six the server stores, request-too-large and model-refused included", () => {
		expect(RunFailureReason.options).toEqual([
			"step-limit",
			"output-limit",
			"model-error",
			"request-too-large",
			"no-key",
			"model-refused",
		]);
		const refused = {
			type: "error",
			reason: "model-refused",
			message:
				"The model declined to continue. Rephrase your request or start a new chat.",
			text: "",
		};
		expect(AssistantErrorPart.parse(refused)).toEqual(refused);
		const part = {
			type: "error",
			reason: "request-too-large",
			message:
				"This chat has too many screenshots or files to continue. Start a new chat.",
			text: "",
		};
		expect(AssistantErrorPart.parse(part)).toEqual(part);
	});

	test("refuses an approval with a risk outside the five classes", () => {
		expect(
			AssistantWatchEvent.safeParse({
				type: "approval",
				chatId: "c1",
				approvalId: "a1",
				tool: "x",
				summary: "x",
				risk: "root",
			}).success,
		).toBe(false);
	});
});
