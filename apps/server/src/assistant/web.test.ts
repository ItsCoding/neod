import { createAnthropic } from "@ai-sdk/anthropic";
import { AssistantModel, AutonomyLevel } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { ToolCtx } from "./registry.js";
import { createRegistry } from "./registry.js";
import { webTools } from "./tools/web.js";
import {
	createServerTools,
	SERVER_TOOL_NAMES,
	serverToolVariants,
	WEB_LIMITS,
	webAuditAction,
	webCallOf,
	webOffer,
	webScope,
} from "./web.js";

describe("webScope: where web access comes from (spec 4.1)", () => {
	// [level, conversation grant, run grant, scope]
	const table: Array<
		[AutonomyLevel, boolean, boolean, "auto" | "conversation" | "run" | null]
	> = [
		["ask", false, false, null],
		["ask", true, false, null],
		["ask", false, true, "run"],
		["ask", true, true, "run"],
		["normal", false, false, null],
		["normal", true, false, "conversation"],
		["normal", false, true, "run"],
		["normal", true, true, "run"],
		["auto", false, false, "auto"],
		["auto", true, false, "auto"],
		["auto", false, true, "auto"],
		["auto", true, true, "auto"],
	];
	test.each(table)(
		"%s, conversation grant %s, run grant %s: %s",
		(level, conversationGranted, runGranted, expected) => {
			expect(webScope({ level, conversationGranted, runGranted })).toBe(
				expected,
			);
		},
	);

	test("covers every level with every combination of the two grants", () => {
		expect(table).toHaveLength(AutonomyLevel.options.length * 4);
	});
});

describe("webOffer: the uses the next request may have", () => {
	test("nothing without a scope", () => {
		expect(webOffer(null, { searches: 0, fetches: 0 })).toEqual({
			search: 0,
			fetch: 0,
		});
	});

	test("always 5 while a tool is offered; it leaves when fewer than 5 uses are left", () => {
		expect(webOffer("run", { searches: 0, fetches: 0 })).toEqual({
			search: 5,
			fetch: 5,
		});
		// 15 used of 20: exactly 5 left, still offered; 16 used: 4 left, not offered.
		expect(webOffer("run", { searches: 15, fetches: 16 })).toEqual({
			search: 5,
			fetch: 0,
		});
		expect(webOffer("run", { searches: 17, fetches: 20 })).toEqual({
			search: 0,
			fetch: 0,
		});
		expect(webOffer("auto", { searches: 20, fetches: 19 })).toEqual({
			search: 0,
			fetch: 0,
		});
		expect(webOffer("conversation", { searches: 25, fetches: 99 })).toEqual({
			search: 0,
			fetch: 0,
		});
	});

	test("the limits are 20 and 20, 5 to a request", () => {
		expect(WEB_LIMITS.searchesPerRun).toBe(20);
		expect(WEB_LIMITS.fetchesPerRun).toBe(20);
		expect(WEB_LIMITS.perRequest).toBe(5);
	});
});

describe("serverToolVariants: one function maps a model to its tool versions", () => {
	test.each([
		["claude-opus-5-5", "webSearch_20260209", "webFetch_20260209", true],
		["claude-sonnet-5-5", "webSearch_20260209", "webFetch_20260209", true],
		["claude-haiku-5-5", "webSearch_20250305", "webFetch_20250910", false],
	] as const)("%s", (model, search, fetch, dynamic) => {
		expect(serverToolVariants(model)).toEqual({ search, fetch, dynamic });
	});

	test("every model the Assistant offers has a mapping", () => {
		for (const model of AssistantModel.options)
			expect(serverToolVariants(model).search).toMatch(/^webSearch_/);
	});
});

describe("createServerTools", () => {
	const provider = createAnthropic({ apiKey: "k" });

	test("the tools carry the spec's arguments and read max_uses when asked", () => {
		const limits = { search: 5, fetch: 5 };
		const tools = createServerTools(provider, "claude-sonnet-5-5", limits);
		expect(Object.keys(tools)).toEqual([...SERVER_TOOL_NAMES]);
		const search = tools.web_search as unknown as {
			id: string;
			args: Record<string, unknown>;
		};
		const fetch = tools.web_fetch as unknown as {
			id: string;
			args: Record<string, unknown>;
		};
		expect(search.id).toBe("anthropic.web_search_20260209");
		expect(search.args).toMatchObject({ maxUses: 5 });
		expect(fetch.id).toBe("anthropic.web_fetch_20260209");
		expect(fetch.args).toMatchObject({
			maxUses: 5,
			maxContentTokens: 20_000,
			citations: { enabled: true },
		});
		limits.search = 2;
		limits.fetch = 1;
		expect(search.args.maxUses).toBe(2);
		expect(fetch.args.maxUses).toBe(1);
	});

	test("a model without the dynamic-filtering tools gets the basic ones", () => {
		const tools = createServerTools(provider, "claude-haiku-5-5", {
			search: 5,
			fetch: 5,
		});
		expect((tools.web_search as unknown as { id: string }).id).toBe(
			"anthropic.web_search_20250305",
		);
		expect((tools.web_fetch as unknown as { id: string }).id).toBe(
			"anthropic.web_fetch_20250910",
		);
	});
});

describe("webCallOf and the audit action", () => {
	test("a search is audited by its query, a fetch by its address", () => {
		const search = webCallOf("web_search", { query: "nginx 1.27 changes" });
		const fetch = webCallOf("web_fetch", { url: "https://nginx.org/" });
		expect(search && webAuditAction(search)).toBe(
			"assistant.web.search nginx 1.27 changes",
		);
		expect(fetch && webAuditAction(fetch)).toBe(
			"assistant.web.fetch https://nginx.org/",
		);
	});

	test("the target is one line, without control characters, cut at 200 characters", () => {
		const call = webCallOf("web_search", {
			query: `a\nb\u0000c${"x".repeat(500)}`,
		});
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is that none is left
		expect(call?.target).not.toMatch(/[\u0000-\u001f]/);
		expect(call?.target.length).toBe(200);
	});

	test("anything else the API ran for itself is not a web use", () => {
		expect(webCallOf("code_execution", { code: "print(1)" })).toBeUndefined();
		expect(webCallOf("web_search", undefined)?.target).toBe("");
	});
});

describe("the web_access tool", () => {
	const registry = createRegistry();
	webTools(registry, {});
	const def = registry.tool("web_access");
	const ctx = (status: ReturnType<ToolCtx["web"]["status"]>) =>
		({ web: { status: () => status } }) as unknown as ToolCtx;

	test("is registered, in the web class, with a bounded input", () => {
		expect(def?.risk).toBe("web");
		const input = def?.input;
		expect(input?.safeParse({ reason: "why" }).success).toBe(true);
		expect(
			input?.safeParse({ reason: "why", queries: ["a", "b", "c"] }).success,
		).toBe(true);
		expect(input?.safeParse({ reason: "" }).success).toBe(false);
		expect(input?.safeParse({ reason: "x".repeat(301) }).success).toBe(false);
		expect(
			input?.safeParse({ reason: "why", queries: ["a", "b", "c", "d"] })
				.success,
		).toBe(false);
		expect(
			input?.safeParse({ reason: "why", queries: ["x".repeat(201)] }).success,
		).toBe(false);
	});

	test("says where the access comes from, and what is left", async () => {
		const left = { searchesLeft: 12, fetchesLeft: 20 };
		expect(
			(await def?.execute({ reason: "x" }, ctx({ scope: "run", ...left })))
				?.text,
		).toBe(
			"Web access is on for this run. Use web_search and web_fetch now. Left in this run: 12 searches, 20 fetches.",
		);
		expect(
			(
				await def?.execute(
					{ reason: "x" },
					ctx({ scope: "conversation", ...left }),
				)
			)?.text,
		).toMatch(/^Web access is on for this conversation\./);
		expect(
			(await def?.execute({ reason: "x" }, ctx({ scope: "auto", ...left })))
				?.text,
		).toMatch(/^Web access is on\./);
	});

	test("tells the model when the run's budget is used up", async () => {
		const text = (
			await def?.execute(
				{ reason: "x" },
				ctx({ scope: "run", searchesLeft: 0, fetchesLeft: 0 }),
			)
		)?.text;
		expect(text).toMatch(/used its whole budget/);
		expect(text).toMatch(/not available any more in this run/);
	});

	test("says so when the access is not on (it should not be reached)", async () => {
		const text = (
			await def?.execute(
				{ reason: "x" },
				ctx({ scope: null, searchesLeft: 20, fetchesLeft: 20 }),
			)
		)?.text;
		expect(text).toMatch(/Web access is not on/);
	});
});
