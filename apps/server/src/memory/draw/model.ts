import { createHmac, randomBytes } from "node:crypto";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { MemoryDrawSettings } from "@neo/shared";
import { generateText, jsonSchema, Output } from "ai";
import { anthropicBaseURL } from "../../assistant/runner.js";
import { isRetentionRefusal } from "../../assistant/thinking.js";
import {
	type CountedTokens,
	costMicros,
	type Usage,
	usageFromMessage,
} from "../../assistant/usage.js";
import { neverSent } from "../never-sent.js";
import { DRAW_CHARS } from "./input.js";
import { drawPrompt, drawRequest } from "./prompt.js";
import type { DrawCall, DrawnFact } from "./types.js";

// Memory's calls to the model, drawing facts and writing the answer about a week: no tools, a fixed answer shape, a monthly
// limit that is checked before anything is sent. Nothing of a row or an answer is logged. Memory sends text to Anthropic
// here and, for the pages, as batches (`pages/batches.ts`), nowhere else.

export type DrawFail =
	| "off"
	| "no-key"
	| "limit"
	| "held"
	| "refused"
	| "cut"
	| "invalid"
	| "api"
	/** The account keeps too little for the model: asking again changes nothing until one of the two changes. */
	| "retention";

/**
 * Whether what a call holds may still go: the project's answer, its block, and that it is all still there. Every call takes
 * one, so that no caller can send without it. It is asked right before every request, a retry too, and while one is out,
 * which is then stopped. No, or no answer: `held`, and nothing is sent. `away` is true while one is out: what it holds
 * has been sent, and only what is worth taking the request back counts then.
 */
export type Still = (away?: boolean) => boolean;

/** A call that gave nothing to use. With `retention`: the model it called and the tag of the key it went with. */
export type DrawFailed = {
	ok: false;
	code: DrawFail;
	model?: string;
	key?: string;
};

/**
 * A key as something to compare, which is not the key. Its secret is this process's own, so a tag means nothing outside it:
 * never store one, or compare it with one of an earlier run.
 */
const TAG_SECRET = randomBytes(32);
const tagOf = (key: string) =>
	createHmac("sha256", TAG_SECRET).update(key).digest("hex");

export interface DrawModel {
	ready(): "ready" | "no-key" | "limit" | "off";
	/** Whether there is an API key, switched on or not. */
	keyed(): boolean;
	/** Tells one key from another, to notice that it changed. Kept in memory only, never stored or logged. */
	keyTag?(): string | undefined;
	/** Whether all of these calls still fit below the limit: none of them is made for nothing then. */
	affords(calls: DrawCall[]): boolean;
	/** `notes`, `summary`: what the answer holds of them, when the call asked (`acceptNotes`). */
	draw(
		call: DrawCall,
		still: Still,
		signal?: AbortSignal,
	): Promise<
		| { ok: true; facts: DrawnFact[]; notes?: unknown; summary?: unknown }
		| DrawFailed
	>;
	/** Writes from data in a fixed shape (the answer about a week), under the same switch, key, limit and meter. */
	write?(
		request: WriteRequest,
		still: Still,
		signal?: AbortSignal,
	): Promise<{ ok: true; output: unknown } | DrawFailed>;
}

export interface WriteRequest {
	system: string;
	prompt: string;
	schema: object;
}

const MAX_OUTPUT = 8000;
/** With running notes and the summary in the same answer, it needs more. */
const MAX_OUTPUT_NOTING = 12_000;
const maxOutput = (call: Pick<DrawCall, "notes">) =>
	call.notes ? MAX_OUTPUT_NOTING : MAX_OUTPUT;
/** A call that hangs would stop everything after it. */
const TIMEOUT_MS = 5 * 60_000;
/** How often a call that is out is asked whether it may still be. */
const WATCH_MS = 1000;

export interface DrawModelDeps {
	apiKey(): string | undefined;
	settings(): MemoryDrawSettings;
	usage: Pick<Usage, "reserveMemory" | "sourceMonthMicros">;
	/** For tests: the fake's `/v1` address. */
	baseURL?: string;
	fetch?: typeof fetch;
	maxRetries?: number;
	watchMs?: number;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

/** The most a call of so many characters can take: a token is at least three characters, and the answer is full. */
const worstCase = (chars: number, output: number) => ({
	inputTokens: Math.ceil(chars / 3),
	outputTokens: output,
	cacheWriteTokens: 0,
	cacheReadTokens: 0,
});

export const worstCaseMicros = (
	model: string,
	chars: number,
	output = MAX_OUTPUT,
) => costMicros(model, worstCase(chars, output));

/** The characters a call sends. */
export const charsOf = (call: DrawCall) =>
	drawRequest(call).system.length + drawPrompt(call).length;

export function createDrawModel(deps: DrawModelDeps): DrawModel {
	const { usage, log } = deps;
	/** One call at a time, so that two cannot pass the limit together. */
	let tail: Promise<unknown> = Promise.resolve();

	const over = (settings: MemoryDrawSettings, chars: number, output?: number) =>
		usage.sourceMonthMicros("memory") +
			worstCaseMicros(settings.model, chars, output) >
		settings.limitUsd * 1_000_000;

	function blocked(chars: number, output?: number) {
		const settings = deps.settings();
		if (!settings.on) return "off";
		if (!deps.apiKey()) return "no-key";
		return over(settings, chars, output) ? "limit" : null;
	}

	/** The one way out to the model: no request leaves it without `still` saying yes. */
	async function send(
		{ system, prompt, schema }: WriteRequest,
		still: Still,
		signal?: AbortSignal,
		output_ = MAX_OUTPUT,
	): Promise<{ ok: true; output: unknown } | DrawFailed> {
		const code = blocked(system.length + prompt.length, output_);
		if (code) return { ok: false, code };
		const withdrawn = new AbortController();
		/** Asks, and stops what is out when the answer is no. */
		const may = (away?: boolean) => {
			let yes = false;
			try {
				yes = still(away);
			} catch {
				// what cannot be told is not sent
			}
			if (!yes) withdrawn.abort();
			return yes;
		};
		if (!may()) return { ok: false, code: "held" };
		const { model } = deps.settings();
		const key = deps.apiKey() as string;
		let tokens: CountedTokens | undefined;
		let stop: unknown;
		let past: "limit" | null = null;
		let retention = false;
		const base = deps.fetch ?? fetch;
		const chars = system.length + prompt.length;
		/** Where this cannot be written, the worst case stays, which is the safe side. */
		const note = (write: () => void) => {
			try {
				write();
			} catch {
				log?.("memory: the cost of a call could not be recorded");
			}
		};
		// here every request passes, the retries too; the cost is read from the answer itself, so that an answer that cannot
		// be used is paid for too
		const metered: typeof fetch = async (input, init) => {
			if (!may() || init?.signal?.aborted) throw new Error("held");
			// a request before this one may still be counted at its worst
			if (over(deps.settings(), chars, output_)) {
				past = "limit";
				throw new Error(past);
			}
			const paid = usage.reserveMemory(model, worstCase(chars, output_));
			let response: Response;
			try {
				response = await base(input, init);
			} catch (error) {
				if (neverSent(error)) note(paid.drop);
				throw error;
			}
			if (response.ok)
				try {
					const body = (await response.clone().json()) as {
						stop_reason?: unknown;
						usage?: unknown;
					};
					stop = body.stop_reason;
					if (body.usage) {
						const counted = usageFromMessage(body);
						tokens = counted;
						note(() => paid.settle(counted));
					}
				} catch {
					// not an answer of the API: the call below fails on it, and the worst case stays
				}
			// what the API turns away is not billed; after its own error the request may have been worked on
			else if (response.status < 500 || response.status === 529)
				note(paid.drop);
			if (response.status === 400)
				try {
					const body = (await response.clone().json()) as {
						error?: { message?: unknown };
					};
					retention = isRetentionRefusal(model, 400, body.error?.message);
				} catch {
					// not an answer of the API: an ordinary failure
				}
			return response;
		};
		const provider = createAnthropic({
			apiKey: key,
			baseURL: anthropicBaseURL(deps.baseURL),
			fetch: metered,
		});
		let output: unknown;
		let failed: string | null = null;
		const watch = setInterval(() => may(true), deps.watchMs ?? WATCH_MS);
		try {
			const timeout = AbortSignal.timeout(TIMEOUT_MS);
			const result = await generateText({
				model: provider(model),
				system,
				prompt,
				output: Output.object({
					schema: jsonSchema(schema as never),
				}),
				providerOptions: {
					anthropic: { structuredOutputMode: "outputFormat", effort: "low" },
				},
				maxOutputTokens: output_,
				maxRetries: deps.maxRetries ?? 2,
				abortSignal: AbortSignal.any([
					withdrawn.signal,
					timeout,
					...(signal ? [signal] : []),
				]),
			});
			output = result.output;
		} catch (error) {
			failed = (error as Error).name;
		} finally {
			clearInterval(watch);
		}
		if (failed !== null && withdrawn.signal.aborted)
			return { ok: false, code: "held" };
		if (failed !== null && past) return { ok: false, code: past };
		if (failed !== null && retention)
			return { ok: false, code: "retention", model, key: tagOf(key) };
		if (stop === "refusal") return { ok: false, code: "refused" };
		if (stop === "max_tokens") return { ok: false, code: "cut" };
		// the API says the answer does not fit the schema: nothing of it is used, whatever its text reads as
		if (
			stop !== "schema_enforcement_failed" &&
			failed === null &&
			typeof output === "object" &&
			output !== null
		)
			return { ok: true, output };
		const fail = tokens ? "invalid" : "api";
		log?.("memory: a model call gave nothing to use", {
			code: fail,
			error: failed,
		});
		return { ok: false, code: fail };
	}

	async function ask(
		call: DrawCall,
		still: Still,
		signal?: AbortSignal,
	): ReturnType<DrawModel["draw"]> {
		const found = await send(
			{ ...drawRequest(call), prompt: drawPrompt(call) },
			still,
			signal,
			maxOutput(call),
		);
		if (!found.ok) return found;
		const { facts, notes, summary } = found.output as {
			facts?: unknown;
			notes?: unknown;
			summary?: unknown;
		};
		if (Array.isArray(facts))
			return { ok: true, facts: facts as DrawnFact[], notes, summary };
		log?.("memory: facts could not be drawn", { code: "invalid" });
		return { ok: false, code: "invalid" };
	}

	/** One call at a time, so that two cannot pass the limit together. */
	const alone = <T>(task: () => Promise<T>): Promise<T> => {
		const run = tail.then(task);
		tail = run.catch(() => {});
		return run;
	};

	return {
		ready() {
			// room for a whole call: what is taken in must be drawable
			return blocked(DRAW_CHARS) ?? "ready";
		},
		keyed: () => !!deps.apiKey(),
		keyTag() {
			const key = deps.apiKey();
			return key ? tagOf(key) : undefined;
		},
		affords(calls) {
			const settings = deps.settings();
			const worst = calls.reduce(
				(sum, call) =>
					sum + worstCaseMicros(settings.model, charsOf(call), maxOutput(call)),
				0,
			);
			return (
				usage.sourceMonthMicros("memory") + worst <=
				settings.limitUsd * 1_000_000
			);
		},
		draw: (call, still, signal) => alone(() => ask(call, still, signal)),
		write: (request, still, signal) =>
			alone(() => send(request, still, signal)),
	};
}
