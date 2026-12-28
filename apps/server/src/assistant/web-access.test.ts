import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { createHarness, type Harness } from "../../test/assistant-harness.js";
import type { ToolDef } from "./registry.js";
import { WEB_DENIED, WEB_LIMITS } from "./web.js";

// Web access (docs/superpowers/specs/2026-11-22-assistant-web-access-design.md) through the real turn, runner and stores against the
// fake Anthropic: the gate tool and its grants, the tool list of each request, the budget, `pause_turn`, the error blocks, the audit
// rows read from the response blocks, and what the cost meter does with searches.

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
const ask = (reason = "look it up", queries?: string[]) => ({
	content: [
		{
			type: "tool_use" as const,
			name: "web_access",
			input: { reason, ...(queries && { queries }) },
		},
	],
});
const search = (query: string, urls: string[] = ["https://example.org/a"]) => [
	{
		type: "server_tool_use" as const,
		name: "web_search" as const,
		input: { query },
	},
	{
		type: "web_search_tool_result" as const,
		results: urls.map((url) => ({ url, title: `Title of ${url}` })),
	},
];
const fetchPage = (url: string, text = "page text", title?: string) => [
	{
		type: "server_tool_use" as const,
		name: "web_fetch" as const,
		input: { url },
	},
	{
		type: "web_fetch_tool_result" as const,
		url,
		text,
		...(title && { title }),
	},
];

const toolsOf = (index: number) =>
	(
		(h?.fake.requests()[index]?.body.tools ?? []) as Record<string, unknown>[]
	).map((tool) => tool);
const serverToolsOf = (index: number) =>
	toolsOf(index).filter((tool) =>
		/^web_(search|fetch)_/.test(String(tool.type)),
	);
const nameOf = (tool: Record<string, unknown>) =>
	String(tool.name ?? tool.type);

/** The text of the tool result the model read for `web_access` in request `index` (the last tool_result of the request). */
function webAccessResult(index: number): string {
	const body = h?.fake.requests()[index]?.body;
	const results = (body?.messages ?? [])
		.filter((message) => message.role === "user")
		.flatMap((message) =>
			Array.isArray(message.content)
				? (message.content as Record<string, unknown>[])
				: [],
		)
		.filter((block) => block.type === "tool_result");
	const last = results[results.length - 1];
	return JSON.stringify(last?.content ?? "");
}

describe("the tool list of a request", () => {
	test("Normal without a grant: the gate asks, 'Allow once' puts the server tools last into the next request only", async () => {
		h = await createHarness({
			web: true,
			askOwner: async () => true,
		});
		h.fake.script([
			ask("a release note", ["nginx 1.27 release notes"]),
			say("done"),
		]);
		const { result } = await h.send("what changed in nginx?");
		expect(result.status).toBe("complete");
		expect(h.asked).toHaveLength(1);
		expect(h.asked[0]).toMatchObject({
			tool: "web_access",
			risk: "web",
			input: {
				reason: "a release note",
				queries: ["nginx 1.27 release notes"],
			},
		});
		// Request 0 (before the grant): no server tools. Request 1 (after it): both, after every client tool.
		expect(serverToolsOf(0)).toEqual([]);
		const second = toolsOf(1);
		expect(second.map(nameOf)).toContain("web_access");
		const names = second.map(nameOf);
		expect(names.slice(-2)).toEqual(["web_search", "web_fetch"]);
		expect(serverToolsOf(1)).toEqual([
			{ type: "web_search_20260209", name: "web_search", max_uses: 5 },
			{
				type: "web_fetch_20260209",
				name: "web_fetch",
				max_uses: 5,
				max_content_tokens: 20_000,
				citations: { enabled: true },
			},
		]);
		expect(webAccessResult(1)).toContain("Web access is on for this run.");
	});

	test("'Allow once' ends with the run: the next run has no server tools and asks again", async () => {
		let answers = 0;
		h = await createHarness({
			web: true,
			askOwner: async () => {
				answers += 1;
				return true;
			},
		});
		h.fake.script([ask(), say("one"), say("two"), ask(), say("three")]);
		await h.send("first");
		await h.send("second");
		// Request 2 is the first of the second run: the grant of the first run is gone.
		expect(serverToolsOf(2)).toEqual([]);
		await h.send("third");
		expect(answers).toBe(2);
		expect(serverToolsOf(4).length).toBe(2);
	});

	test("a second call for the web in the same run is not asked again", async () => {
		h = await createHarness({ web: true, askOwner: async () => true });
		h.fake.script([ask(), ask("more"), say("done")]);
		await h.send("go");
		expect(h.asked).toHaveLength(1);
		expect(webAccessResult(2)).toContain("Web access is on for this run.");
	});

	test("Deny: the model reads 'The owner declined web access.' and no request carries the server tools", async () => {
		h = await createHarness({ web: true, askOwner: async () => false });
		h.fake.script([ask(), say("I could not look it up")]);
		const { result } = await h.send("look it up");
		expect(result.status).toBe("complete");
		expect(webAccessResult(1)).toContain(WEB_DENIED);
		expect(serverToolsOf(0)).toEqual([]);
		expect(serverToolsOf(1)).toEqual([]);
		expect(h.audits.map((a) => a.action)).toContain(
			"assistant.tool.denied web_access",
		);
		expect(h.store.getChat(h.chat.id)?.webGranted).toBe(false);
	});

	test("Auto: the server tools are in the first request, and web_access answers without asking", async () => {
		h = await createHarness({
			web: true,
			level: "auto",
			askOwner: async () => {
				throw new Error("must not ask");
			},
		});
		h.fake.script([ask(), say("done")]);
		await h.send("go");
		expect(h.asked).toHaveLength(0);
		expect(serverToolsOf(0).length).toBe(2);
		expect(toolsOf(0).map(nameOf).slice(-2)).toEqual([
			"web_search",
			"web_fetch",
		]);
		expect(webAccessResult(1)).toContain("Web access is on.");
	});

	test("Normal with the conversation's grant: the server tools are in the first request and nothing is asked", async () => {
		h = await createHarness({
			web: true,
			askOwner: async () => {
				throw new Error("must not ask");
			},
		});
		h.store.setWebGranted(h.chat.id, true);
		h.fake.script([ask(), say("done")]);
		await h.send("go");
		expect(h.asked).toHaveLength(0);
		expect(serverToolsOf(0).length).toBe(2);
		expect(webAccessResult(1)).toContain(
			"Web access is on for this conversation.",
		);
	});

	test("revoking the conversation's grant takes the tools out of the next run", async () => {
		h = await createHarness({ web: true, askOwner: async () => false });
		h.store.setWebGranted(h.chat.id, true);
		h.fake.script([say("one"), say("two")]);
		await h.send("first");
		h.store.setWebGranted(h.chat.id, false);
		await h.send("second");
		expect(serverToolsOf(0).length).toBe(2);
		expect(serverToolsOf(1)).toEqual([]);
	});

	test("Ask: the gate asks even with the conversation's grant, and the grant does not put the tools in", async () => {
		h = await createHarness({
			web: true,
			level: "ask",
			askOwner: async () => false,
		});
		h.store.setWebGranted(h.chat.id, true);
		h.fake.script([ask(), say("done")]);
		await h.send("go");
		expect(h.asked).toHaveLength(1);
		expect(serverToolsOf(0)).toEqual([]);
		expect(serverToolsOf(1)).toEqual([]);
	});

	test("the owner's switch to Ask while a grant holds takes the tools out of the next request (and Deny keeps them out)", async () => {
		h = await createHarness({ web: true, askOwner: async () => false });
		h.store.setWebGranted(h.chat.id, true);
		h.fake.script([ask("x"), say("done")]);
		const hold = h.fake.holdNext();
		const started = await h.start("go");
		h.store.setLevel(h.chat.id, "ask");
		hold.release();
		await started.handle.done;
		await started.drained;
		expect(h.asked).toHaveLength(1);
		expect(serverToolsOf(h.fake.requests().length - 1)).toEqual([]);
	});

	test("Ask with the conversation's grant stored: 'Allow once' puts the tools into the next request", async () => {
		h = await createHarness({
			web: true,
			level: "ask",
			askOwner: async () => true,
		});
		h.store.setWebGranted(h.chat.id, true);
		h.fake.script([ask(), say("done")]);
		const { result } = await h.send("go");
		expect(result.status).toBe("complete");
		expect(h.asked).toHaveLength(1);
		expect(serverToolsOf(0)).toEqual([]);
		expect(serverToolsOf(1).length).toBe(2);
		expect(webAccessResult(1)).toContain("Web access is on for this run.");
	});

	test("Ask, 'Allow once', a second call in the run: it is not asked again", async () => {
		h = await createHarness({
			web: true,
			level: "ask",
			askOwner: async () => true,
		});
		h.store.setWebGranted(h.chat.id, true);
		h.fake.script([ask(), ask("more"), say("done")]);
		await h.send("go");
		expect(h.asked).toHaveLength(1);
		expect(serverToolsOf(2).length).toBe(2);
	});

	test("an answer that is a grant for the conversation does not make a run grant: the chat's grant holds in Normal only", async () => {
		h = await createHarness({
			web: true,
			askOwner: async () => {
				// The service stores the conversation's grant before the answer reaches the run.
				h?.store.setWebGranted(h.chat.id, true);
				return { allowed: true, grantWeb: true };
			},
		});
		h.fake.script([ask(), say("done")]);
		await h.send("go");
		expect(serverToolsOf(1).length).toBe(2);
		expect(webAccessResult(1)).toContain(
			"Web access is on for this conversation.",
		);
	});

	test("the owner's switch to Ask takes a run grant away at once; Allow once in Ask holds again", async () => {
		h = await createHarness({ web: true, askOwner: async () => true });
		// Request 0 asks for the web (Normal, no grant): "Allow once". Request 1 is held while the owner switches the chat to Ask; its
		// answer calls the gate again, and that call is asked, since the grant of a run that began in Normal ends with the switch.
		h.fake.script([ask(), ask("again"), say("done")]);
		const first = h.fake.holdNext();
		const second = h.fake.holdNext();
		const started = await h.start("go");
		first.release();
		for (let i = 0; i < 200 && h.fake.requests().length < 2; i++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect(h.fake.requests()).toHaveLength(2);
		expect(serverToolsOf(1).length).toBe(2);
		h.store.setLevel(h.chat.id, "ask");
		second.release();
		await started.handle.done;
		await started.drained;
		// Asked again (a card of Ask); the answer "Allow once" in Ask holds for the rest of the run.
		expect(h.asked).toHaveLength(2);
		expect(serverToolsOf(2).length).toBe(2);
	});

	test("Ask and back to Normal during a long client tool call: the run grant is gone when the call ends", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let inside: () => void = () => undefined;
		const entered = new Promise<void>((resolve) => {
			inside = resolve;
		});
		const slow: ToolDef<Record<string, never>> = {
			name: "slow_tool",
			description: "takes a while",
			risk: "safe",
			input: z.object({}),
			async execute() {
				inside();
				await gate;
				return { text: "done" };
			},
		};
		h = await createHarness({
			web: true,
			tools: [slow],
			askOwner: async () => true,
		});
		h.fake.script([
			ask(),
			{ content: [{ type: "tool_use", name: "slow_tool", input: {} }] },
			say("done"),
		]);
		const started = await h.start("go");
		await entered;
		// "Allow once" from Normal holds the tools for request 1. No request and no `web_access` call reads the level in this window.
		expect(serverToolsOf(1).length).toBe(2);
		h.setLevel("ask");
		h.setLevel("normal");
		release();
		await started.handle.done;
		await started.drained;
		expect(h.asked).toHaveLength(1);
		expect(serverToolsOf(2)).toEqual([]);
	});

	test("the switch to Ask with no answer left: Deny after the switch keeps the tools out", async () => {
		let answers = 0;
		h = await createHarness({
			web: true,
			askOwner: async () => {
				answers += 1;
				return answers === 1;
			},
		});
		h.fake.script([ask(), ask("again"), say("done")]);
		const first = h.fake.holdNext();
		const second = h.fake.holdNext();
		const started = await h.start("go");
		first.release();
		for (let i = 0; i < 200 && h.fake.requests().length < 2; i++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		h.store.setLevel(h.chat.id, "ask");
		second.release();
		await started.handle.done;
		await started.drained;
		expect(answers).toBe(2);
		expect(serverToolsOf(2)).toEqual([]);
	});

	test("a model without the dynamic-filtering tools gets the basic ones", async () => {
		h = await createHarness({
			web: true,
			level: "auto",
			model: "claude-haiku-5-5",
		});
		h.fake.script([say("done")]);
		await h.send("go");
		expect(serverToolsOf(0)).toEqual([
			{ type: "web_search_20250305", name: "web_search", max_uses: 5 },
			{
				type: "web_fetch_20250910",
				name: "web_fetch",
				max_uses: 5,
				max_content_tokens: 20_000,
				citations: { enabled: true },
			},
		]);
	});
});

describe("what the server tools did", () => {
	test("each search and fetch is stored for the thread, audited from the response blocks, and its citations kept", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{
				content: [
					...search("nginx 1.27 release notes", [
						"https://nginx.org/en/CHANGES",
						"https://example.org/x",
					]),
					...fetchPage(
						"https://nginx.org/en/CHANGES",
						"FETCHED-PAGE-BODY-MARKER",
					),
					{
						type: "text",
						text: "nginx 1.27 changes the default TLS ciphers.",
						citations: [
							{
								url: "https://nginx.org/en/CHANGES",
								title: "nginx changes",
								cited_text: "the default TLS ciphers",
							},
						],
					},
				],
			},
		]);
		const { result } = await h.send("what changed?");
		expect(result.status).toBe("complete");
		const assistant = h.stored().filter((m) => m.role === "assistant");
		const parts = assistant.flatMap((m) => m.content);
		const searchPart = parts.find((p) => p.type === "tool-web_search");
		expect(searchPart).toMatchObject({
			providerExecuted: true,
			state: "output-available",
			outcome: "ran",
			input: { query: "nginx 1.27 release notes" },
			output: {
				text: "2 results",
				results: [
					{
						url: "https://nginx.org/en/CHANGES",
						title: "Title of https://nginx.org/en/CHANGES",
					},
					{ url: "https://example.org/x" },
				],
			},
		});
		// The provider's encrypted result is not kept.
		expect(JSON.stringify(parts)).not.toContain("enc-fake");
		expect(parts.find((p) => p.type === "tool-web_fetch")).toMatchObject({
			providerExecuted: true,
			state: "output-available",
			input: { url: "https://nginx.org/en/CHANGES" },
			output: { url: "https://nginx.org/en/CHANGES" },
		});
		// Only the page the answer cited is a source of it, and the fetched page's text is not stored.
		expect(parts.filter((p) => p.type === "source-url")).toEqual([
			expect.objectContaining({
				url: "https://nginx.org/en/CHANGES",
				title: "nginx changes",
			}),
		]);
		expect(JSON.stringify(parts)).not.toContain("FETCHED-PAGE-BODY-MARKER");
		const webAudits = h.audits.filter((a) =>
			a.action.startsWith("assistant.web."),
		);
		expect(webAudits).toEqual([
			{
				action: "assistant.web.search nginx 1.27 release notes",
				target: h.chat.id,
			},
			{
				action: "assistant.web.fetch https://nginx.org/en/CHANGES",
				target: h.chat.id,
			},
		]);
	});

	/** The `source-url` parts a run stored, after the model said `citations` over the pages `fetches`. */
	async function sourcesAfter(
		fetches: ReturnType<typeof fetchPage>[],
		citations: {
			documentIndex: number;
			documentTitle?: string;
			cited_text?: string;
		}[],
	) {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{
				content: [
					...fetches.flat(),
					{
						type: "text",
						text: "The page says so.",
						citations: citations.map((c) => ({
							cited_text: "says so",
							...c,
						})),
					},
				],
			},
		]);
		const { result } = await h.send("read it");
		expect(result.status).toBe("complete");
		return h
			.stored()
			.flatMap((m) => m.content)
			.filter((p) => p.type === "source-url");
	}

	test("a fetched page the answer cited is a numbered source: the document is mapped back to the fetched address by its title", async () => {
		const sources = await sourcesAfter(
			[
				fetchPage("https://nginx.org/en/CHANGES", "a", "nginx changes"),
				fetchPage("https://example.org/post", "the post says so", "A post"),
			],
			[{ documentIndex: 1 }],
		);
		expect(sources).toEqual([
			expect.objectContaining({
				url: "https://example.org/post",
				title: "A post",
			}),
		]);
	});

	test("a fetched page without a title is told by its address", async () => {
		const sources = await sourcesAfter(
			[
				fetchPage("https://nginx.org/en/CHANGES", "a page that says so"),
				fetchPage("https://example.org/post", "b"),
			],
			[{ documentIndex: 0 }],
		);
		expect(sources.map((p) => p.url)).toEqual(["https://nginx.org/en/CHANGES"]);
	});

	test("a document whose title names none of the step's pages is not mapped, even when the step fetched one page only", async () => {
		const sources = await sourcesAfter(
			[fetchPage("https://example.org/only", "it says so", "Only page")],
			[{ documentIndex: 0, documentTitle: "Something else" }],
		);
		expect(sources).toEqual([]);
	});

	test("a title that names one page is not enough: the page must say what the citation quotes", async () => {
		const wrong = await sourcesAfter(
			[fetchPage("https://example.org/only", "nothing relevant", "Only page")],
			[{ documentIndex: 0 }],
		);
		expect(wrong).toEqual([]);
		await h?.close();
		// Whitespace and line breaks in the page do not matter.
		const spaced = await sourcesAfter(
			[
				fetchPage(
					"https://example.org/only",
					"it  says\n\tso, yes",
					"Only page",
				),
			],
			[{ documentIndex: 0 }],
		);
		expect(spaced.map((p) => p.url)).toEqual(["https://example.org/only"]);
	});

	test("two fetched pages and a title that is not unique or not known: no source, nothing guessed", async () => {
		const same = await sourcesAfter(
			[
				fetchPage("https://example.org/1", "it says so", "Same title"),
				fetchPage("https://example.org/2", "it says so too", "Same title"),
			],
			[{ documentIndex: 0 }],
		);
		expect(same).toEqual([]);
		await h?.close();
		const unknown = await sourcesAfter(
			[
				fetchPage("https://example.org/1", "says so", "One"),
				fetchPage("https://example.org/2", "says so", "Two"),
			],
			[{ documentIndex: 0, documentTitle: "Three" }],
		);
		expect(unknown).toEqual([]);
	});

	test("a generic title two pages share is told by what the pages say", async () => {
		const sources = await sourcesAfter(
			[
				fetchPage("https://example.org/old", "the old guide", "Documentation"),
				fetchPage(
					"https://example.org/new",
					"the new guide says so",
					"Documentation",
				),
			],
			[{ documentIndex: 0 }],
		);
		expect(sources.map((p) => p.url)).toEqual(["https://example.org/new"]);
	});

	test("a paused turn: a page fetched in an earlier segment and cited in a later one is never linked to the later segment's page", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{
				content: [
					...fetchPage(
						"https://a.example/guide",
						"install it",
						"Install guide",
					),
				],
				stopReason: "pause_turn",
			},
			{
				content: [
					...fetchPage("https://b.example/faq", "the faq", "FAQ"),
					{
						type: "text",
						text: "Install it as the guide says.",
						citations: [
							{
								documentIndex: 0,
								documentTitle: "Install guide",
								cited_text: "install it",
							},
						],
					},
				],
			},
		]);
		const { result } = await h.send("read both");
		expect(result.status).toBe("complete");
		const sources = h
			.stored()
			.flatMap((m) => m.content)
			.filter((p) => p.type === "source-url");
		expect(JSON.stringify(sources)).not.toContain("b.example");
		expect(sources).toEqual([]);
	});

	test("what was stored for the thread is not sent to the model again, and the next run's request is accepted", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{ content: [...search("q"), { type: "text", text: "found it" }] },
			say("and again"),
		]);
		await h.send("first");
		const { result } = await h.send("second");
		expect(result.status).toBe("complete");
		expect(h.fake.violations()).toEqual([]);
		const second = h.fake.requests()[1]?.body;
		expect(JSON.stringify(second?.messages)).not.toContain("server_tool_use");
		expect(JSON.stringify(second?.messages)).toContain("found it");
	});

	test("a search is priced into the call's cost; a fetch adds nothing", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{
				content: [
					...search("one"),
					...search("two"),
					...fetchPage("https://example.org/p"),
					{ type: "text", text: "done" },
				],
				usage: {
					input_tokens: 0,
					output_tokens: 0,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 0,
				},
			},
		]);
		await h.send("go");
		const rows = h.db.$client
			.prepare("select cost_micros from assistant_usage")
			.all() as { cost_micros: number }[];
		expect(rows).toHaveLength(1);
		const first = rows[0] as { cost_micros: number };
		// Two searches at 10,000 micro-dollars; the tokens (a few in the fake's estimate) are well under 1,000.
		expect(first.cost_micros).toBeGreaterThanOrEqual(20_000);
		expect(first.cost_micros).toBeLessThan(21_000);
		expect(h.store.getChat(h.chat.id)?.costMicros).toBe(first.cost_micros);
	});

	test("an error block is a failed row, not an exception: the run goes on", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{
				content: [
					{
						type: "server_tool_use",
						name: "web_search",
						input: { query: "q" },
					},
					{
						type: "web_search_tool_result",
						results: [],
						error: "max_uses_exceeded",
					},
					{
						type: "server_tool_use",
						name: "web_fetch",
						input: { url: "https://example.org/gone" },
					},
					{
						type: "web_fetch_tool_result",
						url: "https://example.org/gone",
						text: "",
						error: "url_not_accessible",
					},
					{ type: "text", text: "the web did not help" },
				],
			},
		]);
		const { result } = await h.send("go");
		expect(result.status).toBe("complete");
		const parts = h.stored().flatMap((m) => m.content);
		expect(parts.find((p) => p.type === "tool-web_search")).toMatchObject({
			state: "output-error",
			outcome: "failed",
			errorText: "Search failed: max_uses_exceeded",
		});
		expect(parts.find((p) => p.type === "tool-web_fetch")).toMatchObject({
			state: "output-error",
			outcome: "failed",
			errorText: "Fetch failed: url_not_accessible",
		});
		// The attempt is audited all the same: the query went out.
		expect(
			h.audits.filter((a) => a.action.startsWith("assistant.web.")).length,
		).toBe(2);
	});
});

describe("the prompt cache", () => {
	const cacheReads = () => {
		const rows = (h as Harness).db.$client
			.prepare(
				"select cache_read_tokens as r from assistant_usage order by created_at, rowid",
			)
			.all() as { r: number }[];
		return rows.map((row) => row.r);
	};

	test("a grant that starts in the middle of a run misses the cache once, from the tools block on, then reads again", async () => {
		h = await createHarness({ web: true, askOwner: async () => true });
		h.fake.script([ask(), ask("again"), say("done")]);
		await h.send("go");
		const reads = cacheReads();
		expect(reads).toHaveLength(3);
		// Request 1 carries the server tools: the prefix from the tools on is a new one, so nothing of it is read. Request 2 reads it.
		expect(reads[1]).toBe(0);
		expect(reads[2] ?? 0).toBeGreaterThan(0);
	});

	test("with web access on from the first request (Auto, a conversation grant) the cache is read as before", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([ask(), ask("again"), say("done")]);
		await h.send("go");
		const reads = cacheReads();
		expect(reads[0]).toBe(0);
		expect(reads[1] ?? 0).toBeGreaterThan(0);
		expect(reads[2] ?? 0).toBeGreaterThan(reads[1] ?? 0);
	});
});

describe("the budget of a run", () => {
	test("the tools leave the request when the run has used its searches, and web_access says so", async () => {
		h = await createHarness({
			web: true,
			level: "auto",
			webLimits: { searchesPerRun: 4, fetchesPerRun: 3, perRequest: 2 },
		});
		h.fake.script([
			// Request 0: 4 searches and 3 fetches left, 2 uses to a request. Two searches and one fetch are used.
			{
				content: [
					...search("a"),
					...search("b"),
					...fetchPage("https://example.org/1"),
					{ type: "tool_use", name: "web_access", input: { reason: "more" } },
				],
			},
			// Request 1: 2 searches and 2 fetches left: both offered, with the same max_uses as before. Two searches and one fetch are
			// used: no search and one fetch (fewer than a request's 2) are left, so neither tool is offered.
			{
				content: [
					...search("c"),
					...search("d"),
					...fetchPage("https://example.org/2"),
					{ type: "tool_use", name: "web_access", input: { reason: "more" } },
				],
			},
			say("that is all I can look up"),
		]);
		const { result } = await h.send("go");
		expect(result.status).toBe("complete");
		// The definition of a tool does not change while it is offered: a change would miss the whole prompt cache.
		expect(serverToolsOf(0).map((t) => t.max_uses)).toEqual([2, 2]);
		expect(serverToolsOf(1)).toEqual(serverToolsOf(0));
		expect(serverToolsOf(2)).toEqual([]);
		expect(webAccessResult(2)).toMatch(
			/used its whole budget of web searches and fetches/,
		);
		// The calls the budget counted are audited.
		expect(
			h.audits.filter((a) => a.action.startsWith("assistant.web.")),
		).toHaveLength(6);
		// The history the SDK sends back carries the web calls of the earlier steps although the tools are no longer offered.
		expect(h.fake.violations()).toEqual([]);
	});

	test("only one of the two tools leaves when only its budget is used", async () => {
		h = await createHarness({
			web: true,
			level: "auto",
			webLimits: { searchesPerRun: 1, fetchesPerRun: 5, perRequest: 1 },
		});
		h.fake.script([
			{
				content: [
					...search("a"),
					{ type: "tool_use", name: "web_access", input: { reason: "x" } },
				],
			},
			say("done"),
		]);
		await h.send("go");
		expect(serverToolsOf(1).map((t) => t.type)).toEqual(["web_fetch_20260209"]);
		expect(toolsOf(1).map(nameOf).at(-1)).toBe("web_fetch");
	});

	test("the production budget is 20 searches and 20 fetches, 5 uses to a request", () => {
		expect(WEB_LIMITS).toMatchObject({
			searchesPerRun: 20,
			fetchesPerRun: 20,
			perRequest: 5,
			fetchContentTokens: 20_000,
		});
	});
});

describe("pause_turn", () => {
	test("a paused turn is continued with the same request and what the model said so far; the stream stays one message", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{ content: [...search("q")], stopReason: "pause_turn" },
			{ content: [{ type: "text", text: "here is what I found" }] },
		]);
		const { result, chunks } = await h.send("go");
		expect(result.status).toBe("complete");
		expect(h.fake.requests()).toHaveLength(2);
		const continuation = h.fake.requests()[1]?.body;
		const last = continuation?.messages[continuation.messages.length - 1];
		expect(last?.role).toBe("assistant");
		expect(JSON.stringify(last?.content)).toContain("server_tool_use");
		// The tools are the same in both calls, in the same order.
		expect(toolsOf(1)).toEqual(toolsOf(0));
		expect(h.fake.violations()).toEqual([]);
		// Both calls are stored as steps and counted as steps of the run.
		expect(result.steps).toBe(2);
		expect(h.stored().filter((m) => m.role === "assistant")).toHaveLength(2);
		// One message on the page: a single start and a single finish.
		expect(chunks.filter((c) => c.type === "start")).toHaveLength(1);
		expect(chunks.filter((c) => c.type === "finish")).toHaveLength(1);
		expect(chunks.at(-1)?.type).toBe("finish");
		// Both calls are billed.
		expect(
			(
				h.db.$client
					.prepare("select count(*) as n from assistant_usage")
					.get() as {
					n: number;
				}
			).n,
		).toBe(2);
	});

	const openSearch = {
		content: [
			{ type: "text" as const, text: "Looking." },
			{
				type: "server_tool_use" as const,
				name: "web_search" as const,
				input: { query: "q" },
			},
		],
		stopReason: "pause_turn" as const,
	};
	const [, found] = search("q");

	const cites = {
		type: "text" as const,
		text: "Install it as the guide says.",
		citations: [
			{
				documentIndex: 0,
				documentTitle: "Install guide",
				cited_text: "install it",
			},
		],
	};
	const fetchGuide = fetchPage(
		"https://a.example/guide",
		"install it",
		"Install guide",
	);

	test.each([
		["one pause", []],
		[
			"a second pause with a search open again",
			[
				{
					content: [found as never, openSearch.content[1] as never],
					stopReason: "pause_turn" as const,
				},
			],
		],
	])(
		"a page fetched before a pause with a search still open keeps its source link: %s",
		async (_, between) => {
			h = await createHarness({ web: true, level: "auto" });
			h.fake.script([
				{
					content: [...fetchGuide, openSearch.content[1] as never],
					stopReason: "pause_turn",
				},
				...between,
				{ content: [found as never, cites] },
			]);
			const { result } = await h.send("go");
			expect(result.status).toBe("complete");
			const sources = h
				.stored()
				.flatMap((m) => m.content)
				.filter((p) => p.type === "source-url");
			expect(sources.map((p) => p.url)).toEqual(["https://a.example/guide"]);
		},
	);

	test("a search whose result comes after the pause is stored with its result", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			openSearch,
			{ content: [found as never, { type: "text", text: "here it is" }] },
		]);
		const { result } = await h.send("go");
		expect(result.status).toBe("complete");
		const stored = JSON.stringify(h.stored());
		expect(stored).not.toContain("No result came back.");
		expect(stored).toContain("output-available");
		expect(stored).toContain("Looking.");
		expect(stored).toContain("here it is");
		// the view is made where the call and its result are joined, not from the answer that brought the result
		expect(stored).toContain('"view":{"kind":"web"');
		// and the chat goes on
		h.fake.script([say("more")]);
		const next = await h.send("and then?");
		expect(h.fake.violations()).toEqual([]);
		expect(next.result.status).toBe("complete");
	});

	test.each(["refusal", "schema_enforcement_failed"] as const)(
		"a %s after a paused search keeps what was said before the pause",
		async (stopReason) => {
			h = await createHarness({ web: true, level: "auto" });
			h.fake.script([openSearch, { content: [], stopReason }]);
			await h.send("go");
			const stored = JSON.stringify(h.stored());
			expect(stored).toContain("Looking.");
			expect(stored).toContain("No result came back.");
			// the discarded answer leaves no view behind
			expect(stored).not.toContain('"view"');
		},
	);

	test("what was said before a pause is stored while the continuation is still out", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([openSearch, say("late")]);
		const first = h.fake.holdNext();
		const second = h.fake.holdNext();
		const started = await h.start("go");
		first.release();
		for (let i = 0; i < 200 && h.fake.requests().length < 2; i++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect(JSON.stringify(h.stored())).toContain("Looking.");
		second.release();
		await started.handle.done;
		await started.drained;
	});

	test("a paused answer whose continuation fails is stored all the same", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([openSearch, { content: [], stopReason: "max_tokens" }]);
		const { result } = await h.send("go");
		expect(result.status).toBe("failed");
		expect(JSON.stringify(h.stored())).toContain("Looking.");
	});

	test("a pause counts toward the step limit", async () => {
		h = await createHarness({ web: true, level: "auto", maxSteps: 2 });
		h.fake.script([
			{ content: [...search("a")], stopReason: "pause_turn" },
			{ content: [...search("b")], stopReason: "pause_turn" },
			say("never reached"),
		]);
		const { result } = await h.send("go");
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("step-limit");
		expect(h.fake.requests()).toHaveLength(2);
	});

	// A Stop in the moment between the end of a paused segment and the start of its continuation must end the run as stopped, never as a
	// failed model call. That moment is a few microtasks wide, so the stop is sent after each of a range of delays counted from the
	// end of the first segment's last step. A stop that lands after the run has finished leaves it complete; none may fail it.
	test("Stop at every microtask from the end of a paused segment: the run is never a model failure", async () => {
		const outcomes = new Set<string>();
		for (let hops = 0; hops < 60; hops++) {
			h = await createHarness({ web: true, level: "auto" });
			h.fake.script([
				{ content: [...search("a")], stopReason: "pause_turn" },
				{ content: [{ type: "text", text: "late" }] },
			]);
			let sent = false;
			const started = await h.start("go", {}, (chunk, stop) => {
				if (sent || chunk.type !== "finish-step") return;
				sent = true;
				let left = hops;
				const hop = () => (left-- > 0 ? queueMicrotask(hop) : stop());
				hop();
			});
			const result = await started.handle.done;
			await started.drained;
			expect(result.status, `after ${hops} microtasks`).not.toBe("failed");
			expect(
				h.logs.map((l) => l.message),
				`after ${hops} microtasks`,
			).not.toContain("model call failed");
			outcomes.add(result.status);
			await h.close();
			h = undefined;
		}
		expect(outcomes.has("stopped")).toBe(true);
	});

	test("Stop during a continuation ends the run as stopped", async () => {
		h = await createHarness({ web: true, level: "auto" });
		h.fake.script([
			{ content: [...search("a")], stopReason: "pause_turn" },
			{ content: [{ type: "text", text: "late" }] },
		]);
		// The first call is answered at once; the second (the continuation) is held until the stop.
		const first = h.fake.holdNext();
		const second = h.fake.holdNext();
		const started = await h.start("go");
		first.release();
		for (let i = 0; i < 200 && h.fake.requests().length < 2; i++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect(h.fake.requests()).toHaveLength(2);
		started.handle.stop();
		second.release();
		const result = await started.handle.done;
		await started.drained;
		expect(result.status).toBe("stopped");
		expect(h.fake.requests()).toHaveLength(2);
	});
});
