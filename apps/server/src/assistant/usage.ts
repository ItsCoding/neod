import { randomUUID } from "node:crypto";
import { type AssistantSettings, NeoError } from "@neo/shared";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantChat, assistantUsage } from "../db/schema.js";

// The Assistant's cost meter (spec 8): prices, the cost of one model call, one usage row per call, and the chat and month totals.
// Thresholds are warnings only. There is no cap, no allowance and nothing here ever refuses a call because of its cost.

/** The tokens of one model call. `cacheWrite1hTokens` are one-hour cache writes (the Assistant asks for the five-minute cache). */
export interface TokenUsage {
	inputTokens: number;
	outputTokens: number;
	cacheWriteTokens: number;
	cacheReadTokens: number;
	cacheWrite1hTokens?: number;
	/**
	 * The server tool uses the API counted in this call (`usage.server_tool_use`): they are not tokens and `costMicros` ignores them.
	 * `Usage.record` adds the searches at `WEB_SEARCH_PRICE_MICROS`; a fetch has no price of its own (only the tokens it reads).
	 */
	webSearches?: number;
	webFetches?: number;
}

/** The token counts of a call, without the server tool counts. */
export type CountedTokens = Required<
	Omit<TokenUsage, "webSearches" | "webFetches">
>;

interface Price {
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
}

/**
 * USD per million tokens, which is the same number as micro-dollars per token. Source: claude-api skill reference (model table
 * "cached: 2026-11-03", `shared/models.md` and `shared/prompt-caching.md`), checked on 2026-11-21. It states: Opus 5.5 $4 in and
 * $20 out with cache reads $0.20; Sonnet 5.5 $2 and $10 with cache reads $0.10; Opus 5.6 and Sonnet 5.6 the same as those
 * (model table "cached: 2026-12-10", checked on 2026-12-27); Haiku 5.5 $0.10 and $0.50 up to 100K prompt
 * tokens and $0.50 and $2.50 above. It states cache writes only as multipliers of the input price: 1.25x for five minutes and 2x
 * for one hour (the Assistant asks for the five-minute cache). Cache read, Opus and Sonnet: stated. Cache write, every model:
 * derived from those multipliers. ASSUMED (the reference does not state them): Haiku 5.5 cache read $0.01 (0.1x) and the
 * long-tier cache columns (write 0.625, read 0.05), and that the Opus and Sonnet models have no long-prompt tier. Not fetched from
 * the live pricing page. This table is the only place prices live; the sums in `usage.test.ts` pin it.
 */
const PRICES = {
	"claude-opus-5-6": {
		base: { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
	},
	"claude-sonnet-5-6": {
		base: { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
	},
	// The 5.5 rows stay: batches sent before an update are priced by the model they were sent to.
	"claude-opus-5-5": {
		base: { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
	},
	"claude-sonnet-5-5": {
		base: { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
	},
	"claude-haiku-5-5": {
		base: { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },
		long: { input: 0.5, cacheWrite: 0.625, cacheRead: 0.05, output: 2.5 },
	},
} as const satisfies Record<string, { base: Price; long?: Price }>;

/**
 * What one web search costs, in micro-dollars: $10 per 1,000 searches on the Claude API, on top of the tokens (a search that fails
 * is not billed; the web fetch tool has no price of its own, only the tokens of what it reads). Source: the web search tool page of
 * the Claude Platform docs, "Usage and pricing", read on 2026-11-22. The changelog run uses it for the cost of a report.
 */
export const WEB_SEARCH_PRICE_MICROS = 10_000;

/** A prompt above this many tokens (input, cache writes and reads together) is priced at the model's long tier, if it has one. */
const LONG_PROMPT_TOKENS = 100_000;

type PricedModel = keyof typeof PRICES;

export function knownModel(model: unknown): model is PricedModel {
	return typeof model === "string" && Object.hasOwn(PRICES, model);
}

// Prices have at most three decimals, so tokens times a price in thousandths of a micro-dollar is an exact integer sum: no float
// error can push a result that is whole up by one when it is rounded up.
const thousandths = (price: number) => Math.round(price * 1000);

/** The cost of one call in micro-dollars, rounded up so the meter never under-counts. An unknown model is refused. */
export function costMicros(model: string, usage: TokenUsage): number {
	if (!knownModel(model))
		throw new NeoError("INVALID", `no price for model ${model}`);
	const entry: { base: Price; long?: Price } = PRICES[model];
	const write1h = usage.cacheWrite1hTokens ?? 0;
	const prompt =
		usage.inputTokens +
		usage.cacheWriteTokens +
		write1h +
		usage.cacheReadTokens;
	const price =
		entry.long && prompt > LONG_PROMPT_TOKENS ? entry.long : entry.base;
	const total =
		usage.inputTokens * thousandths(price.input) +
		usage.cacheWriteTokens * thousandths(price.cacheWrite) +
		write1h * thousandths(price.input) * 2 +
		usage.cacheReadTokens * thousandths(price.cacheRead) +
		usage.outputTokens * thousandths(price.output);
	return Math.ceil(total / 1000);
}

/**
 * The cost of one request of a Message Batch: half of `costMicros`, on every kind of token (Claude Platform docs, "Batch
 * processing", read on 2026-12-25), rounded up.
 */
export function batchCostMicros(model: string, usage: TokenUsage): number {
	return Math.ceil(costMicros(model, usage) / 2);
}

const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: 0;

/** The output a call could have made in the time it ran: 150 tokens a second, capped at max_tokens (4096 when there is none). */
const timeFloor = (seconds: number, maxTokens?: number): number =>
	Math.min(maxTokens ?? 4096, Math.ceil(seconds * 150));

/** The server tool uses in the `usage` of a Messages API message or event (`server_tool_use`). */
export function serverToolUseFrom(message: unknown): {
	webSearches: number;
	webFetches: number;
} {
	const usage =
		(message as { usage?: Record<string, unknown> } | undefined)?.usage ?? {};
	const server = (usage.server_tool_use ?? {}) as Record<string, unknown>;
	return {
		webSearches: count(server.web_search_requests),
		webFetches: count(server.web_fetch_requests),
	};
}

/** The tokens in the `usage` of a Messages API message or event. */
export function usageFromMessage(message: unknown): CountedTokens {
	const usage =
		(message as { usage?: Record<string, unknown> } | undefined)?.usage ?? {};
	const breakdown = (usage.cache_creation ?? {}) as Record<string, unknown>;
	const cacheWrite1hTokens = count(breakdown.ephemeral_1h_input_tokens);
	return {
		inputTokens: count(usage.input_tokens),
		cacheWriteTokens: Math.max(
			0,
			count(usage.cache_creation_input_tokens) - cacheWrite1hTokens,
		),
		cacheWrite1hTokens,
		cacheReadTokens: count(usage.cache_read_input_tokens),
		outputTokens: count(usage.output_tokens),
	};
}

/**
 * Reads the usage out of a Messages API event stream as it passes by. A call that is
 * cut short (Stop, a dropped connection) never sends its output count, so the output is estimated: one token per three characters
 * received, or 150 tokens a second since the stream began, whichever is more, capped at `max_tokens`. That over-counts rather
 * than under-counts.
 */
export class StreamMeter {
	private pending = "";
	private decoder = new TextDecoder();
	private usage: CountedTokens = {
		inputTokens: 0,
		outputTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
		cacheReadTokens: 0,
	};
	private serverTools = { webSearches: 0, webFetches: 0 };
	/** `web_search` calls the model started in this response: a floor for the billed searches when the closing totals never arrive. */
	private searchesStarted = 0;
	private streamedChars = 0;
	private complete = false;
	private startedAt: number | undefined;

	/** `maxTokens` is the request's `max_tokens`; `now` is the clock, so that a test does not sleep. */
	constructor(
		private readonly maxTokens?: number,
		private readonly now: () => number = Date.now,
	) {}

	push(chunk: Uint8Array): void {
		this.pending += this.decoder.decode(chunk, { stream: true });
		const lines = this.pending.split("\n");
		this.pending = lines.pop() ?? "";
		for (const line of lines)
			if (line.startsWith("data:")) this.event(line.slice(5).trim());
	}

	private event(data: string): void {
		let event: {
			type?: string;
			message?: unknown;
			delta?: Record<string, unknown>;
			usage?: { cache_creation?: unknown };
		};
		try {
			event = JSON.parse(data);
		} catch {
			return;
		}
		if (event.type === "message_start") {
			this.usage = usageFromMessage(event.message);
			this.serverTools = serverToolUseFrom(event.message);
			this.startedAt = this.now();
		} else if (event.type === "content_block_start") {
			// Anthropic bills the searches that ran, also in a call that was stopped before it reported its totals.
			const block = (
				event as { content_block?: { type?: string; name?: string } }
			).content_block;
			if (block?.type === "server_tool_use" && block.name === "web_search")
				this.searchesStarted += 1;
		} else if (event.type === "content_block_delta") {
			const delta = event.delta ?? {};
			this.streamedChars += String(
				delta.text ?? delta.thinking ?? delta.partial_json ?? "",
			).length;
		} else if (event.type === "message_delta") {
			// The closing event carries running totals. A total never goes down.
			const final = usageFromMessage(event);
			const tools = serverToolUseFrom(event);
			this.serverTools = {
				webSearches: Math.max(this.serverTools.webSearches, tools.webSearches),
				webFetches: Math.max(this.serverTools.webFetches, tools.webFetches),
			};
			// A cache total without a split includes the one-hour writes that message_start already split out.
			const cacheWriteTokens =
				event.usage?.cache_creation === undefined
					? Math.max(0, final.cacheWriteTokens - this.usage.cacheWrite1hTokens)
					: final.cacheWriteTokens;
			this.usage = {
				inputTokens: Math.max(this.usage.inputTokens, final.inputTokens),
				cacheWriteTokens: Math.max(
					this.usage.cacheWriteTokens,
					cacheWriteTokens,
				),
				cacheWrite1hTokens: Math.max(
					this.usage.cacheWrite1hTokens,
					final.cacheWrite1hTokens,
				),
				cacheReadTokens: Math.max(
					this.usage.cacheReadTokens,
					final.cacheReadTokens,
				),
				outputTokens: Math.max(this.usage.outputTokens, final.outputTokens),
			};
			this.complete = true;
		}
	}

	result(): CountedTokens & { webSearches: number; webFetches: number } {
		// A call that completed reports its own total, which is the one the API bills (a search that ended in an error still starts
		// a block, but is not billed). A call that did not complete has no total: the searches seen to start are a floor.
		if (this.complete) return { ...this.usage, ...this.serverTools };
		const serverTools = {
			...this.serverTools,
			webSearches: Math.max(this.serverTools.webSearches, this.searchesStarted),
		};
		const seconds =
			this.startedAt === undefined ? 0 : (this.now() - this.startedAt) / 1000;
		return {
			...this.usage,
			...serverTools,
			outputTokens: Math.max(
				this.usage.outputTokens,
				Math.ceil(this.streamedChars / 3),
				timeFloor(seconds, this.maxTokens),
			),
		};
	}

	/** Whether `message_start` arrived. Without it the input count is unknown and the call is not billed. */
	get started(): boolean {
		return this.startedAt !== undefined;
	}
}

/** The first instant of the UTC month that `at` is in. */
export function monthStart(at: number): number {
	const date = new Date(at);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export interface UsageWarning {
	kind: "chat" | "month";
	micros: number;
	limitMicros: number;
}

export type UsageSource = "chat" | "maintenance" | "memory" | "pages" | "sort";

/** A call written down before it went: counted at its worst until its answer says what it took. */
export interface Reserved {
	settle(usage: TokenUsage): void;
	/** Nothing is billed for it. */
	drop(): void;
}

export interface Usage {
	/**
	 * Stores the row of one of Memory's calls before it goes, at the most it can cost: a call that breaks off, also with
	 * neod itself, stays counted. Throws where nothing can be written; the call then must not go.
	 */
	reserveMemory(model: string, worst: TokenUsage): Reserved;
	/**
	 * Stores one usage row for a model call and adds its cost to the chat's `cost_micros`, in one transaction. An unknown model
	 * is refused and nothing is written. Returns the call's cost and the new chat and month totals.
	 */
	record(
		chatId: string,
		model: string,
		usage: TokenUsage,
		runId?: string | null,
	): {
		costMicros: number;
		chatMicros: number;
		monthMicros: number;
		contextTokens: number;
	};
	/**
	 * Stores the usage row of one Maintenance changelog call (`source` `maintenance`, no chat) and returns its cost: the tokens at the
	 * model's prices plus `webSearches` at `WEB_SEARCH_PRICE_MICROS`. The month total counts it like any other row.
	 */
	recordMaintenance(
		model: string,
		usage: TokenUsage,
		webSearches: number,
		runId?: string | null,
	): { costMicros: number };
	/** Stores the usage row of one of Memory's calls (`source` `memory`, no chat) and returns its cost. */
	recordMemory(
		model: string,
		usage: TokenUsage,
		runId?: string | null,
	): { costMicros: number };
	/**
	 * Stores the usage row of one request of a batch that wrote Memory's pages (`source` `pages`, no chat) and returns its
	 * cost, at the batch price. For a model without a price, `unpriced` (the most the request could cost) is booked.
	 */
	recordPages(
		model: string,
		usage: TokenUsage,
		runId: string,
		unpriced?: number,
	): { costMicros: number };
	/**
	 * Stores the usage row of one request of a batch that sorted in Memory's facts (`source` `sort`) and returns its cost,
	 * at the batch price. It counts against the run's own cap, not against drawing's limit.
	 */
	recordSort(
		model: string,
		usage: TokenUsage,
		runId: string,
	): { costMicros: number };
	/** What the month so far (UTC) has cost, over every chat and every source. */
	monthMicros(): number;
	/** What the month so far (UTC) has cost for one source (`chat`, `maintenance`, `memory` or `pages`). */
	sourceMonthMicros(source: UsageSource): number;
	/** What one chat has cost; 0 for an unknown chat. */
	chatMicros(chatId: string): number;
	/** The tokens of the chat's last request with its answer; null before the first. */
	contextTokens(chatId: string): number | null;
	/** The limits that are reached, for the chat (when given) and the month. Advice only: nothing is ever blocked. */
	warnings(
		settings: Pick<AssistantSettings, "warnChatUsd" | "warnMonthUsd">,
		chatId?: string,
	): UsageWarning[];
}

export function createUsage(db: Db, clock: () => number = Date.now): Usage {
	const chatMicros = (chatId: string): number =>
		db
			.select({
				total: sql<number>`coalesce(sum(${assistantUsage.costMicros}), 0)`,
			})
			.from(assistantUsage)
			.where(eq(assistantUsage.chatId, chatId))
			.get()?.total ?? 0;
	const monthMicros = (): number =>
		db
			.select({
				total: sql<number>`coalesce(sum(${assistantUsage.costMicros}), 0)`,
			})
			.from(assistantUsage)
			.where(gte(assistantUsage.createdAt, monthStart(clock())))
			.get()?.total ?? 0;
	const sourceMonthMicros = (source: UsageSource): number =>
		db
			.select({
				total: sql<number>`coalesce(sum(${assistantUsage.costMicros}), 0)`,
			})
			.from(assistantUsage)
			.where(
				and(
					gte(assistantUsage.createdAt, monthStart(clock())),
					eq(assistantUsage.source, source),
				),
			)
			.get()?.total ?? 0;
	const contextTokens = (chatId: string): number | null => {
		const last = db
			.select()
			.from(assistantUsage)
			.where(
				and(
					eq(assistantUsage.chatId, chatId),
					eq(assistantUsage.source, "chat"),
				),
			)
			.orderBy(desc(assistantUsage.createdAt), desc(sql`rowid`))
			.limit(1)
			.get();
		return last
			? last.inputTokens +
					last.outputTokens +
					last.cacheWriteTokens +
					last.cacheReadTokens
			: null;
	};
	/** The row of a call that belongs to no chat. */
	const alone = (
		source: Exclude<UsageSource, "chat">,
		model: string,
		usage: TokenUsage,
		cost: number,
		runId: string | null,
		id: string = randomUUID(),
	) => {
		db.insert(assistantUsage)
			.values({
				id,
				chatId: null,
				runId,
				model,
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				cacheWriteTokens:
					usage.cacheWriteTokens + (usage.cacheWrite1hTokens ?? 0),
				cacheReadTokens: usage.cacheReadTokens,
				costMicros: cost,
				source,
				createdAt: clock(),
			})
			.run();
		return { costMicros: cost };
	};
	return {
		reserveMemory(model, worst) {
			const id = randomUUID();
			alone("memory", model, worst, costMicros(model, worst), null, id);
			const row = eq(assistantUsage.id, id);
			return {
				settle(usage) {
					db.update(assistantUsage)
						.set({
							inputTokens: usage.inputTokens,
							outputTokens: usage.outputTokens,
							cacheWriteTokens:
								usage.cacheWriteTokens + (usage.cacheWrite1hTokens ?? 0),
							cacheReadTokens: usage.cacheReadTokens,
							costMicros: costMicros(model, usage),
						})
						.where(row)
						.run();
				},
				drop() {
					db.delete(assistantUsage).where(row).run();
				},
			};
		},
		recordMaintenance(model, usage, webSearches, runId = null) {
			const cost =
				costMicros(model, usage) +
				Math.max(0, Math.floor(webSearches)) * WEB_SEARCH_PRICE_MICROS;
			return alone("maintenance", model, usage, cost, runId);
		},
		recordMemory(model, usage, runId = null) {
			const cost = costMicros(model, usage);
			return alone("memory", model, usage, cost, runId);
		},
		recordPages(model, usage, runId, unpriced) {
			const cost =
				knownModel(model) || unpriced === undefined
					? batchCostMicros(model, usage)
					: unpriced;
			return alone("pages", model, usage, cost, runId);
		},
		recordSort(model, usage, runId) {
			return alone("sort", model, usage, batchCostMicros(model, usage), runId);
		},
		sourceMonthMicros,
		record(chatId, model, usage, runId = null) {
			const cost =
				costMicros(model, usage) +
				Math.max(0, Math.floor(usage.webSearches ?? 0)) *
					WEB_SEARCH_PRICE_MICROS;
			db.transaction((tx) => {
				tx.insert(assistantUsage)
					.values({
						id: randomUUID(),
						chatId,
						runId,
						model,
						inputTokens: usage.inputTokens,
						outputTokens: usage.outputTokens,
						cacheWriteTokens:
							usage.cacheWriteTokens + (usage.cacheWrite1hTokens ?? 0),
						cacheReadTokens: usage.cacheReadTokens,
						costMicros: cost,
						createdAt: clock(),
					})
					.run();
				tx.update(assistantChat)
					.set({ costMicros: sql`${assistantChat.costMicros} + ${cost}` })
					.where(eq(assistantChat.id, chatId))
					.run();
			});
			return {
				costMicros: cost,
				chatMicros: chatMicros(chatId),
				monthMicros: monthMicros(),
				contextTokens: contextTokens(chatId) ?? 0,
			};
		},
		monthMicros,
		chatMicros,
		contextTokens,
		warnings(settings, chatId) {
			const out: UsageWarning[] = [];
			if (chatId !== undefined) {
				const micros = chatMicros(chatId);
				const limitMicros = Math.round(settings.warnChatUsd * 1_000_000);
				if (micros >= limitMicros)
					out.push({ kind: "chat", micros, limitMicros });
			}
			const micros = monthMicros();
			const limitMicros = Math.round(settings.warnMonthUsd * 1_000_000);
			if (micros >= limitMicros)
				out.push({ kind: "month", micros, limitMicros });
			return out;
		},
	};
}
