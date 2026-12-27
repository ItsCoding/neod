import { createAnthropic } from "@ai-sdk/anthropic";
import {
	type AssistantModel,
	CHANGELOG_LIMITS,
	type ChangelogReportBody,
	ChangelogRisk,
	NeoError,
} from "@neo/shared";
import {
	isStepCount,
	jsonSchema,
	type ModelMessage,
	streamText,
	type Tool,
	tool,
} from "ai";
import {
	anthropicBaseURL,
	describeError,
	meteredFetch,
} from "../assistant/runner.js";
import { thinkingOptions } from "../assistant/thinking.js";
import {
	type CountedTokens,
	type TokenUsage,
	type Usage,
	usageFromMessage,
} from "../assistant/usage.js";
import {
	type PromptInput,
	SUBMIT_REPORT,
	SUBMIT_REPORT_DESCRIPTION,
	SUBMIT_REPORT_SCHEMA,
	SYSTEM_PROMPT,
	userContent,
} from "./prompt.js";
import { clean } from "./text.js";

// The model call of a changelog report (spec 7.3): one call per group, through the same `@ai-sdk/anthropic` stack as the Assistant,
// with web search and web fetch (the API runs them) and one client tool, `submit_report`, that does nothing on neo. A reply that
// pauses (`pause_turn`) is sent back and continued, at most 4 times. A refusal, a hit on max_tokens, or an end without a report
// makes the result `incomplete` with the reason; an API error that gives no report at all is `failed`.

/** The report and the thinking before it: thinking counts towards this, and neod never turns it off. */
const MAX_OUTPUT_TOKENS = 16_000;
const CACHE = { anthropic: { cacheControl: { type: "ephemeral" as const } } };

export interface AnalyzerDeps {
	/** The Anthropic key, read for each call. Undefined: nothing is called. */
	apiKey(): string | undefined;
	/** The Assistant's current model setting. */
	model(): AssistantModel;
	usage: Pick<Usage, "recordMaintenance">;
	/** For tests: the fake Anthropic's `/v1` address. */
	baseURL?: string;
	fetch?: typeof fetch;
	maxOutputTokens?: number;
	/** Tries again this many times after a 429 or 5xx (the SDK's backoff). Default 2. */
	maxRetries?: number;
}

export interface AnalyzeOptions {
	signal?: AbortSignal;
	/** The job's id, written to the usage rows. */
	runId?: string | null;
	/** One line for the job's log (web uses, continuations). */
	log?: (line: string) => void;
}

export interface AnalyzeResult {
	status: "ok" | "incomplete" | "failed";
	/** Present when `status` is `ok`. */
	report: ChangelogReportBody | null;
	/** Plain words, for a result that is not `ok`. */
	reason: string | null;
	model: string;
	inputTokens: number;
	outputTokens: number;
	webSearches: number;
	webFetches: number;
	costMicros: number;
	/** How many times a paused reply was continued. */
	continuations: number;
}

export interface Analyzer {
	/** Whether a key is set (the tab offers no run without one). */
	available(): boolean;
	analyze(input: PromptInput, options?: AnalyzeOptions): Promise<AnalyzeResult>;
}

const HTTPS = /^https:\/\/[^\s<>"]+$/;

const trimText = (value: unknown, max: number): string =>
	typeof value === "string"
		? clean(value)
				.replace(/[ \t]+/g, " ")
				.trim()
				.slice(0, max)
		: "";

const strings = (value: unknown, count: number, chars: number): string[] =>
	Array.isArray(value)
		? value
				.map((v) => trimText(v, chars))
				.filter((v) => v !== "")
				.slice(0, count)
		: [];

/**
 * The report out of what `submit_report` was called with. Only the shape is strict: a missing or unknown `risk`, or no summary,
 * is no report. Lengths are cut to the limits, a link that is not https is dropped, and the citations of the web tools are added
 * to the model's own sources (without repeats) up to the limit.
 */
export function parseReport(
	input: unknown,
	citations: { url: string; title?: string | null }[] = [],
): ChangelogReportBody | null {
	if (typeof input !== "object" || input === null) return null;
	const raw = input as Record<string, unknown>;
	const risk = ChangelogRisk.safeParse(raw.risk);
	const summary = trimText(raw.summary, CHANGELOG_LIMITS.summaryChars);
	if (!risk.success || summary === "") return null;
	const sources: { url: string; note: string }[] = [];
	const seen = new Set<string>();
	const add = (url: unknown, note: unknown) => {
		if (typeof url !== "string") return;
		const clean_ = url.trim().slice(0, CHANGELOG_LIMITS.urlChars);
		if (!HTTPS.test(clean_) || seen.has(clean_)) return;
		if (sources.length >= CHANGELOG_LIMITS.sources) return;
		seen.add(clean_);
		sources.push({
			url: clean_,
			note: trimText(note, CHANGELOG_LIMITS.sourceNoteChars),
		});
	};
	if (Array.isArray(raw.sources))
		for (const s of raw.sources as Array<Record<string, unknown>>)
			add(s?.url, s?.note);
	for (const c of citations) add(c.url, c.title ?? "");
	return {
		risk: risk.data,
		summary,
		breaking: strings(
			raw.breaking,
			CHANGELOG_LIMITS.breaking,
			CHANGELOG_LIMITS.itemChars,
		),
		actions: strings(
			raw.actions,
			CHANGELOG_LIMITS.actions,
			CHANGELOG_LIMITS.itemChars,
		),
		sources,
	};
}

const num = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: 0;

interface RoundUsage {
	tokens: CountedTokens;
	webSearches: number;
	webFetches: number;
}

/** The tokens and the server tool counts of one reply, from the usage the API sent (the provider keeps it raw). */
function roundUsage(
	metadata: unknown,
	countedSearches: number,
	countedFetches: number,
): RoundUsage {
	const raw = (
		metadata as { anthropic?: { usage?: Record<string, unknown> } } | undefined
	)?.anthropic?.usage;
	const server = (raw?.server_tool_use ?? {}) as Record<string, unknown>;
	const has = (k: string) => typeof server[k] === "number";
	return {
		tokens: usageFromMessage({ usage: raw }),
		webSearches: has("web_search_requests")
			? num(server.web_search_requests)
			: countedSearches,
		webFetches: has("web_fetch_requests")
			? num(server.web_fetch_requests)
			: countedFetches,
	};
}

export function createAnalyzer(deps: AnalyzerDeps): Analyzer {
	return {
		available: () => Boolean(deps.apiKey()),
		async analyze(input, options = {}) {
			const apiKey = deps.apiKey();
			if (!apiKey)
				throw new NeoError("UNAVAILABLE", "Set up the Assistant's API key");
			const model = deps.model();
			const log = options.log ?? (() => undefined);
			// What the stream of an answer reported, also of one that ends early.
			let seen: TokenUsage | undefined;
			const draining = new Set<Promise<void>>();
			const provider = createAnthropic({
				apiKey,
				baseURL: anthropicBaseURL(deps.baseURL),
				fetch: meteredFetch(
					deps.fetch ?? fetch,
					(used) => {
						seen = used;
					},
					draining,
				),
			});
			const tools = {
				// `as Tool`: the provider package brings its own copy of the tool types (as in `assistant/web.ts`).
				web_search: provider.tools.webSearch_20260209({
					maxUses: CHANGELOG_LIMITS.maxWebSearches,
				}) as Tool,
				web_fetch: provider.tools.webFetch_20260209({
					maxUses: CHANGELOG_LIMITS.maxWebFetches,
				}) as Tool,
				// A client tool that is never executed: its input is the report, and nothing on neo reacts to it.
				[SUBMIT_REPORT]: tool({
					description: SUBMIT_REPORT_DESCRIPTION,
					inputSchema: jsonSchema(SUBMIT_REPORT_SCHEMA as never),
					strict: true,
				}),
			};
			const messages: ModelMessage[] = [
				{ role: "user", content: userContent(input) },
			];
			const total: AnalyzeResult = {
				status: "incomplete",
				report: null,
				reason: null,
				model,
				inputTokens: 0,
				outputTokens: 0,
				webSearches: 0,
				webFetches: 0,
				costMicros: 0,
				continuations: 0,
			};
			const citations: { url: string; title?: string | null }[] = [];
			const finish = (
				status: AnalyzeResult["status"],
				reason: string | null,
				report: ChangelogReportBody | null = null,
			): AnalyzeResult => ({ ...total, status, reason, report });
			/** Books one answer and adds it to the run's totals. */
			const book = (used: RoundUsage) => {
				const cost = deps.usage.recordMaintenance(
					model,
					used.tokens,
					used.webSearches,
					options.runId ?? null,
				);
				total.inputTokens +=
					used.tokens.inputTokens +
					used.tokens.cacheWriteTokens +
					used.tokens.cacheWrite1hTokens +
					used.tokens.cacheReadTokens;
				total.outputTokens += used.tokens.outputTokens;
				total.webSearches += used.webSearches;
				total.webFetches += used.webFetches;
				total.costMicros += cost.costMicros;
			};
			/** An answer that ended early: what its stream reported is booked, and the run's status is as before it. */
			const broken = async (reason: string): Promise<AnalyzeResult> => {
				const status =
					total.inputTokens + total.outputTokens > 0 ? "incomplete" : "failed";
				await Promise.race([
					Promise.allSettled([...draining]),
					new Promise((resolve) => setTimeout(resolve, 2_000).unref()),
				]);
				if (seen)
					book({
						tokens: {
							inputTokens: seen.inputTokens,
							outputTokens: seen.outputTokens,
							cacheWriteTokens: seen.cacheWriteTokens,
							cacheWrite1hTokens: seen.cacheWrite1hTokens ?? 0,
							cacheReadTokens: seen.cacheReadTokens,
						},
						webSearches: seen.webSearches ?? 0,
						webFetches: seen.webFetches ?? 0,
					});
				seen = undefined;
				return finish(status, reason);
			};

			for (let round = 0; round <= CHANGELOG_LIMITS.maxContinuations; round++) {
				if (options.signal?.aborted)
					throw new NeoError("CONFLICT", "cancelled");
				let streamError: unknown;
				seen = undefined;
				const result = streamText({
					model: provider(model),
					instructions: {
						role: "system",
						content: SYSTEM_PROMPT,
						providerOptions: CACHE,
					},
					messages,
					tools,
					toolChoice: "auto",
					// a continuation sends the answer back, thinking and all
					providerOptions: { anthropic: thinkingOptions("medium") },
					stopWhen: isStepCount(1),
					maxRetries: deps.maxRetries ?? 2,
					maxOutputTokens: deps.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
					...(options.signal ? { abortSignal: options.signal } : {}),
					onError({ error }) {
						streamError = error;
					},
				});
				let rawFinish: string | undefined;
				let metadata: unknown;
				let content: Awaited<typeof result.content>;
				let toolCalls: Awaited<typeof result.toolCalls>;
				let sources: Awaited<typeof result.sources>;
				let responseMessages: ModelMessage[];
				try {
					rawFinish = await result.rawFinishReason;
					metadata = await result.providerMetadata;
					content = await result.content;
					toolCalls = await result.toolCalls;
					sources = await result.sources;
					responseMessages = (await result.response).messages;
				} catch (error) {
					if (options.signal?.aborted) {
						await broken("cancelled");
						throw new NeoError("CONFLICT", "cancelled");
					}
					return broken(describeError(streamError ?? error, model));
				}
				if (streamError !== undefined)
					return broken(describeError(streamError, model));
				const counted = (name: string) =>
					content.filter(
						(p) =>
							p.type === "tool-call" &&
							p.toolName === name &&
							p.providerExecuted,
					).length;
				const used = roundUsage(
					metadata,
					counted("web_search"),
					counted("web_fetch"),
				);
				book(used);
				if (used.webSearches + used.webFetches > 0)
					log(
						`Web: ${used.webSearches} search${used.webSearches === 1 ? "" : "es"}, ${used.webFetches} fetch${used.webFetches === 1 ? "" : "es"}`,
					);

				// The API says the report does not fit its schema: nothing of this answer is used, its sources neither, and the
				// same request goes again, within the calls a run may make.
				if (rawFinish === "schema_enforcement_failed") {
					if (round === CHANGELOG_LIMITS.maxContinuations)
						return finish(
							"incomplete",
							"The model's report did not match its format",
						);
					log("The report did not fit its format; asking again");
					continue;
				}
				for (const s of sources)
					if (s.sourceType === "url")
						citations.push({ url: s.url, title: s.title ?? null });
				const submitted = toolCalls.find((c) => c.toolName === SUBMIT_REPORT);
				if (submitted) {
					const report = parseReport(submitted.input, citations);
					return report
						? finish("ok", null, report)
						: finish(
								"incomplete",
								"The model's report did not match its format",
							);
				}
				if (rawFinish === "refusal")
					return finish(
						"incomplete",
						"The model declined to read this changelog",
					);
				if (rawFinish === "max_tokens")
					return finish(
						"incomplete",
						"The model ran out of room before it sent a report",
					);
				if (rawFinish === "pause_turn") {
					if (round === CHANGELOG_LIMITS.maxContinuations)
						return finish(
							"incomplete",
							`The model was still working after ${CHANGELOG_LIMITS.maxContinuations} continuations`,
						);
					total.continuations += 1;
					log(`The model paused; continuing (${total.continuations})`);
					messages.push(...responseMessages);
					continue;
				}
				return finish("incomplete", "The model ended without sending a report");
			}
			return finish("incomplete", "The model ended without sending a report");
		},
	};
}
