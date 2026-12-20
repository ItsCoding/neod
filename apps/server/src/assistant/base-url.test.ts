import { tool } from "ai";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { checkKeyOverHttp } from "./apikey.js";
import { anthropicBaseURL, createRunner } from "./runner.js";

// The run and the key check must talk to the same server, whatever the environment says: the SDK reads ANTHROPIC_BASE_URL when no
// address is passed, and the key check used to ignore it (R6 minor 5).

const DEFAULT = "https://api.anthropic.com/v1";
let saved: string | undefined;
beforeEach(() => {
	saved = process.env.ANTHROPIC_BASE_URL;
	delete process.env.ANTHROPIC_BASE_URL;
});
afterEach(() => {
	if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL;
	else process.env.ANTHROPIC_BASE_URL = saved;
});

/** The URLs a run and a key check ask for, given the options both get. */
async function urls(options: { baseURL?: string }) {
	const asked: string[] = [];
	const send = (async (input: string | URL | Request) => {
		asked.push(
			typeof input === "string"
				? input
				: String((input as URL).href ?? (input as Request).url),
		);
		return new Response(
			JSON.stringify({
				error: { type: "invalid_request_error", message: "stop" },
			}),
			{ status: 400, headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	const runner = createRunner({
		apiKey: () => "sk-test",
		fetch: send,
		...options,
	});
	await runner.run({
		model: "claude-sonnet-5-5",
		system: "rules",
		messages: [{ role: "user", content: "go" }],
		tools: {
			t: tool({
				description: "t",
				inputSchema: z.object({}),
				execute: async () => "x",
			}),
		},
		screenshotTools: [],
		abortSignal: new AbortController().signal,
		maxSteps: 1,
		onStep: () => undefined,
		onUsage: () => undefined,
		log: () => undefined,
	}).outcome;
	const run = asked[0];
	asked.length = 0;
	await checkKeyOverHttp({ fetch: send, ...options })(
		"sk-ant-test-key-0123456789",
	);
	return { run, check: asked[0] };
}

describe("the address of the model API", () => {
	test("the injected address wins, for the run and for the key check, whatever the environment says", async () => {
		process.env.ANTHROPIC_BASE_URL = "http://env.test/v1";
		const seen = await urls({ baseURL: "http://injected.test/v1/" });
		expect(seen.run).toMatch(/^http:\/\/injected\.test\/v1\/messages/);
		expect(seen.check).toBe("http://injected.test/v1/messages/count_tokens");
	});

	test("without an injected address both follow ANTHROPIC_BASE_URL, so they cannot talk to different servers", async () => {
		process.env.ANTHROPIC_BASE_URL = "http://env.test/v1";
		const seen = await urls({});
		expect(seen.run).toMatch(/^http:\/\/env\.test\/v1\/messages/);
		expect(seen.check).toBe("http://env.test/v1/messages/count_tokens");
	});

	test("with neither, both use Anthropic's address; an empty variable counts as unset", async () => {
		for (const value of [undefined, ""]) {
			if (value === undefined) delete process.env.ANTHROPIC_BASE_URL;
			else process.env.ANTHROPIC_BASE_URL = value;
			const seen = await urls({});
			expect(seen.run).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/messages/);
			expect(seen.check).toBe(`${DEFAULT}/messages/count_tokens`);
		}
	});

	test("anthropicBaseURL: injected, then the variable, then the default; no trailing slash", () => {
		expect(anthropicBaseURL("http://a.test/v1//")).toBe("http://a.test/v1");
		process.env.ANTHROPIC_BASE_URL = "http://b.test/v1/";
		expect(anthropicBaseURL()).toBe("http://b.test/v1");
		expect(anthropicBaseURL("http://a.test/v1")).toBe("http://a.test/v1");
		delete process.env.ANTHROPIC_BASE_URL;
		expect(anthropicBaseURL()).toBe(DEFAULT);
	});
});
