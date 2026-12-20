import type { createAnthropic } from "@ai-sdk/anthropic";
import type { AssistantModel, AutonomyLevel } from "@neo/shared";
import type { Tool } from "ai";

// Web access of the Assistant (docs/superpowers/specs/2026-11-22-assistant-web-access-design.md). Anthropic's server tools
// `web_search` and `web_fetch` run on Anthropic's side, inside one model response, so neo cannot approve each one: it decides
// before the request whether to offer them at all (spec 3). Everything that decides that, and everything that counts what the
// tools did, is here; `turn.ts` holds the run's state and `runner.ts` puts the tools into the request.

/** The limits of a run's web access (spec 4.2). */
export interface WebLimits {
	searchesPerRun: number;
	fetchesPerRun: number;
	perRequest: number;
}

/** The limits of web access (spec 4.2). */
export const WEB_LIMITS = {
	/** Searches and fetches one run may use in all. After that the tools are not offered any more. */
	searchesPerRun: 20,
	fetchesPerRun: 20,
	/** `max_uses` of one request (the API counts across the continuations of one turn). */
	perRequest: 5,
	/** `max_content_tokens` of a fetch. */
	fetchContentTokens: 20_000,
} as const;

/** The names the model calls the server tools by. They are also the keys of the tools of the request. */
export const WEB_SEARCH = "web_search";
export const WEB_FETCH = "web_fetch";
export const SERVER_TOOL_NAMES: readonly string[] = [WEB_SEARCH, WEB_FETCH];

/** What the model is told in place of the `web_access` result when the owner declined (spec 4.1). */
export const WEB_DENIED = "The owner declined web access.";

/** Where web access comes from right now: Auto, the conversation's grant, or the run's ("Allow once"). Null: it is not granted. */
export type WebScope = "auto" | "conversation" | "run";

/**
 * Whether web access is granted, and on what ground (spec 4.1). Auto always has it. The run's grant ("Allow once") holds at every
 * level until the run ends. The conversation's grant holds in Normal only: in Ask every request for the web asks first, so a grant
 * that was given in Normal stays on the chat but does nothing while the level is Ask.
 */
export function webScope(input: {
	level: AutonomyLevel;
	conversationGranted: boolean;
	runGranted: boolean;
}): WebScope | null {
	if (input.level === "auto") return "auto";
	if (input.runGranted) return "run";
	if (input.level === "normal" && input.conversationGranted)
		return "conversation";
	return null;
}

/** What one run has used of the web budget. */
export interface WebUse {
	searches: number;
	fetches: number;
}

/**
 * The `max_uses` each server tool gets in the next request: 0 means the tool is not in the request. It is the same number for as long
 * as the tool is offered (a change of a tool's definition misses the whole prompt cache, spec 4.1), so it is `perRequest` while the
 * run's budget still holds that many uses, and the tool leaves the request when fewer are left: the last uses of a budget that is not
 * a multiple of `perRequest` are not spent, and a request never gets more uses than the run has left.
 */
export function webOffer(
	scope: WebScope | null,
	used: WebUse,
	limits: WebLimits = WEB_LIMITS,
): { search: number; fetch: number } {
	if (scope === null) return { search: 0, fetch: 0 };
	const offered = (limit: number, spent: number) =>
		limit - spent >= limits.perRequest ? limits.perRequest : 0;
	return {
		search: offered(limits.searchesPerRun, used.searches),
		fetch: offered(limits.fetchesPerRun, used.fetches),
	};
}

/** The tool versions of a model: the `_20260209` pair (dynamic filtering) where the model supports it, else the basic pair. */
export function serverToolVariants(model: AssistantModel): {
	search: "webSearch_20260209" | "webSearch_20250305";
	fetch: "webFetch_20260209" | "webFetch_20250910";
	dynamic: boolean;
} {
	// Opus 5.5 and Sonnet 5.5 take the `_20260209` tools. Haiku does not run the code execution that dynamic filtering needs, and a
	// model this list does not know gets the pair every model accepts.
	const dynamic = model === "claude-opus-5-5" || model === "claude-sonnet-5-5";
	return dynamic
		? {
				search: "webSearch_20260209",
				fetch: "webFetch_20260209",
				dynamic: true,
			}
		: {
				search: "webSearch_20250305",
				fetch: "webFetch_20250910",
				dynamic: false,
			};
}

/** The `max_uses` the next request carries; the runner updates it before each request (`prepareStep`). */
export interface ServerToolLimits {
	search: number;
	fetch: number;
}

/**
 * The server tools of a run. Their `max_uses` is read when each request is built, from `limits`, so the budget of the run is kept
 * to the use: a request never gets more uses than what is left. The tools take no `execute`: Anthropic runs them.
 */
export function createServerTools(
	provider: ReturnType<typeof createAnthropic>,
	model: AssistantModel,
	limits: ServerToolLimits,
): Record<string, Tool> {
	const variants = serverToolVariants(model);
	const search = provider.tools[variants.search]({
		maxUses: WEB_LIMITS.perRequest,
	}) as Tool & { args?: Record<string, unknown> };
	const fetch = provider.tools[variants.fetch]({
		maxUses: WEB_LIMITS.perRequest,
		maxContentTokens: WEB_LIMITS.fetchContentTokens,
		citations: { enabled: true },
	}) as Tool & { args?: Record<string, unknown> };
	const dynamic = (
		tool: Tool & { args?: Record<string, unknown> },
		uses: () => number,
	): Tool =>
		({
			...tool,
			get args() {
				return { ...tool.args, maxUses: uses() };
			},
		}) as Tool;
	return {
		[WEB_SEARCH]: dynamic(search, () => limits.search),
		[WEB_FETCH]: dynamic(fetch, () => limits.fetch),
	};
}

/** One web use of a response, read from its server tool blocks. */
export interface WebCall {
	kind: "search" | "fetch";
	/** The query of a search, or the address of a fetch (cut, on one line). */
	target: string;
}

const TARGET_CHARS = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

const oneLine = (value: unknown): string =>
	(typeof value === "string" ? value : "")
		.replace(CONTROL, " ")
		.trim()
		.slice(0, TARGET_CHARS);

/** The search or fetch that a server tool call of the response is, or undefined for any other call the API made for itself. */
export function webCallOf(
	toolName: string,
	input: unknown,
): WebCall | undefined {
	const { query, url } = (input ?? {}) as { query?: unknown; url?: unknown };
	if (toolName === WEB_SEARCH)
		return { kind: "search", target: oneLine(query) };
	if (toolName === WEB_FETCH) return { kind: "fetch", target: oneLine(url) };
	return undefined;
}

/** The audit action of a web use (spec 4.3): `assistant.web.search <query>` or `assistant.web.fetch <url>`. */
export const webAuditAction = (call: WebCall): string =>
	`assistant.web.${call.kind} ${call.target}`;
