import { randomBytes } from "node:crypto";
import { APICallError, type ModelMessage, tool } from "ai";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { TOO_MANY_SCREENSHOTS } from "./messages.js";
import { ToolFailure } from "./registry.js";
import {
	ANTHROPIC_KEY_SECRET,
	createRunner,
	describeError,
	keyFromSecrets,
	RequestTooLarge,
	STOPPED_TOOL,
	TOOL_FAILED,
} from "./runner.js";

/** A tool message with a text result, and one with a text and a picture, of the tool `name`. */
const resultOf = (name: string, picture: boolean): ModelMessage[] => [
	{
		role: "assistant",
		content: [
			{
				type: "tool-call",
				toolCallId: `id-${name}`,
				toolName: name,
				input: {},
			},
		],
	},
	{
		role: "tool",
		content: [
			{
				type: "tool-result",
				toolCallId: `id-${name}`,
				toolName: name,
				output: picture
					? {
							type: "content",
							value: [
								{ type: "text", text: "screen" },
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
	},
];

describe("the request the runner builds (no fake server: the body as sent)", () => {
	/** Runs once with the given tools and history, against a `fetch` that records the body and answers 400. */
	async function bodyOf(
		tools: string[],
		messages: ModelMessage[],
		screenshotTools: string[],
	) {
		const bodies: Record<string, unknown>[] = [];
		const runner = createRunner({
			apiKey: () => "sk-test",
			baseURL: "http://127.0.0.1:1/v1",
			fetch: async (_input, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return new Response(
					JSON.stringify({
						error: { type: "invalid_request_error", message: "stop" },
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			},
		});
		const handle = runner.run({
			model: "claude-sonnet-5-6",
			system: "rules",
			messages,
			tools: Object.fromEntries(
				tools.map((name) => [
					name,
					tool({
						description: name,
						inputSchema: z.object({}),
						execute: async () => "x",
					}),
				]),
			),
			screenshotTools,
			abortSignal: new AbortController().signal,
			maxSteps: 3,
			onStep: () => undefined,
			onUsage: () => undefined,
			log: () => undefined,
		});
		await handle.outcome;
		return bodies[0];
	}

	test("a history with pictures is cleared although no screen tool is registered (the machines feature is off)", async () => {
		const body = await bodyOf(
			["host_status"],
			[
				{ role: "user", content: "go" },
				...resultOf("computer", true),
				...resultOf("host_status", false),
				{ role: "user", content: "go on" },
			],
			[],
		);
		expect(body?.context_management).toEqual({
			edits: [
				{
					type: "clear_tool_uses_20250919",
					trigger: { type: "tool_uses", value: 10 },
					keep: { type: "tool_uses", value: 6 },
					exclude_tools: ["host_status"],
				},
			],
		});
	});

	test("without a flagged tool and without pictures in the history there is no edit", async () => {
		const body = await bodyOf(
			["host_status"],
			[{ role: "user", content: "go" }, ...resultOf("host_status", false)],
			[],
		);
		expect(body).not.toHaveProperty("context_management");
	});
});

describe("describeError", () => {
	const apiError = (statusCode: number, responseBody: string) =>
		new APICallError({
			message: "raw",
			url: "https://api.anthropic.com/v1/messages",
			requestBodyValues: { secret: "never shown" },
			statusCode,
			responseBody,
		});

	test("the API's own message when it has one", () => {
		expect(
			describeError(
				apiError(
					400,
					JSON.stringify({ error: { message: "credit balance is too low" } }),
				),
			),
		).toBe("credit balance is too low");
	});

	test("a refusal for data retention says what to do, and offers Sonnet", () => {
		const refused = apiError(
			400,
			JSON.stringify({
				error: {
					type: "invalid_request_error",
					message:
						"In order to access this model, your organization or workspace must have data retention enabled.",
				},
			}),
		);
		expect(describeError(refused, "claude-opus-5-6")).toBe(
			"Opus 5.6 needs Anthropic to keep what you send for 30 days, and your account does not allow that. Choose Sonnet 5.6 instead.",
		);
		// another model: the API's own words, never an offer of the model in use
		expect(describeError(refused, "claude-sonnet-5-6")).toContain(
			"In order to access this model",
		);
	});

	test("a status sentence when the body says nothing usable, and nothing of the request", () => {
		expect(describeError(apiError(529, "<html>overloaded</html>"))).toBe(
			"The model call failed (status 529).",
		);
		expect(describeError(apiError(500, ""))).not.toContain("never shown");
	});

	test("an error wrapped by the SDK's retry is read through, a ToolFailure speaks for itself, anything else is generic", () => {
		expect(
			describeError({
				lastError: apiError(
					429,
					JSON.stringify({ error: { message: "slow down" } }),
				),
			}),
		).toBe("slow down");
		expect(describeError(new ToolFailure("no such machine"))).toBe(
			"no such machine",
		);
		expect(describeError(new Error("ENOENT /secret/path"))).toBe(
			"The model call failed.",
		);
		// A request that was not sent for its size says so in the owner's words, also when the SDK wrapped it.
		expect(describeError(new RequestTooLarge(81, 10))).toBe(
			TOO_MANY_SCREENSHOTS,
		);
		expect(describeError({ lastError: new RequestTooLarge(81, 10) })).toBe(
			TOO_MANY_SCREENSHOTS,
		);
	});
});

describe("the fixed sentences", () => {
	test("are the ones the spec names", () => {
		expect(TOOL_FAILED).toBe("The tool failed.");
		expect(STOPPED_TOOL).toBe("[stopped by the owner before it finished]");
	});
});

describe("keyFromSecrets", () => {
	function setup(key: Buffer | undefined) {
		const db = openDb(":memory:");
		runMigrations(db);
		return new SecretStore(db, key);
	}

	test("reads the key by its name, and nothing before it is set", () => {
		const secrets = setup(randomBytes(32));
		const read = keyFromSecrets(secrets);
		expect(ANTHROPIC_KEY_SECRET).toBe("assistant/anthropic-key");
		expect(read()).toBeUndefined();
		secrets.put(ANTHROPIC_KEY_SECRET, "sk-ant-abc");
		expect(read()).toBe("sk-ant-abc");
	});

	test("without a data key on the host there is no key and no throw", () => {
		expect(keyFromSecrets(setup(undefined))()).toBeUndefined();
	});
});
