import type { StoredToolOutcome } from "@neo/shared";
import { SECRET_HIDDEN } from "@neo/shared";
import type { ModelMessage, StepResult, ToolResultPart, ToolSet } from "ai";
import { messageOf } from "../message-of.js";
import { fence } from "./prompt.js";
import type { ToolResult } from "./registry.js";
import { isRemovedMemory } from "./scrub-memory.js";
import type { StoredMessage } from "./store.js";
import { sealView } from "./views/index.js";

// How a stored message and what the model reads are converted into each other. A message is stored the way the page shows it
// (UI message parts: text, reasoning, and one `tool-<name>` part per call holding the input and the result); the model reads
// the AI SDK's own messages. A screenshot is stored as an id and read from the shot store only when a request is built.

export type StoredPart = StoredMessage["content"][number];

/**
 * What the runner gives the SDK as a tool's result: the tool's own `ToolResult`, or, when the call failed, the sentence the model
 * is to read (the `ToolFailure`'s text, or "The tool failed."). The SDK would put the error's class name before it, so a failure
 * is a result with `failed` set, and the sentence reaches the model, the stored step and the page exactly as chosen.
 */
export type RunnerResult = ToolResult & {
	failed?: true;
	/** The owner did not allow the call: the result is `DENIED_TOOL`. */
	denied?: true;
	/** Stop came while the call waited or ran: the result is `STOPPED_TOOL`. */
	stopped?: true;
};

/** What the model is told in place of a tool's result when the answer was cut off at the output limit before the call was made. */
export const NOT_RUN_TOOL =
	"[not run: the answer was cut off before this call was made]";

/** The Anthropic provider option that asks the API to clear old tool results (`providerOptions.anthropic.contextManagement`). */
export type ContextManagement = {
	edits: {
		type: "clear_tool_uses_20250919";
		trigger: { type: "tool_uses"; value: number };
		keep: { type: "tool_uses"; value: number };
		excludeTools?: string[];
	}[];
};

/**
 * How old screenshots leave the model's context: not by editing the history here, which would invalidate the thinking blocks of
 * every later turn (on an account created on or after 2026-08-31 the API answers 400, on an older one the prompt cache misses
 * from the edit on), but by asking the API to clear them (`context_management`, beta `context-management-2025-06-27`, which
 * `@ai-sdk/anthropic` adds itself). The API applies it to the conversation as sent, before the model reads the prompt, so the
 * history this server sends never changes: every screenshot is in it, and once there are more than `CLEAR_AFTER_TOOL_USES` uses
 * of the screenshot tools the model reads only the newest `KEEP_TOOL_USES` of them. An older result is replaced by a notice
 * that it was cleared; the call itself (its input) stays.
 *
 * Which tools are screenshot tools comes from the registry (`ToolDef.returnsScreenshots`, passed as `screenshotTools`), applied to
 * the tools of the request and to the tool names in the history: every other tool is excluded by name, so its results are never
 * cleared and do not count against `keep` (the API's page says an excluded tool is "never cleared"; that it also does not count
 * towards `keep` is an assumption that the first live call has to confirm). A tool the request no longer registers (the
 * machines feature was turned off after a chat made screenshots) is a screenshot tool only when one of its results in the
 * history holds a picture, so such a chat is still cleared. A tool without the flag is simply not cleared.
 *
 * The edit is sent when a flagged tool is registered or the history holds a picture; otherwise there is nothing to clear and it
 * is undefined.
 */
export function screenshotClearing(input: {
	/** The names of the tools of the request. */
	tools: readonly string[];
	/** The registered tools that carry `returnsScreenshots`. */
	screenshotTools: readonly string[];
	/** The history the request carries. */
	messages: readonly ModelMessage[];
}): ContextManagement | undefined {
	const registered = new Set(input.tools);
	const flagged = new Set(
		input.screenshotTools.filter((name) => registered.has(name)),
	);
	// Tool names in the history, in order, and whether any of the tool's results holds a picture.
	const history = new Map<string, boolean>();
	for (const message of input.messages) {
		if (message.role !== "tool") continue;
		for (const part of message.content) {
			if (part.type !== "tool-result") continue;
			history.set(
				part.toolName,
				(history.get(part.toolName) ?? false) || holdsPicture(part.output),
			);
		}
	}
	// Only a name the request does not register is judged by its history; a registered tool is judged by its flag.
	const pictured = [...history].filter(
		([name, picture]) => picture && !registered.has(name),
	);
	if (flagged.size === 0 && pictured.length === 0) return undefined;
	const clear = new Set([...flagged, ...pictured.map(([name]) => name)]);
	const exclude = [...new Set([...input.tools, ...history.keys()])].filter(
		(name) => !clear.has(name),
	);
	return {
		edits: [
			{
				type: "clear_tool_uses_20250919",
				trigger: { type: "tool_uses", value: CLEAR_AFTER_TOOL_USES },
				keep: { type: "tool_uses", value: KEEP_TOOL_USES },
				...(exclude.length > 0 && { excludeTools: exclude }),
			},
		],
	};
}

/** Whether a tool result, as the model reads it, holds a picture. */
function holdsPicture(output: ToolResultPart["output"]): boolean {
	return (
		output.type === "content" &&
		output.value.some(
			(item) =>
				item.type.includes("image") ||
				("mediaType" in item &&
					typeof item.mediaType === "string" &&
					item.mediaType.startsWith("image/")),
		)
	);
}

/**
 * The tuning of the clearing (owner-approved after review R7). Both count tool uses, not pictures: a click or a keystroke is a
 * text result of `computer`, so in a click-and-look loop `KEEP_TOOL_USES` 6 leaves about the last 3 to 5 pictures. Clearing starts
 * when more than `CLEAR_AFTER_TOOL_USES` uses are in the history and then leaves the newest `KEEP_TOOL_USES`. The API judges every
 * request on the history as sent, so once the trigger is passed it clears down to `KEEP_TOOL_USES` on every request; the batches
 * of the trigger are only the first ones. The first live call has to show what "exceeds" means to the API.
 */
export const KEEP_TOOL_USES = 6;
export const CLEAR_AFTER_TOOL_USES = 10;

/**
 * What one request may carry. Every request re-sends every screenshot of the chat, so a long chat could outgrow what the API takes
 * and then every later message would fail the same way. A request over either bound is not sent: the run ends with
 * `TOO_MANY_SCREENSHOTS` (`RequestTooLarge` in `runner.ts`).
 *
 * ASSUMPTIONS the owner's paid live call must confirm, with margins under the documented limits (32 MB per request on the
 * Messages API, the claude-api skill; at most 100 pictures per request in Anthropic's vision guide, and a stricter size cap per
 * picture when a request carries more than 20, which this harness does not meet at 1280 px but a `zoom` of 2,576 px might):
 *  - `MAX_REQUEST_IMAGES`: 80 (the API's 100 less a margin). Whether the API counts pictures before or after clearing is not
 *    documented; the bound counts the request as sent, the safe side.
 *  - `MAX_REQUEST_BYTES`: 24 MiB (the 32 MB limit less a quarter, for the other fields and for the unit the API uses for "MB").
 */
export const MAX_REQUEST_IMAGES = 80;
export const MAX_REQUEST_BYTES = 24 * 1024 * 1024;

/**
 * What the owner is told when a request would go over a bound; the page draws it from the stored error part (reason
 * `request-too-large`). Attached files count towards the byte bound, so it names them too.
 */
export const TOO_MANY_SCREENSHOTS =
	"This chat has too many screenshots or files to continue. Start a new chat.";

/** The pictures and bytes a request body (as sent) carries. A body that is not JSON has no pictures. */
export function requestLoad(body: string): { images: number; bytes: number } {
	const bytes = Buffer.byteLength(body);
	let images = 0;
	try {
		const parsed = JSON.parse(body) as { messages?: unknown };
		const count = (blocks: unknown) => {
			if (!Array.isArray(blocks)) return;
			for (const block of blocks as { type?: unknown; content?: unknown }[]) {
				if (block?.type === "image") images += 1;
				else count(block?.content);
			}
		};
		if (Array.isArray(parsed.messages))
			for (const message of parsed.messages as { content?: unknown }[])
				count(message?.content);
	} catch {
		// Not JSON: nothing to count.
	}
	return { images, bytes };
}

const SHOT_GONE = "[screenshot not available]";

/**
 * The parts one finished step stores, in the order the model produced them: text, reasoning (with the provider's signature, which
 * must go back unchanged), and one part per tool call with its result or its error. A call that no result answers (the answer was
 * cut off at the output limit) is stored as not run: the API refuses a `tool_use` that no `tool_result` answers.
 * `earlier` are pages fetched before a pause, when the step they were read in waits for this one.
 */
export function partsOfStep(
	content: StepResult<ToolSet>["content"],
	earlier: FetchedPage[] = [],
): StoredPart[] {
	const parts: StoredPart[] = [];
	const calls = new Map<string, StoredPart>();
	const cited = new Set<string>();
	const fetched = [...earlier, ...fetchedPagesOf(content)];
	for (const part of content) {
		if (part.type === "text") {
			parts.push({
				type: "text",
				text: part.text,
				...(part.providerMetadata && {
					providerMetadata: part.providerMetadata,
				}),
			});
			// Since @ai-sdk/anthropic 4.0.12x the citations of a text block come on the text part itself (`citations`, each with its
			// `source` and `citedText`); the `source` content parts are only the results a search found.
			for (const citation of part.citations ?? []) {
				const cite = citationOf(
					{
						...citation.source,
						providerMetadata: { anthropic: { citedText: citation.citedText } },
					},
					fetched,
				);
				if (cite && !cited.has(cite.url)) {
					cited.add(cite.url);
					parts.push({
						type: "source-url",
						sourceId: citation.source.id,
						...cite,
					});
				}
			}
		} else if (part.type === "reasoning") {
			parts.push({
				type: "reasoning",
				text: part.text,
				...(part.providerMetadata && {
					providerMetadata: part.providerMetadata,
				}),
			});
		} else if (part.type === "source") {
			// A source the model cited (web access spec 4.3). The results a search found are sources too, but only the ones the
			// answer cites carry `citedText`; the others are not the owner's to read as sources of the answer.
			const cite = citationOf(part, fetched);
			if (cite && !cited.has(cite.url)) {
				cited.add(cite.url);
				parts.push({ type: "source-url", sourceId: part.id, ...cite });
			}
		} else if (part.type === "tool-call") {
			if (part.providerExecuted === true) {
				// A server tool call: the API ran it. Only the web tools are kept (for the page and the audit); anything else the
				// API ran for itself (code execution of dynamic filtering) is not stored.
				if (!isWebTool(part.toolName)) continue;
				const stored: StoredPart = {
					type: `tool-${part.toolName}`,
					toolCallId: part.toolCallId,
					toolName: part.toolName,
					providerExecuted: true,
					state: "input-available",
					input: part.input,
				};
				calls.set(part.toolCallId, stored);
				parts.push(stored);
				continue;
			}
			const stored: StoredPart = {
				type: `tool-${part.toolName}`,
				toolCallId: part.toolCallId,
				toolName: part.toolName,
				state: "input-available",
				input: part.input,
				...(part.providerMetadata && {
					callProviderMetadata: part.providerMetadata,
				}),
			};
			calls.set(part.toolCallId, stored);
			parts.push(stored);
		} else if (part.type === "tool-result") {
			const call = calls.get(part.toolCallId);
			if (call?.providerExecuted === true) {
				settleServerCall(call, part.output, false);
				continue;
			}
			const output = part.output as RunnerResult;
			if (call) {
				// `outcome` is what the page draws ("Ran", "Denied", "Stopped"); a denied or a stopped call keeps its result and its
				// input, so what the model reads of it after a reload is what it read when the call ended.
				const outcome: StoredToolOutcome =
					output.failed === true
						? "failed"
						: output.denied === true
							? "denied"
							: output.stopped === true
								? "stopped"
								: "ran";
				Object.assign(
					call,
					output.failed === true
						? { state: "output-error", errorText: output.text, outcome }
						: { state: "output-available", output, outcome },
				);
			}
		} else if (part.type === "tool-error") {
			const call = calls.get(part.toolCallId);
			if (call?.providerExecuted === true) {
				settleServerCall(call, part.error, true);
				continue;
			}
			if (call)
				Object.assign(call, {
					state: "output-error",
					errorText: messageOf(part.error),
					outcome: "failed",
				});
		}
	}
	for (const call of calls.values()) {
		if (call.state !== "input-available") continue;
		// A client call that no result answers was cut off before it was made; a server call that has no result either ended
		// without one (the turn was cut short): it is shown as failed, and the model is never sent it again (`toModelMessages`).
		Object.assign(call, {
			state: "output-error",
			errorText:
				call.providerExecuted === true ? "No result came back." : NOT_RUN_TOOL,
			outcome: "failed",
		});
	}
	return parts;
}

const isWebTool = (name: string) =>
	name === "web_search" || name === "web_fetch";

/**
 * A page the step fetched: its address, the title the provider gives its document (the page's title, else its address), and its
 * text with the whitespace collapsed (a text page only; a PDF comes as base64 and has none). The text is read only to check a
 * citation against it, in this function's scope; it is never stored.
 */
export interface FetchedPage {
	url: string;
	title: string;
	text?: string;
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** The pages the step's `web_fetch` calls read, in the order they came back. A fetch that failed is not a page. */
export function fetchedPagesOf(
	content: StepResult<ToolSet>["content"],
): FetchedPage[] {
	const pages: FetchedPage[] = [];
	for (const part of content) {
		if (part.type !== "tool-result" || part.toolName !== "web_fetch") continue;
		const record = asRecord(part.output);
		if (record?.type !== "web_fetch_result") continue;
		const url = str(record.url);
		if (!url) continue;
		const document = asRecord(record.content);
		const source = asRecord(document?.source);
		pages.push({
			url,
			title: str(document?.title) ?? url,
			...(source?.type === "text" &&
				typeof source.data === "string" && { text: collapse(source.data) }),
		});
	}
	return pages;
}

/**
 * The citation a `source` content part is, or undefined when it is a search result, not a web address, or cannot be told for sure.
 * A page the answer read with `web_fetch` is cited as a document (`sourceType: "document"`, the provider has no address for it): it is
 * mapped back to the fetched page of the same step by its title, and the page must be confirmed by what it says: the quote the
 * citation names (`citedText`, whitespace collapsed) must occur in the page's text. A title alone is not proof (a page of an earlier
 * call of a paused turn, or two pages called "Documentation"). A PDF has no text here: it counts only when its title is the one
 * title of the step's pages. Anything less certain is left out: a source link to the wrong page would be worse than none.
 */
function citationOf(
	part: {
		sourceType?: string;
		url?: string;
		title?: string;
		providerMetadata?: unknown;
	},
	fetched: FetchedPage[],
): { url: string; title: string } | undefined {
	const anthropic = (
		part.providerMetadata as { anthropic?: Record<string, unknown> } | undefined
	)?.anthropic;
	if (anthropic?.citedText === undefined) return undefined;
	if (part.sourceType === "document") {
		const quote =
			typeof anthropic.citedText === "string"
				? collapse(anthropic.citedText)
				: "";
		const named = fetched.filter((page) => page.title === part.title);
		const says = (page: FetchedPage) =>
			page.text !== undefined && quote !== "" && page.text.includes(quote);
		let page: FetchedPage | undefined;
		if (named.length === 1) {
			const only = named[0];
			// A text page must say the quote; a page without text (a PDF) is the one page of that title.
			page = only && (only.text === undefined || says(only)) ? only : undefined;
		} else if (named.length > 1 && named.every((p) => p.text !== undefined)) {
			// Pages with the same title: the content tells them apart, when exactly one says the quote.
			const saying = named.filter(says);
			page = saying.length === 1 ? saying[0] : undefined;
		}
		return page
			? { url: page.url, title: part.title ?? page.title }
			: undefined;
	}
	if (part.sourceType !== "url" || typeof part.url !== "string")
		return undefined;
	return { url: part.url, title: part.title ?? "" };
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const str = (value: unknown): string | undefined =>
	typeof value === "string" && value !== "" ? value : undefined;

/**
 * What a finished web call stores (web access spec 4.3): enough for the thread, never the page's text and never the provider's
 * encrypted content (a search's results would be tens of kilobytes, a fetch's page 20,000 tokens). A call the API could not
 * make comes back as an error object, not as an exception: it is stored as a failed call with its code.
 */
function settleServerCall(call: StoredPart, output: unknown, errored: boolean) {
	const search = call.toolName === "web_search";
	const record = asRecord(output);
	const errorType = str(record?.type);
	if (
		errored ||
		errorType === "web_search_tool_result_error" ||
		errorType === "web_fetch_tool_result_error"
	) {
		const code =
			str(record?.errorCode) ?? str(record?.error_code) ?? "unavailable";
		Object.assign(call, {
			state: "output-error",
			errorText: `${search ? "Search" : "Fetch"} failed: ${code}`,
			outcome: "failed",
		});
		return;
	}
	if (search) {
		const results = (Array.isArray(output) ? output : [])
			.map((item) => asRecord(item))
			.filter((item): item is Record<string, unknown> => item !== undefined)
			.slice(0, 20)
			.map((item) => ({
				url: str(item.url) ?? "",
				title: str(item.title) ?? "",
				pageAge: str(item.pageAge) ?? null,
			}));
		Object.assign(call, {
			state: "output-available",
			output: {
				text: `${results.length} result${results.length === 1 ? "" : "s"}`,
				results,
				view: sealView({
					kind: "web",
					hits: results.map(({ title, url }) => ({
						title,
						site: URL.parse(url)?.hostname ?? "",
					})),
				}),
			},
			outcome: "ran",
		});
		return;
	}
	const document = asRecord(asRecord(record?.content)?.title);
	const title = str(asRecord(record?.content)?.title) ?? str(document?.title);
	const url = str(record?.url) ?? str(asRecord(call.input)?.url) ?? "";
	Object.assign(call, {
		state: "output-available",
		output: {
			text: title ? `Fetched ${title}` : "Fetched",
			url,
			title: title ?? "",
			retrievedAt: str(record?.retrievedAt) ?? null,
			view: sealView({
				kind: "pairs",
				pairs: [
					...(title ? [{ name: "Title", value: title }] : []),
					{ name: "Address", value: url },
				],
			}),
		},
		outcome: "ran",
	});
}

type ModelOutput = ToolResultPart["output"];
type AssistantPart = Exclude<
	Extract<ModelMessage, { role: "assistant" }>["content"],
	string
>[number];
type UserPart = Exclude<
	Extract<ModelMessage, { role: "user" }>["content"],
	string
>[number];
type Reader = (id: string) => Promise<Buffer | undefined>;

/** One line for the model, after a result in which something was hidden. */
const HIDDEN_NOTE = `neod hid a value above and put ${SECRET_HIDDEN} in its place; the real value is unchanged. Never write ${SECRET_HIDDEN} back.`;

/** A result that holds neod's mark, so marked that the model is told what it is. */
export const withHidden = <T extends { text: string; failed?: boolean }>(
	result: T,
): T & { hid?: boolean } =>
	result.failed !== true && result.text.includes(SECRET_HIDDEN)
		? { ...result, hid: true }
		: result;

/**
 * What the model reads for a tool's result: the text fenced as data, and the screenshots as pictures. Every screenshot is
 * sent, however old: the history must stay as it was sent (see `screenshotClearing`), and the API clears the old ones. One
 * function for the call in progress and for a chat that is read again, so a request is the same either way.
 */
export async function modelOutputOf(
	tool: string,
	result: RunnerResult,
	readShot: Reader,
): Promise<ModelOutput> {
	// A failed call is an error result with its own sentence, which the runner chose: not fenced, and exactly as given.
	if (result.failed === true) return { type: "error-text", value: result.text };
	const note = result.hid === true ? `\n${HIDDEN_NOTE}` : "";
	const text = fence(tool, result.text) + note;
	const ids = result.shotIds ?? [];
	if (ids.length === 0) return { type: "text", value: text };
	const value: Extract<ModelOutput, { type: "content" }>["value"] = [
		{ type: "text", text },
	];
	for (const id of ids) {
		const png = await readShot(id);
		value.push(
			png
				? {
						type: "file",
						mediaType: "image/png",
						data: { type: "data", data: png.toString("base64") },
					}
				: { type: "text", text: SHOT_GONE },
		);
	}
	return { type: "content", value };
}

const isToolPart = (part: StoredPart) =>
	part.type.startsWith("tool-") &&
	typeof part.toolCallId === "string" &&
	// A server tool call (web search or fetch) is not sent again: the model keeps what it learned in its own text, and the
	// provider's encrypted results are not stored. See `partsOfStep`.
	part.providerExecuted !== true;

export interface ToModelDeps {
	readShot: Reader;
	/** What the model reads of an owner's message that carries more than text (attachments). The default is its text parts. */
	userContent?(row: StoredMessage): Promise<UserPart[] | undefined>;
}

/**
 * The messages the model gets for stored rows (already through `modelRows`). An assistant row becomes an assistant message and, when
 * its tool calls have results, a tool message. Parts that are for the page only (`data-*`, `error`) are left out. Every
 * screenshot is read from disk and sent: the history is never cut here (see `screenshotClearing`).
 */
export async function toModelMessages(
	rows: StoredMessage[],
	deps: ToModelDeps,
): Promise<ModelMessage[]> {
	const out: ModelMessage[] = [];
	// from the first memory call whose content was deleted on, no reasoning goes back: also not what was stored after that
	let removed = false;
	for (const row of rows) {
		if (row.role === "assistant") {
			const parts: AssistantPart[] = [];
			const results: ToolResultPart[] = [];
			for (const part of row.content) {
				if (isRemovedMemory(part)) removed = true;
				const options = part.providerMetadata as
					| Record<string, Record<string, never>>
					| undefined;
				if (part.type === "text") {
					if (String(part.text).trim() === "") continue;
					parts.push({
						type: "text",
						text: String(part.text),
						...(options && { providerOptions: options }),
					});
				} else if (part.type === "reasoning") {
					if (removed) continue;
					parts.push({
						type: "reasoning",
						text: String(part.text),
						...(options && { providerOptions: options }),
					});
				} else if (isToolPart(part)) {
					const toolName = String(part.toolName);
					const callOptions = part.callProviderMetadata as
						| Record<string, Record<string, never>>
						| undefined;
					parts.push({
						type: "tool-call",
						toolCallId: String(part.toolCallId),
						toolName,
						input: part.input,
						...(callOptions && { providerOptions: callOptions }),
					});
					results.push({
						type: "tool-result",
						toolCallId: String(part.toolCallId),
						toolName,
						output:
							part.state === "output-available"
								? await modelOutputOf(
										toolName,
										part.output as ToolResult,
										deps.readShot,
									)
								: {
										type: "error-text",
										value:
											part.state === "output-error"
												? String(part.errorText)
												: NOT_RUN_TOOL,
									},
					});
				}
			}
			if (parts.length > 0) out.push({ role: "assistant", content: parts });
			if (results.length > 0) out.push({ role: "tool", content: results });
		} else if (row.role === "system") {
			const text = row.content
				.filter((part) => part.type === "text")
				.map((part) => String(part.text))
				.join("\n\n");
			if (text.trim() !== "") out.push({ role: "system", content: text });
		} else {
			const custom = await deps.userContent?.(row);
			if (custom && custom.length > 0) {
				out.push({ role: "user", content: custom });
				continue;
			}
			const content = row.content
				.filter(
					(part) => part.type === "text" && String(part.text).trim() !== "",
				)
				.map((part) => ({ type: "text" as const, text: String(part.text) }));
			if (content.length > 0) out.push({ role: "user", content });
		}
	}
	return out;
}
