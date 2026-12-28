import { createHash } from "node:crypto";

// The rules of the fake Anthropic API.

export const MAX_CACHE_BREAKPOINTS = 4;

/** The model's picture limits (spec 6): the long edge in pixels and the visual tokens, `ceil(w/28) * ceil(h/28)`. */
export const MAX_IMAGE_EDGE = 2576;
export const MAX_IMAGE_TOKENS = 4784;

export type Block = Record<string, unknown> & { type?: string };

export interface RequestBody {
	model?: string;
	system?: unknown;
	tools?: unknown[];
	messages: { role: string; content: unknown }[];
	cache_control?: unknown;
	context_management?: unknown;
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const estimateTokens = (value: string) => Math.ceil(value.length / 4);
/** What the real API reports for a picture the fake cannot measure: a few thousand tokens, never its bytes. */
export const PICTURE_TOKENS = 1600;
const IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);
const PNG_SIGNATURE = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const isBlock = (value: unknown): value is Block =>
	typeof value === "object" && value !== null;
/** The blocks of a message content; a string is one text block. */
export const asBlocks = (content: unknown): Block[] =>
	typeof content === "string"
		? [{ type: "text", text: content }]
		: Array.isArray(content)
			? content.filter(isBlock)
			: [];

/** A base64 picture block, as the API takes it. */
export function isPicture(block: unknown): block is Block {
	if (!isBlock(block) || block.type !== "image") return false;
	const source = block.source;
	return (
		isBlock(source) &&
		source.type === "base64" &&
		typeof source.data === "string"
	);
}

/** The width and height in an image block's PNG header, or undefined when the block is not a decodable PNG. */
export function pictureSize(
	block: Block,
): { width: number; height: number } | undefined {
	const source = block.source as Block | undefined;
	if (source?.media_type !== "image/png") return undefined;
	const bytes = Buffer.from(String(source.data), "base64");
	if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE))
		return undefined;
	if (bytes.subarray(12, 16).toString("latin1") !== "IHDR") return undefined;
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

export const visualTokens = (size: { width: number; height: number }) =>
	Math.ceil(size.width / 28) * Math.ceil(size.height / 28);

function pictureTokens(block: Block): number {
	const size = pictureSize(block);
	return size ? visualTokens(size) : PICTURE_TOKENS;
}

/**
 * What a content block costs in tokens: a picture by its size (also inside a tool result), anything else by its text. The text
 * of the whole block stays whole for the cache's identity (`text`); only the count is the API's.
 */
function blockTokens(block: unknown, text: string): number {
	if (!isBlock(block)) return estimateTokens(text);
	if (isPicture(block)) return pictureTokens(block);
	const content = (block as Block).content;
	if ((block as Block).type === "tool_result" && Array.isArray(content)) {
		const inner = asBlocks(content);
		const rest = { ...(block as Block), content: [] };
		return (
			estimateTokens(canonical(rest)) +
			inner.reduce(
				(sum, part) =>
					sum +
					(isPicture(part)
						? pictureTokens(part)
						: estimateTokens(canonical(part))),
				0,
			)
		);
	}
	return estimateTokens(text);
}

/**
 * Every picture of a request in order, with where it is: the message index, and whether it sits in a tool result.
 * A test reads this to see which screenshots the model was sent.
 */
export function picturesOf(
	body: RequestBody,
): { message: number; inToolResult: boolean; block: Block }[] {
	const out: { message: number; inToolResult: boolean; block: Block }[] = [];
	for (const [index, message] of body.messages.entries()) {
		for (const block of asBlocks(message.content)) {
			if (isPicture(block))
				out.push({ message: index, inToolResult: false, block });
			if (block.type === "tool_result") {
				for (const inner of asBlocks(block.content)) {
					if (isPicture(inner))
						out.push({ message: index, inToolResult: true, block: inner });
				}
			}
		}
	}
	return out;
}

/** The checks the real API makes on picture blocks: a known type, base64 that decodes, the model's size limits. */
export function invalidPicture(body: RequestBody): string | undefined {
	for (const { message, block } of picturesOf(body)) {
		const source = block.source as Block;
		if (!IMAGE_TYPES.has(String(source.media_type))) {
			return `messages.${message}: image media_type must be one of image/png, image/jpeg, image/gif, image/webp`;
		}
		const data = String(source.data);
		if (
			data === "" ||
			!/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
			data.length % 4 !== 0
		) {
			return `messages.${message}: image data is not valid base64`;
		}
		if (source.media_type === "image/png") {
			const size = pictureSize(block);
			if (!size)
				return `messages.${message}: image data is not a decodable PNG`;
			if (Math.max(size.width, size.height) > MAX_IMAGE_EDGE) {
				return `messages.${message}: image exceeds the maximum long edge of ${MAX_IMAGE_EDGE} pixels`;
			}
			if (visualTokens(size) > MAX_IMAGE_TOKENS) {
				return `messages.${message}: image exceeds the maximum of ${MAX_IMAGE_TOKENS} visual tokens`;
			}
		}
	}
	return undefined;
}

/** Stable text for a value: keys sorted, cache markers removed, so requests compare by content. */
export function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, inner: unknown) => {
		if (!inner || typeof inner !== "object" || Array.isArray(inner))
			return inner;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(inner).sort()) {
			if (key !== "cache_control")
				sorted[key] = (inner as Record<string, unknown>)[key];
		}
		return sorted;
	});
}

/** Every block in the order the API renders a prompt: tools, system, messages. */
function renderOrder(
	body: RequestBody,
): { text: string; marked: boolean; tokens: number }[] {
	const out: { text: string; marked: boolean; tokens: number }[] = [];
	const add = (where: string, block: unknown) => {
		const text = where + canonical(block);
		const marked = isBlock(block) && block.cache_control != null;
		// The text stays whole for the cache's identity; a picture's size in tokens is the API's, not its base64's.
		out.push({ text, marked, tokens: blockTokens(block, text) });
	};
	for (const tool of body.tools ?? []) add("tool:", tool);
	for (const block of asBlocks(body.system)) add("system:", block);
	body.messages.forEach((message, index) => {
		for (const block of asBlocks(message.content))
			add(`${index}:${message.role}:`, block);
	});
	return out;
}

/** The request tool type of the computer toolset, and the `toolset_name` its calls and results carry (`@ai-sdk/anthropic` 4.0.78). */
export const COMPUTER_TOOLSET_TYPE = "computer_toolset_20260801";
export const COMPUTER_TOOLSET_NAME = "computer";

/**
 * The rules of the computer toolset: a `tool_use` with a `toolset_name` needs that toolset among the request's tools, and the
 * `tool_result` that answers it carries the same `toolset_name` (the SDK sends it from the call's metadata or the tool list).
 */
/** The server tools of web access: `web_search_<date>` and `web_fetch_<date>` (the API runs them itself). */
export function isServerTool(tool: unknown): boolean {
	return (
		isBlock(tool) &&
		typeof tool.type === "string" &&
		/^web_(search|fetch)_\d+$/.test(tool.type)
	);
}

/**
 * The checks the real API makes on the server tools of a request: a `max_uses` is a positive integer. (The order of the tools,
 * the server tools last, is not a rule of the API; a test of ours reads it from the recorded request.)
 */
export function invalidServerTools(body: RequestBody): string | undefined {
	for (const [index, tool] of (body.tools ?? []).entries()) {
		if (!isServerTool(tool)) continue;
		const uses = (tool as Block).max_uses;
		if (uses !== undefined && !(Number.isInteger(uses) && Number(uses) >= 1))
			return `tools.${index}.${String((tool as Block).type)}.max_uses: Input should be greater than or equal to 1`;
	}
	return undefined;
}

export function invalidToolset(body: RequestBody): string | undefined {
	const offered = new Set(
		(body.tools ?? [])
			.filter(isBlock)
			.filter((tool) => tool.type === COMPUTER_TOOLSET_TYPE)
			.map(() => COMPUTER_TOOLSET_NAME),
	);
	const used = new Map<string, string>();
	for (const [index, message] of body.messages.entries()) {
		for (const block of asBlocks(message.content)) {
			if (message.role === "assistant" && block.type === "tool_use") {
				if (block.toolset_name === undefined) continue;
				const name = String(block.toolset_name);
				if (!offered.has(name)) {
					return `messages.${index}: tool_use "${String(block.name)}" names toolset "${name}", which is not among the request's tools`;
				}
				used.set(String(block.id), name);
			}
			if (message.role === "user" && block.type === "tool_result") {
				const expected = used.get(String(block.tool_use_id));
				if (expected !== undefined && block.toolset_name !== expected) {
					return `messages.${index}: the tool_result for toolset call ${String(block.tool_use_id)} must carry toolset_name "${expected}"`;
				}
				if (expected === undefined && block.toolset_name !== undefined) {
					return `messages.${index}: tool_result toolset_name "${String(block.toolset_name)}" does not match its tool_use`;
				}
			}
		}
	}
	return undefined;
}

/** A tool_use that the next user message does not answer with a tool_result of the same id, which the API refuses. */
export function unansweredToolUse(body: RequestBody): string | undefined {
	for (const [index, message] of body.messages.entries()) {
		if (message.role !== "assistant") continue;
		const ids = asBlocks(message.content)
			.filter((block) => block.type === "tool_use")
			.map((block) => String(block.id));
		if (ids.length === 0) continue;
		const next = body.messages[index + 1];
		const answered = new Set(
			next?.role === "user"
				? asBlocks(next.content)
						.filter((block) => block.type === "tool_result")
						.map((block) => String(block.tool_use_id))
				: [],
		);
		const missing = ids.filter((id) => !answered.has(id));
		if (missing.length > 0) {
			return `messages.${index}: tool_use ids were found without tool_result blocks immediately after: ${missing.join(", ")}`;
		}
	}
	return undefined;
}

// ---- Context management: server-side clearing of old tool results ----------------------------------------------------------
//
// The API applies `context_management` edits before the prompt reaches the model, to the conversation as the client sent it (the
// history check compares what was sent, not what was cleared). The fake does the same: the client's request is checked as sent,
// and the cache and the answer's usage are figured on `applyContextManagement(body).body`, which is what the model reads.
//
// What the fake knows from Anthropic's context-editing page (read 2026-11-21): the option names and defaults (`trigger` 100,000
// input tokens, `keep` 3 tool uses), that a cleared result is replaced by placeholder text, that `clear_tool_inputs` also clears
// the call's parameters, that clearing breaks the cached prefix, and that the answer carries `context_management.applied_edits`
// (in the closing `message_delta` when streamed). What the page does not say, and the fake ASSUMES (verify with one live call):
// whether `exclude_tools` calls count towards `keep` and a tool-use `trigger` (assumed: no), whether "exceeds" means more than
// the trigger (assumed: yes), the wording of the placeholder, and how `cleared_input_tokens` is counted (here: tokens removed).

export const CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";
/** The fake's placeholder for a cleared tool result. The API's wording is not documented. */
export const CLEARED_TOOL_RESULT = "[tool result cleared]";
const DEFAULT_TRIGGER_TOKENS = 100_000;
const DEFAULT_KEEP_TOOL_USES = 3;

export interface AppliedEdit {
	type: string;
	cleared_tool_uses?: number;
	cleared_input_tokens?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown, min: number): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= min;

/** Whether `value` is an object with exactly the allowed keys (the API refuses extra inputs). */
function onlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
	return Object.keys(value).every((key) => allowed.includes(key));
}

function invalidEdit(edit: unknown, at: string): string | undefined {
	if (!isRecord(edit)) return `${at}: Input should be an object`;
	if (edit.type === "clear_thinking_20251015") {
		if (!onlyKeys(edit, ["type", "keep"]))
			return `${at}: Extra inputs are not permitted`;
		const keep = edit.keep;
		if (keep === undefined || keep === "all") return undefined;
		if (
			isRecord(keep) &&
			onlyKeys(keep, ["type", "value"]) &&
			keep.type === "thinking_turns" &&
			isCount(keep.value, 1)
		)
			return undefined;
		return `${at}.keep: must be "all" or {type: "thinking_turns", value: a positive integer}`;
	}
	if (edit.type !== "clear_tool_uses_20250919")
		return `${at}.type: Input should be 'clear_tool_uses_20250919' or 'clear_thinking_20251015'`;
	if (
		!onlyKeys(edit, [
			"type",
			"trigger",
			"keep",
			"clear_at_least",
			"clear_tool_inputs",
			"exclude_tools",
		])
	)
		return `${at}: Extra inputs are not permitted`;
	const { trigger, keep, clear_at_least, clear_tool_inputs, exclude_tools } =
		edit;
	if (trigger !== undefined) {
		if (
			!isRecord(trigger) ||
			!onlyKeys(trigger, ["type", "value"]) ||
			(trigger.type !== "input_tokens" && trigger.type !== "tool_uses") ||
			!isCount(trigger.value, 1)
		)
			return `${at}.trigger: must be {type: "input_tokens" | "tool_uses", value: a positive integer}`;
	}
	if (
		keep !== undefined &&
		(!isRecord(keep) ||
			!onlyKeys(keep, ["type", "value"]) ||
			keep.type !== "tool_uses" ||
			!isCount(keep.value, 0))
	)
		return `${at}.keep: must be {type: "tool_uses", value: a whole number, 0 or more}`;
	if (
		clear_at_least !== undefined &&
		(!isRecord(clear_at_least) ||
			!onlyKeys(clear_at_least, ["type", "value"]) ||
			clear_at_least.type !== "input_tokens" ||
			!isCount(clear_at_least.value, 1))
	)
		return `${at}.clear_at_least: must be {type: "input_tokens", value: a positive integer}`;
	if (clear_tool_inputs !== undefined && typeof clear_tool_inputs !== "boolean")
		return `${at}.clear_tool_inputs: Input should be a valid boolean`;
	if (
		exclude_tools !== undefined &&
		(!Array.isArray(exclude_tools) ||
			!exclude_tools.every((name) => typeof name === "string" && name !== ""))
	)
		return `${at}.exclude_tools: Input should be a list of tool names`;
	return undefined;
}

/**
 * The checks the API makes on a `context_management` field: the beta header that enables it, the shape of every edit, and no
 * field it does not know (the SDK's camelCase names would be one). Returns a message, or undefined when all is well.
 */
export function invalidContextManagement(
	body: RequestBody,
	betaHeader: string | string[] | undefined,
): string | undefined {
	if (body.context_management === undefined) return undefined;
	const betas = (Array.isArray(betaHeader) ? betaHeader : [betaHeader ?? ""])
		.join(",")
		.split(",")
		.map((beta) => beta.trim());
	if (!betas.includes(CONTEXT_MANAGEMENT_BETA))
		return `context_management: Extra inputs are not permitted (it needs the beta header ${CONTEXT_MANAGEMENT_BETA})`;
	const field = body.context_management;
	if (!isRecord(field) || !onlyKeys(field, ["edits"]))
		return "context_management: must be an object with `edits` only";
	if (!Array.isArray(field.edits))
		return "context_management.edits: Input should be a valid list";
	for (const [index, edit] of field.edits.entries()) {
		const problem = invalidEdit(edit, `context_management.edits.${index}`);
		if (problem) return problem;
	}
	return undefined;
}

const totalTokens = (body: RequestBody) =>
	renderOrder(body).reduce((sum, block) => sum + block.tokens, 0);

/** Applies one `clear_tool_uses_20250919` edit to a copy of the request; `cleared` is undefined when the edit does not fire. */
function clearToolUses(
	body: RequestBody,
	edit: Record<string, unknown>,
): { body: RequestBody; cleared?: { toolUses: number; tokens: number } } {
	const exclude = new Set(
		Array.isArray(edit.exclude_tools) ? (edit.exclude_tools as string[]) : [],
	);
	const calls: { id: string; name: string }[] = [];
	for (const message of body.messages) {
		if (message.role !== "assistant") continue;
		for (const block of asBlocks(message.content)) {
			if (block.type === "tool_use" && !exclude.has(String(block.name)))
				calls.push({ id: String(block.id), name: String(block.name) });
		}
	}
	const trigger = (edit.trigger as
		| { type: string; value: number }
		| undefined) ?? {
		type: "input_tokens",
		value: DEFAULT_TRIGGER_TOKENS,
	};
	const fires =
		trigger.type === "tool_uses"
			? calls.length > trigger.value
			: totalTokens(body) > trigger.value;
	const keep =
		(edit.keep as { value: number } | undefined)?.value ??
		DEFAULT_KEEP_TOOL_USES;
	if (!fires || calls.length <= keep) return { body };
	const clear = new Set(calls.slice(0, calls.length - keep).map((c) => c.id));
	const clearInputs = edit.clear_tool_inputs === true;
	const before = totalTokens(body);
	const messages = body.messages.map((message) => ({
		...message,
		content:
			typeof message.content === "string"
				? message.content
				: asBlocks(message.content).map((block) => {
						if (
							message.role === "user" &&
							block.type === "tool_result" &&
							clear.has(String(block.tool_use_id))
						)
							return {
								...block,
								content: [{ type: "text", text: CLEARED_TOOL_RESULT }],
							};
						if (
							clearInputs &&
							message.role === "assistant" &&
							block.type === "tool_use" &&
							clear.has(String(block.id))
						)
							return { ...block, input: {} };
						return block;
					}),
	}));
	const next = { ...body, messages };
	const tokens = Math.max(0, before - totalTokens(next));
	const least = (edit.clear_at_least as { value: number } | undefined)?.value;
	if (least !== undefined && tokens < least) return { body };
	return { body: next, cleared: { toolUses: clear.size, tokens } };
}

/**
 * What the model reads for a request: the messages with the old tool results cleared as `context_management` asks, and the
 * edits it applied (in the order of the request; empty when the request has none or none fired). `applied` is undefined when the
 * request did not ask, so the answer carries no `context_management` field then.
 */
export function applyContextManagement(body: RequestBody): {
	body: RequestBody;
	applied: AppliedEdit[] | undefined;
} {
	const field = body.context_management;
	if (!isRecord(field) || !Array.isArray(field.edits))
		return { body, applied: undefined };
	let current = body;
	const applied: AppliedEdit[] = [];
	for (const edit of field.edits) {
		// Thinking clearing is accepted but not modelled: the fake's thinking blocks carry no weight.
		if (!isRecord(edit) || edit.type !== "clear_tool_uses_20250919") continue;
		const result = clearToolUses(current, edit);
		current = result.body;
		if (result.cleared)
			applied.push({
				type: "clear_tool_uses_20250919",
				cleared_tool_uses: result.cleared.toolUses,
				cleared_input_tokens: result.cleared.tokens,
			});
	}
	return { body: current, applied };
}

export function countBreakpoints(body: RequestBody): number {
	return (
		renderOrder(body).filter((block) => block.marked).length +
		(body.cache_control != null ? 1 : 0)
	);
}

/** Reports usage as the real API does: a read for the longest prefix written before, a write up to the last marker. */
export class PromptCache {
	private written = new Set<string>();

	usage(body: RequestBody): {
		input_tokens: number;
		cache_creation_input_tokens: number;
		cache_read_input_tokens: number;
	} {
		const blocks = renderOrder(body);
		const last = blocks[blocks.length - 1];
		if (body.cache_control != null && last) last.marked = true;
		let hash = sha(body.model ?? ""); // caches are per model
		let size = 0;
		let latestHit = 0;
		let read = 0;
		let lastMark = 0;
		const marks: string[] = [];
		for (const block of blocks) {
			hash = sha(hash + block.text);
			size += block.tokens;
			if (this.written.has(hash)) latestHit = size;
			if (block.marked) {
				read = latestHit;
				lastMark = size;
				marks.push(hash);
			}
		}
		for (const mark of marks) this.written.add(mark);
		const write = Math.max(0, lastMark - read);
		return {
			input_tokens: size - read - write,
			cache_creation_input_tokens: write,
			cache_read_input_tokens: read,
		};
	}
}

/** A call the API ran itself, or its result. */
const isServerBlock = (block: Block) =>
	block.type === "server_tool_use" ||
	block.type === "web_search_tool_result" ||
	block.type === "web_fetch_tool_result";

/** What an assistant turn says, without presentation: adjacent text joined, empty text dropped. */
function meaning(content: unknown): string {
	const out: Block[] = [];
	for (const block of asBlocks(content)) {
		// What the API ran itself (a web search or fetch and its result) may be left out of the history the client sends back: the
		// real API takes it either way, and a client that does not store the provider's encrypted results cannot send them.
		if (isServerBlock(block)) continue;
		if (block.type === "text") {
			const text = String(block.text ?? "");
			if (!text) continue;
			const last = out[out.length - 1];
			if (last?.type === "text") last.text = String(last.text) + text;
			else out.push({ type: "text", text });
		} else if (block.type === "thinking") {
			out.push({
				type: "thinking",
				thinking: block.thinking,
				signature: block.signature,
			});
		} else if (block.type === "tool_use") {
			// `@ai-sdk/anthropic` sends a toolset member call back with the member name also as `action` in its input
			// (toToolsetMemberInput); that is the same call, so the key is not part of what the block says.
			const input =
				block.toolset_name !== undefined &&
				typeof block.input === "object" &&
				block.input !== null
					? Object.fromEntries(
							Object.entries(block.input).filter(
								([key, value]) => !(key === "action" && value === block.name),
							),
						)
					: block.input;
			out.push({
				type: "tool_use",
				id: block.id,
				name: block.name,
				...(block.toolset_name !== undefined && {
					toolset_name: block.toolset_name,
				}),
				input,
			});
		} else out.push(block);
	}
	return canonical(out);
}
const textOf = (content: unknown) =>
	asBlocks(content)
		.filter((block) => block.type === "text")
		.map((block) => String(block.text))
		.join("");
const isOnlyText = (content: unknown) =>
	asBlocks(content).every((block) => block.type === "text");

/** Remembers every answer the fake gave, and checks that a later request only appends to one of them. */
export class History {
	// Several answers can follow one prefix: a retried turn, or two chats that open with the same message.
	private answers = new Map<
		string,
		{ content: unknown[]; closedEarly: () => boolean }[]
	>();

	private key(body: RequestBody, upTo: number): string {
		return this.keyOf(body, body.messages.slice(0, upTo));
	}

	private keyOf(body: RequestBody, messages: RequestBody["messages"]): string {
		// Nothing in the history may change, not even an old screenshot turned into text: the API compares the conversation as the
		// client sent it. Old tool results leave the model's context by `context_management` (server-side clearing), which the
		// client asks for and the API applies after this comparison.
		// The API binds tools as a set sorted by name, and compares their whole definitions, not only names.
		// Server tools (web search and fetch) are the one thing that may join the list while a conversation goes on: the owner's
		// grant puts them in, the end of a run takes them out. The real API takes a changed tool list; what it does to the cache is
		// `PromptCache`'s (the prefix from the tools on is a new one), and the history check is about the messages.
		const tools = [...(body.tools ?? [])]
			.filter((tool) => !isServerTool(tool))
			.sort((a, b) => {
				// A toolset has a type and no name.
				const left = String((a as Block).name ?? (a as Block).type);
				const right = String((b as Block).name ?? (b as Block).type);
				return left < right ? -1 : left > right ? 1 : 0;
			});
		return sha(
			canonical({
				system: asBlocks(body.system),
				tools,
				// What the API ran itself may be left out of the history (`meaning`), so it does not tell two histories apart.
				messages: messages
					.map((message) => ({
						...message,
						content: asBlocks(message.content).filter(
							(block) => !isServerBlock(block),
						),
					}))
					.filter((message) => message.content.length > 0),
			}),
		);
	}

	/**
	 * A paused turn (`pause_turn`) is continued by sending it back as the assistant message; the continuation's own answer is
	 * then part of the same turn, and the next request carries both as one assistant message (consecutive assistant messages
	 * are one turn). `sent` matches when it is a chain: an answer to `before`, then an answer to `before` plus that answer, and
	 * so on, each part as the client sent it back.
	 */
	private continues(
		body: RequestBody,
		before: RequestBody["messages"],
		sent: Block[],
		from = 0,
	): boolean {
		// The request that gave the next part carried the parts so far as one assistant message.
		const asked =
			from === 0
				? before
				: [...before, { role: "assistant", content: sent.slice(0, from) }];
		for (const answer of this.answers.get(this.keyOf(body, asked)) ?? []) {
			const blocks = asBlocks(answer.content).filter(
				(block) => !isServerBlock(block),
			);
			if (blocks.length === 0 || from + blocks.length > sent.length) continue;
			if (meaning(sent.slice(from, from + blocks.length)) !== meaning(blocks))
				continue;
			if (from + blocks.length === sent.length) return true;
			if (this.continues(body, before, sent, from + blocks.length)) return true;
		}
		return false;
	}

	/** A message saying how the request rewrites history, or undefined if it only appends. */
	check(body: RequestBody): string | undefined {
		const last = body.messages.map((m) => m.role).lastIndexOf("assistant");
		if (last === -1) return undefined;
		const answers = this.answers.get(this.key(body, last));
		if (!answers) {
			return `messages.${last}: nothing before this assistant turn matches an earlier request. History is append-only, and the system prompt and tool list stay fixed for a conversation.`;
		}
		const sent = body.messages[last]?.content;
		if (answers.some((answer) => meaning(sent) === meaning(answer.content)))
			return undefined;
		const said = asBlocks(sent).filter((block) => !isServerBlock(block));
		if (this.continues(body, body.messages.slice(0, last), said))
			return undefined;
		// A stopped turn comes back as the start of its text, and only when the caller really stopped the stream.
		// The whole text without its other blocks is not that.
		const partial = textOf(sent);
		if (
			isOnlyText(sent) &&
			partial !== "" &&
			answers.some((answer) => {
				const full = textOf(answer.content);
				return (
					answer.closedEarly() &&
					partial.length < full.length &&
					full.startsWith(partial)
				);
			})
		)
			return undefined;
		return `messages.${last}: the assistant turn differs from what the model returned. Content blocks, thinking included, are sent back unchanged.`;
	}

	/** Records an answer. `closedEarly` tells whether the caller went away before the answer ended; it is read later. */
	remember(
		body: RequestBody,
		content: unknown[],
		closedEarly: () => boolean,
	): void {
		const key = this.key(body, body.messages.length);
		this.answers.set(key, [
			...(this.answers.get(key) ?? []),
			{ content, closedEarly },
		]);
	}

	/** A signature bound to the conversation so far, as the real API binds thinking blocks. */
	signature(body: RequestBody, thinking: string): string {
		return `fakesig_${sha(this.key(body, body.messages.length) + thinking).slice(0, 32)}`;
	}
}
