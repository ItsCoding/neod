import { createAnthropic } from "@ai-sdk/anthropic";
import { type AssistantModel, NEEDS_RETENTION } from "@neo/shared";
import {
	APICallError,
	isStepCount,
	type ModelMessage,
	type StepResult,
	streamText,
	type Tool,
	type ToolSet,
	type UIMessageChunk,
} from "ai";
import type { SecretStore } from "../secrets/store.js";
import {
	type FetchedPage,
	fetchedPagesOf,
	MAX_REQUEST_BYTES,
	MAX_REQUEST_IMAGES,
	partsOfStep,
	requestLoad,
	type StoredPart,
	screenshotClearing,
	TOO_MANY_SCREENSHOTS,
} from "./messages.js";
import { errorDetail, type Logger, ToolFailure } from "./registry.js";
import { isRetentionRefusal, thinkingOptions } from "./thinking.js";
import { StreamMeter, type TokenUsage } from "./usage.js";
import {
	createServerTools,
	SERVER_TOOL_NAMES,
	WEB_FETCH,
	WEB_SEARCH,
} from "./web.js";

// The model loop: one run of the AI SDK over the stored messages, with the tools wrapped
// so that Stop ends a running tool, an unplanned failure gives the fixed sentence "The tool failed.", and a call that needs the
// owner waits for the answer before it runs. Every finished step is handed to `onStep` to be stored, and the tokens of every
// model call to `onUsage`, including a call that Stop cut short.

/** The name of the Anthropic key in the secret store (spec 7). It never leaves the server. */
export const ANTHROPIC_KEY_SECRET = "assistant/anthropic-key";

/**
 * The runner's key reader over the secret store: the key's value, or undefined when none is set or the store has no data key. The
 * value goes to the SDK and nowhere else.
 */
export function keyFromSecrets(
	secrets: Pick<SecretStore, "available" | "get">,
): () => string | undefined {
	return () =>
		secrets.available
			? secrets.get(ANTHROPIC_KEY_SECRET)?.reveal() || undefined
			: undefined;
}

export interface ToolCallInfo {
	toolName: string;
	toolCallId: string;
	input: unknown;
}

export type ToolOutcome = "ran" | "denied" | "stopped";

/** What the SDK gives a tool's `execute` besides the input: the call's id and its abort signal. */
type ToolExecutionOptions = Parameters<NonNullable<Tool["execute"]>>[1];

export interface RunInput {
	model: AssistantModel;
	/** The system prompt: fixed for the chat. It carries the first cache point. */
	system: string;
	/** The stored messages, oldest first. */
	messages: ModelMessage[];
	tools: Record<string, Tool>;
	/** The names of the tools that return screenshots (`ToolDef.returnsScreenshots`): only their old results are cleared. */
	screenshotTools?: readonly string[];
	abortSignal: AbortSignal;
	/** The model calls this run may make. When the model still wants a tool after the last one, the run ends with `step-limit`. */
	maxSteps: number;
	maxOutputTokens?: number;
	/** How long a stop waits for a running tool to end before the model call itself is aborted. Ten seconds by default. */
	stopGraceMs?: number;
	/**
	 * Called before every tool call that is about to run, with a signal that fires when the run is stopped. Resolves "run" to go
	 * on, or "deny" to give the model the denial in place of the result. The harness decides by `decideApproval`; a call that
	 * needs the owner waits here, and the run keeps its slot while it waits.
	 */
	toolApproval?(
		call: ToolCallInfo,
		signal: AbortSignal,
	): Promise<"run" | "deny" | { deny: string }>;
	/**
	 * Web access (web access spec 4.2): when given, the server tools `web_search` and `web_fetch` are part of the run, and
	 * `offer` is asked before every request for the `max_uses` each may have in it. 0 leaves the tool out of that request, and
	 * the tools that are in go after every client tool.
	 */
	web?: {
		offer(): { search: number; fetch: number };
		/**
		 * A server tool call came in a response (a search or a fetch the API made on its own), with its input. Called as the block
		 * arrives, so a use is counted even when the step it belongs to does not complete. A failure of the callback is logged.
		 */
		onUse?(call: { toolName: string; input: unknown }): void;
	};
	/**
	 * Called once for every call that reached the wrapper, when it is over, with what became of it: `ran` (it was executed,
	 * whatever its result), `denied` (the owner did not allow it) or `stopped` (Stop came before it finished). The turn writes its
	 * audit row from this. A call that never got here (invalid input, unknown tool) did nothing and is not reported.
	 */
	onToolCall?(call: ToolCallInfo & { outcome: ToolOutcome }): void;
	/**
	 * Called once per step, when the step is complete: the parts to store. The next model call starts when the returned promise
	 * has settled, so a caller may hold the run at a step boundary (the owner took over the console). It must settle when the run
	 * is stopped.
	 */
	onStep(step: RunStep): void | Promise<void>;
	/** Called once per model call that began to answer, when it ends: the tokens it used (an estimate when it was cut short). */
	onUsage(usage: TokenUsage): void;
	/** Where a failure goes that the owner is not shown the cause of. */
	log: Logger;
}

export interface RunStep {
	parts: StoredPart[];
	finishReason: string;
}

export type RunReason =
	| "step-limit"
	| "output-limit"
	| "model-error"
	| "request-too-large"
	| "no-key"
	| "model-refused";

export interface RunOutcome {
	status: "complete" | "stopped" | "failed";
	/** Why a run failed. */
	reason?: RunReason;
	/** Text of a turn that was cut short; empty otherwise. */
	partialText: string;
	/** What to tell the owner when the run failed. */
	error?: string;
	/** The sentence the thread shows, where the reason's own fixed one would not say what to do. */
	say?: string;
}

/** The sentences for stops that have no reason of their own: a stored run keeps one of `RunReason`. */
export const CHAT_TOO_LONG =
	"This chat is too long for the model. Start a new chat.";
export const ANSWER_WENT_WRONG =
	"The model's answer did not come out right. Send your message again.";

export interface RunHandle {
	uiStream: ReadableStream<UIMessageChunk>;
	outcome: Promise<RunOutcome>;
	stop(): void;
}

/** The seam between the Assistant and whatever runs the model loop. One implementation: the AI SDK. */
export interface Runner {
	run(input: RunInput): RunHandle;
}

// Two cache points per call: on the system prompt (the marker covers the tools and the prompt), and on the call itself, which
// makes the API cache the growing history. Never add a third without counting: a request may carry at most four.
const CACHE = { anthropic: { cacheControl: { type: "ephemeral" as const } } };

// What these models do when nothing is said. Said all the same, so that a changed default changes nothing here.
const EFFORT = "medium";

/** Why the API leaves a thinking block out: an edited history, another model, another account. */
const DROP_REASONS = [
	"prefix_binding_mismatch",
	"model_binding_mismatch",
	"organization_binding_mismatch",
] as const;

/**
 * The call's own provider options: the cache point, thinking and effort, and the clearing of old screenshots
 * (`screenshotClearing`: the API clears them, the history we send is never cut). The clearing marks no cache point, so the count
 * above stays at two.
 */
function callOptions(input: RunInput) {
	const contextManagement = screenshotClearing({
		tools: Object.keys(input.tools),
		screenshotTools: input.screenshotTools ?? [],
		messages: input.messages,
	});
	return {
		anthropic: {
			...CACHE.anthropic,
			...thinkingOptions(EFFORT),
			...(contextManagement && { contextManagement }),
		},
	};
}

/**
 * Thrown by the runner's `fetch` for a request that carries more pictures or bytes than `MAX_REQUEST_IMAGES` or
 * `MAX_REQUEST_BYTES` allow: it is never sent. The message is the sentence the owner reads.
 */
export class RequestTooLarge extends Error {
	constructor(
		readonly images: number,
		readonly bytes: number,
	) {
		super(TOO_MANY_SCREENSHOTS);
		this.name = "RequestTooLarge";
	}
}

/** The bounds of one request. */
export interface RequestLimits {
	maxImages: number;
	maxBytes: number;
}

const causeOf = (error: unknown): unknown =>
	(error as { lastError?: unknown } | undefined)?.lastError ?? error;

/** What the owner may be told about a failed model call: the API's own message, or nothing specific. */
export function describeError(error: unknown, model?: string): string {
	if (error instanceof ToolFailure) return error.message;
	const cause = causeOf(error);
	if (cause instanceof RequestTooLarge) return cause.message;
	if (APICallError.isInstance(cause)) {
		try {
			const message = JSON.parse(cause.responseBody ?? "")?.error?.message;
			// Opus 5.6 is the one model neod offers that Anthropic serves only with 30 days of data retention.
			if (isRetentionRefusal(model, cause.statusCode, message))
				return NEEDS_RETENTION;
			if (typeof message === "string" && message) return message;
		} catch {
			// The body is not JSON.
		}
		return `The model call failed (status ${cause.statusCode ?? "unknown"}).`;
	}
	return "The model call failed.";
}

/** What the model is told in place of a tool's result when the owner stopped the tool before it finished. */
export const STOPPED_TOOL = "[stopped by the owner before it finished]";

/** What the model, the stored turn and the page are told when a tool fails in a way nobody planned for. The detail goes to the log. */
export const TOOL_FAILED = "The tool failed.";

/** What the model is told in place of a tool's result when the owner did not allow the call. */
export const DENIED_TOOL = "[the owner did not allow this call]";

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const SECRET_PAIR =
	/\b(password|passwd|pwd|secret|token|api[_-]?key|key|authorization|cookie|credentials?)\b\s*[:=]\s*(?:(?:bearer|basic)\s+)?\S+/gi;
const LONG_TOKEN = /[A-Za-z0-9_+=-]{24,}/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;
const LOG_MESSAGE_CHARS = 200;

/**
 * What the log gets of an error a tool threw that was not a `ToolFailure` (the tool's input can end up in its text, for example the
 * address in a fetch error): the name, and the message with addresses, `key=value` secrets and long tokens masked, on one line and
 * cut. The model, the stored turn and the page get the fixed sentence anyway.
 */
export function scrubbedErrorDetail(error: unknown): Record<string, unknown> {
	const { name, message } = errorDetail(error) as {
		name?: string;
		message: string;
	};
	const clean = message
		.replace(URL_IN_TEXT, "<url>")
		.replace(
			SECRET_PAIR,
			(_all, key: string) => `${key.toLowerCase()}=<hidden>`,
		)
		.replace(LONG_TOKEN, "<long>")
		.replace(CONTROL, " ")
		.slice(0, LOG_MESSAGE_CHARS);
	return { ...(name !== undefined && { name }), message: clean };
}

/** What the log needs of a failed call: for an API error, its status and address. Never its message, never the request. */
function failureDetail(error: unknown): Record<string, unknown> {
	const cause =
		(error as { lastError?: unknown } | undefined)?.lastError ?? error;
	const api = APICallError.isInstance(cause) ? cause : undefined;
	return { statusCode: api?.statusCode, url: api?.url };
}

/**
 * `fetch` that reads the usage of every streamed answer as it passes by. `onCall` runs once per answer when its stream ends,
 * is cancelled or breaks; an answer whose `message_start` never arrived is not reported.
 */
export function meteredFetch(
	base: typeof fetch,
	onCall: (usage: TokenUsage) => void,
	draining: Set<Promise<void>>,
	limits?: RequestLimits,
): typeof fetch {
	return async (input, init) => {
		// Every request re-sends every screenshot of the chat, so it is counted as it goes out (not after the API would clear
		// it): over a bound it is not sent at all, and the run ends with a sentence instead of the API's raw refusal.
		if (limits && typeof init?.body === "string") {
			const load = requestLoad(init.body);
			if (load.images > limits.maxImages || load.bytes > limits.maxBytes)
				throw new RequestTooLarge(load.images, load.bytes);
		}
		const response = await base(input, init);
		const stream = String(response.headers.get("content-type")).includes(
			"text/event-stream",
		);
		if (!response.body || !response.ok || !stream) return response;
		let maxTokens: number | undefined;
		try {
			const parsed = JSON.parse(String(init?.body ?? "{}")) as {
				max_tokens?: unknown;
			};
			if (typeof parsed.max_tokens === "number") maxTokens = parsed.max_tokens;
		} catch {
			// A body that is not JSON has no limit to read.
		}
		const meter = new StreamMeter(maxTokens);
		const [mine, theirs] = response.body.tee();
		const drain = (async () => {
			try {
				const reader = mine.getReader();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					meter.push(value);
				}
			} catch {
				// A broken or aborted stream still counts: the meter has what arrived.
			} finally {
				if (meter.started) onCall(meter.result());
			}
		})();
		// The run's outcome waits for this, so the cost of a call that Stop cut short is recorded before the run is over.
		draining.add(drain);
		void drain.finally(() => draining.delete(drain));
		return new Response(theirs, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
}

const DEFAULT_BASE_URL = "https://api.anthropic.com/v1";

/**
 * The address of the model API, for the run and for the key check alike, so that they cannot talk to different servers: the
 * injected `baseURL` (tests), else the `ANTHROPIC_BASE_URL` environment variable (which the SDK reads itself when it is not given
 * an address, and the e2e fixture sets; only root can set it), else Anthropic's own address. Without a trailing slash.
 */
export function anthropicBaseURL(injected?: string): string {
	const chosen =
		injected || process.env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_BASE_URL;
	return chosen.replace(/\/+$/, "");
}

export interface RunnerDeps {
	/** The Anthropic key, read for each run. Undefined when none is set: the run then fails at once with `no-key`. */
	apiKey(): string | undefined;
	/** For tests: the fake Anthropic's `/v1` address. Production leaves it out (the API's own address). */
	baseURL?: string;
	fetch?: typeof fetch;
	/** For tests: the bounds of one request. Default: `MAX_REQUEST_IMAGES` and `MAX_REQUEST_BYTES`. */
	limits?: RequestLimits;
}

export function createRunner(deps: RunnerDeps): Runner {
	return {
		run(input) {
			const apiKey = deps.apiKey();
			if (!apiKey) return refused(input);
			const draining = new Set<Promise<void>>();
			const provider = createAnthropic({
				apiKey,
				baseURL: anthropicBaseURL(deps.baseURL),
				fetch: meteredFetch(
					deps.fetch ?? fetch,
					(usage) => {
						try {
							input.onUsage(usage);
						} catch (error) {
							input.log("usage could not be recorded", errorDetail(error));
						}
					},
					draining,
					deps.limits ?? {
						maxImages: MAX_REQUEST_IMAGES,
						maxBytes: MAX_REQUEST_BYTES,
					},
				),
			});
			let partialText = "";
			let settled = false;
			let resolveOutcome!: (outcome: RunOutcome) => void;
			const outcome = new Promise<RunOutcome>((resolve) => {
				resolveOutcome = resolve;
			});
			// Aborted when the outcome settles as a failure, so the SDK starts no further call on a turn that is closed.
			const own = new AbortController();
			// A stop while a tool runs ends the tool (toolAbort); its step is still completed and stored, and the loop ends
			// after it. A stop while the model writes, or after the grace period, aborts the call itself (stopAbort).
			const toolAbort = new AbortController();
			const stopAbort = new AbortController();
			let executing = 0;
			let stopRequested = false;
			// The first call wins. A failure is logged here, once, because the owner is shown only its sentence.
			const settle = (result: RunOutcome, failure?: { error: unknown }) => {
				if (settled) return;
				settled = true;
				if (failure)
					input.log("model call failed", failureDetail(failure.error));
				if (result.status === "failed") own.abort();
				resolveOutcome(result);
			};

			// What the API says it cleared (`context_management.applied_edits`, which the SDK puts in the provider metadata):
			// counts at info level, never content, so that a live run shows the clearing works. Nothing is logged for a call that
			// cleared nothing.
			const logCleared = (metadata: unknown) => {
				const applied = (
					metadata as
						| {
								anthropic?: {
									contextManagement?: {
										appliedEdits?: {
											type?: string;
											clearedToolUses?: number;
											clearedInputTokens?: number;
										}[];
									} | null;
								};
						  }
						| undefined
				)?.anthropic?.contextManagement?.appliedEdits;
				for (const edit of applied ?? []) {
					if (edit.type !== "clear_tool_uses_20250919") continue;
					input.log(
						"old tool results were cleared",
						{
							clearedToolUses: edit.clearedToolUses,
							clearedInputTokens: edit.clearedInputTokens,
						},
						"info",
					);
				}
			};

			// Thinking blocks the API left out of a request (`input_transformations`): counts by reason, never content, for every
			// request whose answer reports them, noughts too. Only the reasons known here are counted, so no text from outside gets
			// into the log.
			const logDropped = (metadata: unknown) => {
				const transformations = (
					metadata as
						| {
								anthropic?: {
									inputTransformations?: {
										type?: string;
										reason?: string;
									}[];
								};
						  }
						| undefined
				)?.anthropic?.inputTransformations;
				if (!transformations) return;
				const counts = Object.fromEntries(
					DROP_REASONS.map((name) => [
						name,
						transformations.filter(
							(t) => t.type === "thinking_dropped" && t.reason === name,
						).length,
					]),
				);
				input.log("thinking left out of this request", counts, "info");
			};

			const toolSignal = AbortSignal.any([
				input.abortSignal,
				own.signal,
				toolAbort.signal,
			]);

			// The calls of a run go one after another, in the order the model gave them, though the SDK starts all calls of a step
			// at once: a click must have landed before the typing that follows it, and only one approval card is open at a time.
			// Each call (its approval and its execution) starts when the one before it has ended.
			let queue: Promise<unknown> = Promise.resolve();

			// Counts the tool in and out while it runs. A stop ends the tool, and its own refusal becomes its result. Any other
			// error is a ToolFailure with a fixed sentence: the SDK would otherwise give the model the error's own text.
			const counted = (name: string, wrapped: Tool): Tool => {
				const execute = wrapped.execute;
				if (!execute) return wrapped;
				const call = async (args: unknown, options: ToolExecutionOptions) => {
					const info = {
						toolName: name,
						toolCallId: options.toolCallId,
						input: args,
					};
					let outcome: ToolOutcome = "ran";
					try {
						// A stop that came while this call waited in the queue: nothing of it runs, and nobody is asked.
						if (toolAbort.signal.aborted) {
							outcome = "stopped";
							return { text: STOPPED_TOOL, stopped: true };
						}
						if (input.toolApproval) {
							const verdict = await input.toolApproval(info, toolSignal);
							if (toolAbort.signal.aborted) {
								outcome = "stopped";
								return { text: STOPPED_TOOL, stopped: true };
							}
							if (verdict !== "run") {
								outcome = "denied";
								return {
									text: verdict === "deny" ? DENIED_TOOL : verdict.deny,
									denied: true,
								};
							}
						}
						return await execute(args, {
							...options,
							abortSignal: toolSignal,
						});
					} catch (error) {
						if (toolAbort.signal.aborted) {
							outcome = "stopped";
							return { text: STOPPED_TOOL, stopped: true };
						}
						// A failure is a result, not a throw: the SDK would put the error's class name in front of the sentence.
						if (error instanceof ToolFailure)
							return { text: error.message, failed: true };
						input.log("tool failed", {
							tool: name,
							...scrubbedErrorDetail(error),
						});
						return { text: TOOL_FAILED, failed: true };
					} finally {
						try {
							input.onToolCall?.({ ...info, outcome });
						} catch (error) {
							input.log(
								"a tool call could not be reported",
								errorDetail(error),
							);
						}
					}
				};
				return {
					...wrapped,
					execute: (args: unknown, options: ToolExecutionOptions) => {
						// Counted from the moment the SDK starts the call, so a stop sees the calls that wait in the queue too.
						executing += 1;
						const result = queue
							.then(() => call(args, options))
							.finally(() => {
								executing -= 1;
							});
						queue = result.catch(() => undefined);
						return result;
					},
				} as Tool;
			};

			// The server tools of web access go last in the request, and only when the turn offers them (`input.web`). Their `max_uses`
			// is read when the request is built, so a run never gets more uses than what is left of its budget.
			const clientTools = Object.fromEntries(
				Object.entries(input.tools).map(([name, tool]) => [
					name,
					counted(name, tool),
				]),
			);
			const offered = { search: 0, fetch: 0 };
			const tools: Record<string, Tool> = input.web
				? {
						...clientTools,
						...createServerTools(provider, input.model, offered),
					}
				: clientTools;
			const toolSettings = input.web
				? {
						toolOrder: [...Object.keys(clientTools), ...SERVER_TOOL_NAMES],
						prepareStep: () => {
							const offer = input.web?.offer() ?? { search: 0, fetch: 0 };
							offered.search = offer.search;
							offered.fetch = offer.fetch;
							return {
								activeTools: [
									...Object.keys(clientTools),
									...(offer.search > 0 ? [WEB_SEARCH] : []),
									...(offer.fetch > 0 ? [WEB_FETCH] : []),
								],
							};
						},
					}
				: {};

			// The model's answer reaches the page as one stream, whatever number of calls make it: a paused turn (`pause_turn`, which
			// the server tools can end a response with) is continued by sending the same request again with what the model said so far,
			// and each continuation is one more segment of this stream. Only the first segment's `start` and the last one's `finish`
			// are passed on.
			let uiController!: ReadableStreamDefaultController<UIMessageChunk>;
			// The page's side may have gone (a closed tab): the run goes on and its stream is read to the end all the same.
			const emit = (chunk: UIMessageChunk) => {
				try {
					uiController.enqueue(chunk);
				} catch {
					// Nobody reads this stream any more.
				}
			};
			const ui = new ReadableStream<UIMessageChunk>({
				start(controller) {
					uiController = controller;
				},
			});
			let stepsDone = 0;
			let lastRaw: string | undefined;
			let continuing = false;
			// What the segments before the current one said, as the SDK's own messages: the paused turn goes back unchanged.
			const carried: ModelMessage[] = [];
			let segments = 0;
			// The server calls of a paused answer that have no result yet. The result comes with the next answer, so each call is
			// stored with that one; the rest of the paused answer is stored at once.
			let held: StepResult<ToolSet>["content"] = [];
			// While a call is held, the pages fetched so far stay known: the next answer may cite them.
			let heldPages: FetchedPage[] = [];
			const openServerCalls = (content: StepResult<ToolSet>["content"]) =>
				content.filter(
					(part) =>
						part.type === "tool-call" &&
						part.providerExecuted === true &&
						!content.some(
							(other) =>
								(other.type === "tool-result" || other.type === "tool-error") &&
								other.toolCallId === part.toolCallId,
						),
				);

			const startSegment = () => {
				segments += 1;
				const first = segments === 1;
				lastRaw = undefined;
				const result = streamText({
					model: provider(input.model),
					instructions: {
						role: "system",
						content: input.system,
						providerOptions: CACHE,
					},
					messages: [...input.messages, ...carried],
					allowSystemInMessages: true,
					tools,
					...toolSettings,
					stopWhen: [
						isStepCount(Math.max(1, input.maxSteps - stepsDone)),
						() => stopRequested,
						// Only a finished answer, a pause (which is "stop") and a tool call go on. Every other stop ends the run.
						({ steps }) => {
							const reason = steps.at(-1)?.finishReason;
							return reason !== "stop" && reason !== "tool-calls";
						},
					],
					maxOutputTokens: input.maxOutputTokens,
					abortSignal: AbortSignal.any([
						input.abortSignal,
						own.signal,
						stopAbort.signal,
					]),
					// Every request carries the whole history, every screenshot in it; the API clears the old ones before the model
					// reads the prompt, and the store and the page keep them all.
					providerOptions: callOptions(input),
					onChunk({ chunk }) {
						if (chunk.type === "text-delta") partialText += chunk.text;
						if (chunk.type === "tool-call" && chunk.providerExecuted === true) {
							try {
								input.web?.onUse?.({
									toolName: chunk.toolName,
									input: chunk.input,
								});
							} catch (error) {
								input.log(
									"a web use could not be recorded",
									errorDetail(error),
								);
							}
						}
					},
					async onStepFinish(step) {
						// A step that ended in an error is not stored: the placeholder that the turn stores stands for it.
						if (settled) return;
						stepsDone += 1;
						lastRaw = step.rawFinishReason;
						logCleared(step.providerMetadata);
						logDropped(step.providerMetadata);
						partialText = "";
						// A refused answer, or one that does not fit its schema, is not to be used: nothing of it is stored, so nothing of
						// it goes back with the next request. An answer cut off by a limit is real text and stays.
						if (
							step.finishReason === "content-filter" ||
							step.rawFinishReason === "schema_enforcement_failed"
						)
							return;
						let content = [...held, ...step.content];
						held = [];
						if (
							step.rawFinishReason === "pause_turn" &&
							stepsDone < input.maxSteps
						) {
							held = openServerCalls(content);
							content = content.filter((part) => !held.includes(part));
						}
						const earlier = heldPages;
						heldPages =
							held.length > 0 ? [...earlier, ...fetchedPagesOf(content)] : [];
						// only the call: it comes with its result
						if (content.length === 0) return;
						const parts = partsOfStep(content, earlier);
						await input.onStep({ parts, finishReason: step.finishReason });
					},
					onFinish({ finishReason }) {
						// The steps that completed were stored by onStep. What the last step says decides the outcome: an answer cut at the
						// output limit, or a loop that the step limit stopped while the model still wanted a tool, is a failure. Neither is a
						// model failure, so neither is logged as one. A stop comes first: its last step ends with tool-calls.
						if (stopRequested)
							return settle({ status: "stopped", partialText: "" });
						if (lastRaw === "model_context_window_exceeded") {
							return settle({
								status: "failed",
								reason: "output-limit",
								partialText,
								error: CHAT_TOO_LONG,
								say: CHAT_TOO_LONG,
							});
						}
						if (finishReason === "length") {
							return settle({
								status: "failed",
								reason: "output-limit",
								partialText,
								error: "The answer was cut off at the output limit.",
							});
						}
						// A paused turn goes on with another call, as long as the step limit allows one (every call is a step).
						if (finishReason === "stop" && lastRaw === "pause_turn") {
							if (stepsDone < input.maxSteps) {
								continuing = true;
								return;
							}
							return settle({
								status: "failed",
								reason: "step-limit",
								partialText,
								error: `The Assistant stopped after ${input.maxSteps} steps without finishing.`,
							});
						}
						if (finishReason === "tool-calls") {
							return settle({
								status: "failed",
								reason: "step-limit",
								partialText,
								error: `The Assistant stopped after ${input.maxSteps} steps without finishing.`,
							});
						}
						// The model declined (stop_reason "refusal", which the SDK reports as "content-filter"): without this a refused turn
						// would end silently as a finished, possibly empty, answer. Not logged as a model failure: the API did answer.
						if (finishReason === "content-filter") {
							return settle({
								status: "failed",
								reason: "model-refused",
								partialText,
								error: "The model declined to continue.",
							});
						}
						// A schema stop (`schema_enforcement_failed`), or a stop this neod does not know, ends in a sentence.
						if (finishReason !== "stop") {
							return settle({
								status: "failed",
								reason: "model-error",
								partialText,
								error: ANSWER_WENT_WRONG,
								say: ANSWER_WENT_WRONG,
							});
						}
						settle({ status: "complete", partialText: "" });
					},
					onAbort() {
						settle({ status: "stopped", partialText });
					},
					onError({ error }) {
						const cause = causeOf(error);
						if (cause instanceof RequestTooLarge) {
							// Not a failure of the model call: counts only (never content), and the sentence for the owner.
							input.log(
								"a request was not sent: too many screenshots",
								{ images: cause.images, bytes: cause.bytes },
								"info",
							);
							return settle({
								status: "failed",
								reason: "request-too-large",
								partialText,
								error: TOO_MANY_SCREENSHOTS,
							});
						}
						const said = describeError(error, input.model);
						settle(
							{
								status: "failed",
								reason: "model-error",
								partialText,
								error: said,
								...(said === NEEDS_RETENTION && { say: said }),
							},
							{ error },
						);
					},
				});

				// Keep reading even if the browser goes away, so the turn finishes and is stored.
				let streamError: unknown;
				const consumed = Promise.resolve(
					result.consumeStream({
						onError: (error) => {
							streamError = error;
						},
					}),
				);
				let heldFinish: UIMessageChunk | undefined;
				const pumped = (async () => {
					const reader = result
						.toUIMessageStream({
							sendReasoning: false,
							onError: (error) => describeError(error, input.model),
						})
						.getReader();
					try {
						for (;;) {
							const { done, value } = await reader.read();
							if (done) break;
							if (value.type === "start" && !first) continue;
							if (value.type === "finish") {
								heldFinish = value;
								continue;
							}
							emit(value);
						}
					} catch (error) {
						streamError ??= error;
					}
				})();
				void Promise.all([consumed, pumped]).then(async () => {
					if (continuing && !settled && !stopRequested) {
						continuing = false;
						try {
							carried.push(...(await result.response).messages);
							return startSegment();
						} catch (error) {
							return settle(
								{
									status: "failed",
									reason: "model-error",
									partialText,
									error: "The model call ended unexpectedly.",
								},
								{ error },
							);
						}
					}
					if (heldFinish) emit(heldFinish);
					try {
						uiController.close();
					} catch {
						// The page's side closed it.
					}
					// A Stop between a paused segment and its continuation: the run was stopped, the model did not fail.
					if (continuing && stopRequested)
						return settle({ status: "stopped", partialText: "" });
					settle(
						{
							status: "failed",
							reason: "model-error",
							partialText,
							error: "The model call ended unexpectedly.",
						},
						{
							error:
								streamError ??
								new Error("the model stream ended without a result"),
						},
					);
				});
			};
			startSegment();

			return {
				uiStream: ui,
				outcome: outcome.then(async (result) => {
					// A call that was cut short is still being read to its end; a bounded wait keeps a stuck stream from holding the run.
					await Promise.race([
						Promise.allSettled([...draining]),
						new Promise((resolve) => setTimeout(resolve, 2_000).unref()),
					]);
					// A paused answer whose continuation never came is stored as it was.
					if (held.length > 0) {
						const parts = partsOfStep(held);
						held = [];
						await input.onStep({ parts, finishReason: "stop" });
					}
					return result;
				}),
				stop() {
					if (settled || stopRequested) return;
					stopRequested = true;
					// A tool that starts after this stop, before the step ends, gets the stop too.
					toolAbort.abort();
					if (executing === 0) {
						stopAbort.abort();
						return;
					}
					// A tool that ignores its signal must not hold the chat for ever: after the grace period the call is aborted too.
					setTimeout(() => {
						if (!settled) stopAbort.abort();
					}, input.stopGraceMs ?? 10_000).unref();
				},
			};
		},
	};
}

/** The handle of a run that could not start: no key. The stream says why. */
function refused(input: RunInput): RunHandle {
	const error =
		"No Anthropic API key is set. Add one in the Assistant settings.";
	input.log("model call refused: no key", {});
	return {
		uiStream: new ReadableStream<UIMessageChunk>({
			start(controller) {
				controller.enqueue({ type: "error", errorText: error });
				controller.close();
			},
		}),
		outcome: Promise.resolve({
			status: "failed",
			reason: "no-key",
			partialText: "",
			error,
		}),
		stop() {},
	};
}
