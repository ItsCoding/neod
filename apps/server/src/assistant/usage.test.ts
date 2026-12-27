import { AssistantSettings } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { assistantChat } from "../db/schema.js";
import {
	batchCostMicros,
	costMicros,
	createUsage,
	knownModel,
	monthStart,
	StreamMeter,
	WEB_SEARCH_PRICE_MICROS,
} from "./usage.js";

const none = {
	inputTokens: 0,
	outputTokens: 0,
	cacheWriteTokens: 0,
	cacheReadTokens: 0,
};
const T0 = Date.UTC(2026, 10, 21, 12, 0, 0);

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: T0 };
	const usage = createUsage(db, () => state.now);
	const chat = (id: string) =>
		db
			.insert(assistantChat)
			.values({
				id,
				title: id,
				model: "claude-sonnet-5-5",
				level: "normal",
				createdAt: T0,
				updatedAt: T0,
			})
			.run();
	return { db, state, usage, chat };
}

describe("costMicros", () => {
	test("Opus 5.5: $4 in, $20 out, write 5, read 0.2 per million", () => {
		const m = (tokens: Partial<typeof none>) =>
			costMicros("claude-opus-5-5", { ...none, ...tokens });
		expect(m({ inputTokens: 1_000_000 })).toBe(4_000_000);
		expect(m({ outputTokens: 1_000_000 })).toBe(20_000_000);
		expect(m({ cacheWriteTokens: 1_000_000 })).toBe(5_000_000);
		expect(m({ cacheReadTokens: 1_000_000 })).toBe(200_000);
	});

	test("Sonnet 5.5: $2 in, $10 out, write 2.5, read 0.1 per million", () => {
		const m = (tokens: Partial<typeof none>) =>
			costMicros("claude-sonnet-5-5", { ...none, ...tokens });
		expect(m({ inputTokens: 1_000_000 })).toBe(2_000_000);
		expect(m({ outputTokens: 1_000_000 })).toBe(10_000_000);
		expect(m({ cacheWriteTokens: 1_000_000 })).toBe(2_500_000);
		// Anthropic's reference: Sonnet 5.5 is $2 / $10 except cache reads at $0.10 (0.05x, like Opus 5.5).
		expect(m({ cacheReadTokens: 1_000_000 })).toBe(100_000);
		expect(
			costMicros("claude-sonnet-5-5", {
				...none,
				cacheWrite1hTokens: 1_000_000,
			}),
		).toBe(4_000_000);
	});

	test("Haiku 5.5: $0.10 in, $0.50 out, write 0.125, read 0.01 per million", () => {
		const m = (tokens: Partial<typeof none>) =>
			costMicros("claude-haiku-5-5", { ...none, ...tokens });
		// 100,000 tokens is the largest prompt still at the base tier; a million would be priced at the long tier.
		expect(m({ inputTokens: 100_000 })).toBe(10_000);
		expect(m({ outputTokens: 1_000_000 })).toBe(500_000);
		expect(m({ cacheWriteTokens: 100_000 })).toBe(12_500);
		expect(m({ cacheReadTokens: 100_000 })).toBe(1_000);
	});

	test("Haiku above 100,000 prompt tokens uses the long tier: 0.5, 0.625, 0.05, 2.5", () => {
		const long = {
			...none,
			inputTokens: 50_000,
			cacheWriteTokens: 30_000,
			cacheReadTokens: 20_001,
		};
		// 100,001 prompt tokens: every token class is priced at the long tier.
		expect(
			costMicros("claude-haiku-5-5", { ...long, outputTokens: 1_000 }),
		).toBe(
			Math.ceil(50_000 * 0.5 + 30_000 * 0.625 + 20_001 * 0.05 + 1_000 * 2.5),
		);
		// Exactly 100,000 is still the base tier.
		const edge = { ...long, cacheReadTokens: 20_000 };
		expect(costMicros("claude-haiku-5-5", edge)).toBe(
			Math.ceil(50_000 * 0.1 + 30_000 * 0.125 + 20_000 * 0.01),
		);
	});

	test("Opus and Sonnet have no long tier", () => {
		expect(
			costMicros("claude-sonnet-5-5", { ...none, inputTokens: 500_000 }),
		).toBe(1_000_000);
	});

	test("a one-hour cache write costs twice the input price", () => {
		expect(
			costMicros("claude-opus-5-5", { ...none, cacheWrite1hTokens: 1_000_000 }),
		).toBe(8_000_000);
	});

	test("rounds up, so the meter never under-counts, and is exact for whole results", () => {
		// 1 token at $0.01 per million is 0.01 micro-dollars: one micro-dollar.
		expect(
			costMicros("claude-haiku-5-5", { ...none, cacheReadTokens: 1 }),
		).toBe(1);
		expect(costMicros("claude-haiku-5-5", { ...none, inputTokens: 0 })).toBe(0);
		// 3 tokens at 0.1 is 0.3; 10 tokens is exactly 1 (no float error pushes it to 2).
		expect(costMicros("claude-haiku-5-5", { ...none, inputTokens: 10 })).toBe(
			1,
		);
		expect(costMicros("claude-haiku-5-5", { ...none, inputTokens: 30 })).toBe(
			3,
		);
	});

	test("refuses an unknown model", () => {
		expect(() => costMicros("gpt-4o", none)).toThrow(/no price for model/);
		expect(knownModel("claude-sonnet-5-5")).toBe(true);
		expect(knownModel("claude-3-opus")).toBe(false);
		expect(knownModel("__proto__")).toBe(false);
	});
});

describe("StreamMeter", () => {
	const encoder = new TextEncoder();
	const sse = (event: string, data: unknown) =>
		encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	const start = (usage: Record<string, unknown>) =>
		sse("message_start", { type: "message_start", message: { usage } });

	test("a finished stream reports what the API said, input from the start and output from the end", () => {
		const meter = new StreamMeter(1000, () => 0);
		meter.push(
			start({
				input_tokens: 10,
				cache_creation_input_tokens: 200,
				cache_read_input_tokens: 3_000,
				output_tokens: 0,
			}),
		);
		meter.push(
			sse("message_delta", {
				type: "message_delta",
				usage: { output_tokens: 42 },
			}),
		);
		expect(meter.started).toBe(true);
		expect(meter.result()).toEqual({
			inputTokens: 10,
			cacheWriteTokens: 200,
			cacheWrite1hTokens: 0,
			cacheReadTokens: 3_000,
			outputTokens: 42,
			webSearches: 0,
			webFetches: 0,
		});
	});

	test("a call whose old tool results the API cleared is billed on the prompt it processed: the closing event's context_management changes nothing", () => {
		// message_start reports the prompt after clearing (a smaller one, and a cache write from the first changed result on);
		// the closing event also lists what was cleared. That list is information, not tokens to bill or to subtract.
		const meter = new StreamMeter(1000, () => 0);
		meter.push(
			start({
				input_tokens: 40,
				cache_creation_input_tokens: 6_000,
				cache_read_input_tokens: 1_500,
				output_tokens: 0,
			}),
		);
		meter.push(
			sse("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "tool_use" },
				usage: { output_tokens: 60 },
				context_management: {
					applied_edits: [
						{
							type: "clear_tool_uses_20250919",
							cleared_tool_uses: 2,
							cleared_input_tokens: 9_400,
						},
					],
				},
			}),
		);
		const usage = meter.result();
		expect(usage).toEqual({
			inputTokens: 40,
			cacheWriteTokens: 6_000,
			cacheWrite1hTokens: 0,
			cacheReadTokens: 1_500,
			outputTokens: 60,
			webSearches: 0,
			webFetches: 0,
		});
		// Opus 5.5: 40 in, 6,000 written at $5, 1,500 read at $0.20, 60 out at $20.
		expect(costMicros("claude-opus-5-5", usage)).toBe(
			40 * 4 + 6_000 * 5 + 1_500 * 0.2 + 60 * 20,
		);
	});

	test("reads the server tool uses of a call: the start's, then the closing event's running total, and a total never goes down", () => {
		const meter = new StreamMeter(1000, () => 0);
		meter.push(
			start({
				input_tokens: 10,
				output_tokens: 0,
				server_tool_use: { web_search_requests: 0 },
			}),
		);
		meter.push(
			sse("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: {
					output_tokens: 7,
					server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
				},
			}),
		);
		expect(meter.result()).toMatchObject({ webSearches: 2, webFetches: 1 });
		meter.push(
			sse("message_delta", {
				type: "message_delta",
				usage: {
					output_tokens: 7,
					server_tool_use: { web_search_requests: 1 },
				},
			}),
		);
		expect(meter.result()).toMatchObject({ webSearches: 2, webFetches: 1 });
	});

	test("a call cut short still reports the uses it had", () => {
		const meter = new StreamMeter(1000, () => 0);
		meter.push(
			start({
				input_tokens: 10,
				output_tokens: 0,
				server_tool_use: { web_search_requests: 1 },
			}),
		);
		expect(meter.result()).toMatchObject({ webSearches: 1, webFetches: 0 });
	});

	test("searches started in a call that was aborted before its closing event are counted as a floor", () => {
		const meter = new StreamMeter(1000, () => 0);
		meter.push(start({ input_tokens: 10, output_tokens: 0 }));
		const block = (index: number, name: string) =>
			sse("content_block_start", {
				type: "content_block_start",
				index,
				content_block: {
					type: "server_tool_use",
					id: `srvtoolu_${index}`,
					name,
					input: {},
				},
			});
		meter.push(block(0, "web_search"));
		meter.push(block(1, "web_fetch"));
		meter.push(block(2, "web_search"));
		// A client tool of the same shape of event is not a search.
		meter.push(
			sse("content_block_start", {
				type: "content_block_start",
				index: 3,
				content_block: { type: "tool_use", id: "toolu_3", name: "web_search" },
			}),
		);
		// No `message_delta`: the call was aborted. Two searches started, and they are billed.
		expect(meter.result()).toMatchObject({ webSearches: 2, webFetches: 0 });
		// Once the closing event came, its own total is the one that counts, higher or lower than the number of blocks seen.
		meter.push(
			sse("message_delta", {
				type: "message_delta",
				usage: {
					output_tokens: 7,
					server_tool_use: { web_search_requests: 3 },
				},
			}),
		);
		expect(meter.result()).toMatchObject({ webSearches: 3 });
		const lower = new StreamMeter(1000, () => 0);
		lower.push(start({ input_tokens: 10, output_tokens: 0 }));
		lower.push(block(0, "web_search"));
		lower.push(block(1, "web_search"));
		lower.push(
			sse("message_delta", {
				type: "message_delta",
				usage: {
					output_tokens: 7,
					server_tool_use: { web_search_requests: 1 },
				},
			}),
		);
		// Two blocks started and one search failed (an error is not billed): the API's total of 1 is the price.
		expect(lower.result()).toMatchObject({ webSearches: 1 });
	});

	test("reads a chunk that ends in the middle of a line", () => {
		const meter = new StreamMeter(1000, () => 0);
		const bytes = start({ input_tokens: 7 });
		meter.push(bytes.subarray(0, 20));
		meter.push(bytes.subarray(20));
		meter.push(
			sse("message_delta", {
				type: "message_delta",
				usage: { output_tokens: 1 },
			}),
		);
		expect(meter.result().inputTokens).toBe(7);
	});

	test("splits a one-hour cache write out of the cache writes", () => {
		const meter = new StreamMeter(1000, () => 0);
		meter.push(
			start({
				cache_creation_input_tokens: 300,
				cache_creation: { ephemeral_1h_input_tokens: 100 },
			}),
		);
		meter.push(
			sse("message_delta", {
				type: "message_delta",
				usage: { output_tokens: 1 },
			}),
		);
		expect(meter.result()).toMatchObject({
			cacheWriteTokens: 200,
			cacheWrite1hTokens: 100,
		});
	});

	test("a stream that is cut short estimates the output: a third of the characters, or the time floor, whichever is more", () => {
		const state = { now: 0 };
		const meter = new StreamMeter(4000, () => state.now);
		meter.push(start({ input_tokens: 100 }));
		meter.push(
			sse("content_block_delta", {
				type: "content_block_delta",
				delta: { type: "text_delta", text: "x".repeat(300) },
			}),
		);
		expect(meter.result()).toMatchObject({
			inputTokens: 100,
			outputTokens: 100,
		});
		// Two seconds in with no more text: the floor is 300 tokens.
		state.now = 2_000;
		expect(meter.result().outputTokens).toBe(300);
		// The floor never goes past max_tokens.
		state.now = 60_000;
		expect(meter.result().outputTokens).toBe(4000);
	});

	test("never started: not billed, and a line that is not JSON is ignored", () => {
		const meter = new StreamMeter();
		meter.push(encoder.encode("data: not json\n\n"));
		expect(meter.started).toBe(false);
		expect(meter.result().inputTokens).toBe(0);
	});
});

describe("createUsage, web search", () => {
	test("a search adds the per-search price to the call; a fetch adds none; the chat and month cost count it", () => {
		const { db, usage, chat } = setup();
		chat("c1");
		const result = usage.record(
			"c1",
			"claude-sonnet-5-5",
			{ ...none, inputTokens: 1_000, webSearches: 3, webFetches: 2 },
			"run1",
		);
		expect(result).toEqual({
			costMicros: 2_000 + 3 * WEB_SEARCH_PRICE_MICROS,
			chatMicros: 2_000 + 3 * WEB_SEARCH_PRICE_MICROS,
			monthMicros: 2_000 + 3 * WEB_SEARCH_PRICE_MICROS,
			contextTokens: 1_000,
		});
		expect(db.select().from(assistantChat).get()?.costMicros).toBe(32_000);
		expect(WEB_SEARCH_PRICE_MICROS).toBe(10_000);
	});

	test("costMicros alone does not price the uses (the row's cost does)", () => {
		expect(costMicros("claude-sonnet-5-5", { ...none, webSearches: 5 })).toBe(
			0,
		);
	});

	test("no uses, no extra cost", () => {
		const { usage, chat } = setup();
		chat("c1");
		expect(
			usage.record("c1", "claude-sonnet-5-5", { ...none, inputTokens: 1_000 })
				.costMicros,
		).toBe(2_000);
	});
});

describe("createUsage", () => {
	test("records one row per call and keeps the chat's cost column in step", () => {
		const { db, usage, chat } = setup();
		chat("c1");
		const first = usage.record(
			"c1",
			"claude-sonnet-5-5",
			{
				...none,
				inputTokens: 1_000,
				outputTokens: 500,
			},
			"run1",
		);
		expect(first).toEqual({
			costMicros: 2_000 + 5_000,
			chatMicros: 7_000,
			monthMicros: 7_000,
			contextTokens: 1_500,
		});
		usage.record("c1", "claude-opus-5-5", { ...none, outputTokens: 100 });
		expect(usage.chatMicros("c1")).toBe(7_000 + 2_000);
		const row = db.select().from(assistantChat).get();
		expect(row?.costMicros).toBe(9_000);
		const rows = db.$client
			.prepare("select * from assistant_usage order by created_at, rowid")
			.all();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			chat_id: "c1",
			run_id: "run1",
			model: "claude-sonnet-5-5",
			input_tokens: 1_000,
			output_tokens: 500,
			cost_micros: 7_000,
			created_at: T0,
		});
		expect(rows[1]).toMatchObject({ run_id: null });
	});

	test("a one-hour write is stored with the cache writes and priced at twice the input", () => {
		const { db, usage, chat } = setup();
		chat("c1");
		usage.record("c1", "claude-opus-5-5", {
			...none,
			cacheWriteTokens: 100,
			cacheWrite1hTokens: 100,
		});
		const row = db.$client
			.prepare("select cache_write_tokens, cost_micros from assistant_usage")
			.get();
		expect(row).toEqual({ cache_write_tokens: 200, cost_micros: 500 + 800 });
	});

	test("refuses an unknown model and writes nothing", () => {
		const { db, usage, chat } = setup();
		chat("c1");
		expect(() => usage.record("c1", "gpt-4o", none)).toThrow(
			/no price for model/,
		);
		expect(
			db.$client.prepare("select count(*) as n from assistant_usage").get(),
		).toEqual({ n: 0 });
	});

	test("the month total counts this UTC month only, and the chat total its own chat", () => {
		const { state, usage, chat } = setup();
		chat("a");
		chat("b");
		state.now = Date.UTC(2026, 9, 31, 23, 59, 59);
		usage.record("a", "claude-sonnet-5-5", {
			...none,
			outputTokens: 1_000_000,
		});
		state.now = T0;
		usage.record("a", "claude-sonnet-5-5", { ...none, inputTokens: 1_000_000 });
		usage.record("b", "claude-sonnet-5-5", { ...none, inputTokens: 500_000 });
		expect(usage.monthMicros()).toBe(3_000_000);
		expect(usage.chatMicros("a")).toBe(12_000_000);
		expect(usage.chatMicros("b")).toBe(1_000_000);
		expect(usage.chatMicros("none")).toBe(0);
		expect(monthStart(T0)).toBe(Date.UTC(2026, 10, 1));
	});

	test("deleting a chat keeps its spend in the month total and in the monthly warning", () => {
		const { db, usage, chat } = setup();
		chat("a");
		chat("b");
		usage.record("a", "claude-sonnet-5-5", {
			...none,
			inputTokens: 45_000_000,
		});
		usage.record("b", "claude-sonnet-5-5", { ...none, inputTokens: 1_000_000 });
		const settings = AssistantSettings.parse({
			warnChatUsd: 5,
			warnMonthUsd: 90,
		});
		expect(usage.monthMicros()).toBe(92_000_000);
		expect(usage.warnings(settings).map((w) => w.kind)).toEqual(["month"]);

		db.$client.prepare("delete from assistant_chat where id = 'a'").run();

		expect(usage.monthMicros()).toBe(92_000_000);
		expect(usage.warnings(settings).map((w) => w.kind)).toEqual(["month"]);
		// The deleted chat has no total of its own any more; the orphaned rows belong to no chat.
		expect(usage.chatMicros("a")).toBe(0);
		expect(usage.chatMicros("b")).toBe(2_000_000);
		expect(
			db.$client
				.prepare(
					"select count(*) as n from assistant_usage where chat_id is null",
				)
				.get(),
		).toEqual({ n: 1 });
	});

	test("warnings are advice only: chat at its limit, month at its limit, and never a block", () => {
		const { usage, chat } = setup();
		chat("a");
		const settings = AssistantSettings.parse({
			warnChatUsd: 5,
			warnMonthUsd: 100,
		});
		expect(usage.warnings(settings, "a")).toEqual([]);
		// $4.99 in the chat: below.
		usage.record("a", "claude-sonnet-5-5", { ...none, inputTokens: 2_495_000 });
		expect(usage.warnings(settings, "a")).toEqual([]);
		usage.record("a", "claude-sonnet-5-5", { ...none, inputTokens: 5_000 });
		expect(usage.warnings(settings, "a")).toEqual([
			{ kind: "chat", micros: 5_000_000, limitMicros: 5_000_000 },
		]);
		// Past the month's limit too: both warnings, and recording still works.
		const strict = AssistantSettings.parse({ warnChatUsd: 5, warnMonthUsd: 6 });
		usage.record("a", "claude-opus-5-5", { ...none, outputTokens: 100_000 });
		expect(usage.warnings(strict, "a").map((w) => w.kind)).toEqual([
			"chat",
			"month",
		]);
		expect(usage.warnings(strict).map((w) => w.kind)).toEqual(["month"]);
	});
});

describe("createUsage, Memory's calls", () => {
	test("a call is recorded with source memory and counts for the month and its own sum", () => {
		const { db, usage } = setup();
		expect(
			usage.recordMemory("claude-sonnet-5-5", {
				...none,
				inputTokens: 1_000,
				outputTokens: 100,
			}),
		).toEqual({ costMicros: 3_000 });
		expect(
			db.$client
				.prepare("select * from assistant_usage where source = 'memory'")
				.get(),
		).toMatchObject({ chat_id: null, run_id: null, cost_micros: 3_000 });
		expect(usage.sourceMonthMicros("memory")).toBe(3_000);
		expect(usage.sourceMonthMicros("maintenance")).toBe(0);
		expect(usage.monthMicros()).toBe(3_000);
	});

	test("a page request of a batch is half the price, also for cache tokens, and has a sum of its own", () => {
		const { db, usage } = setup();
		const counted = {
			...none,
			inputTokens: 1_000,
			cacheWriteTokens: 1_000,
			cacheReadTokens: 1_000,
			outputTokens: 100,
		};
		// $2, $2.50, $0.10 and $10 a million, halved
		expect(usage.recordPages("claude-sonnet-5-5", counted, "run1")).toEqual({
			costMicros: 2_800,
		});
		expect(
			db.$client
				.prepare("select * from assistant_usage where source = 'pages'")
				.get(),
		).toMatchObject({ chat_id: null, run_id: "run1", cost_micros: 2_800 });
		expect(usage.sourceMonthMicros("pages")).toBe(2_800);
		expect(usage.sourceMonthMicros("memory")).toBe(0);
		expect(usage.monthMicros()).toBe(2_800);
	});

	test("half a micro-dollar is rounded up, and the long tier of Haiku is halved too", () => {
		expect(
			batchCostMicros("claude-sonnet-5-5", { ...none, inputTokens: 1 }),
		).toBe(1);
		expect(
			batchCostMicros("claude-haiku-5-5", {
				...none,
				inputTokens: 200_000,
				outputTokens: 1_000,
			}),
		).toBe((200_000 * 0.5 + 1_000 * 2.5) / 2);
		expect(() => batchCostMicros("unknown", none)).toThrow("no price");
	});
});

describe("createUsage, Maintenance calls", () => {
	test("a changelog call is a row with source maintenance and no chat; its cost is tokens plus searches", () => {
		const { db, usage, chat } = setup();
		chat("c1");
		usage.record("c1", "claude-sonnet-5-5", { ...none, inputTokens: 1_000 });
		const made = usage.recordMaintenance(
			"claude-sonnet-5-5",
			{ ...none, inputTokens: 1_000, outputTokens: 500 },
			2,
			"job1",
		);
		// 1000 in at $2/M + 500 out at $10/M + 2 searches at $10 per 1000
		expect(made.costMicros).toBe(2_000 + 5_000 + 20_000);
		const row = db.$client
			.prepare("select * from assistant_usage where source = 'maintenance'")
			.get();
		expect(row).toMatchObject({
			chat_id: null,
			run_id: "job1",
			cost_micros: 27_000,
			input_tokens: 1_000,
		});
		// The month total counts every source; each source has its own sum.
		expect(usage.monthMicros()).toBe(2_000 + 27_000);
		expect(usage.sourceMonthMicros("maintenance")).toBe(27_000);
		expect(usage.sourceMonthMicros("chat")).toBe(2_000);
		expect(usage.chatMicros("c1")).toBe(2_000);
	});

	test("an unknown model writes nothing, and last month's rows are not in the month's source sum", () => {
		const { state, usage } = setup();
		expect(() =>
			usage.recordMaintenance("gpt-x", { ...none, inputTokens: 1 }, 0),
		).toThrow(/no price/);
		usage.recordMaintenance(
			"claude-sonnet-5-5",
			{ ...none, outputTokens: 1_000 },
			0,
		);
		expect(usage.sourceMonthMicros("maintenance")).toBe(10_000);
		state.now += 40 * 86_400_000;
		expect(usage.sourceMonthMicros("maintenance")).toBe(0);
	});
});

describe("the size of a chat's context", () => {
	test("is the last request's input, cached and new, and its answer", () => {
		const { usage, chat } = setup();
		chat("c1");
		expect(usage.contextTokens("c1")).toBeNull();
		usage.record("c1", "claude-sonnet-5-6", { ...none, inputTokens: 5_000 });
		// two requests of one moment: the later row counts
		usage.record("c1", "claude-sonnet-5-6", {
			inputTokens: 10,
			outputTokens: 20,
			cacheWriteTokens: 30,
			cacheWrite1hTokens: 40,
			cacheReadTokens: 50,
		});
		expect(usage.contextTokens("c1")).toBe(150);
		expect(usage.contextTokens("other")).toBeNull();
	});
});
