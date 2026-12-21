import { agentColor, CLAUDE_AGENT_ID } from "@neo/shared";
import {
	MAX_INPUT_CHARS,
	MAX_RESULT,
	MAX_TEXT,
	type ParseCaps,
	VIEW_CAPS,
} from "./caps.js";
import {
	type PermissionView,
	persistedSavedName,
	persistedSize,
	projectPermission,
	projectToolUseResult,
	type ToolResultView,
} from "./project.js";
import type {
	Lane,
	SkipReason,
	TodoItem,
	UserOrigin,
	ViewEvent,
} from "./types.js";

// Transcript record -> ViewEvents. Pure and defensive: the transcript format is not a documented interface of Claude Code, so
// every field is optional, an unknown record type is skipped, and text is never trusted (the UI renders it as text/markdown
// with no raw HTML). Verified against Claude Code 2.1.348/2.1.349 transcripts.

export { MAX_INPUT_CHARS, MAX_RESULT, MAX_TEXT, type ParseCaps, VIEW_CAPS };
/** The lane of a sidechain record that names no agent (never mixed into the main conversation). */
export const SIDECHAIN_LANE = "sidechain";
const MAX_INPUT_DEPTH = 6;
const MAX_INPUT_ENTRIES = 100;
const MAX_KEY_CHARS = 200;
/** A JSONL line longer than this is not parsed (images are inline base64; real lines reach 700 KB). */
export const MAX_LINE = 2 * 1024 * 1024;

// ESC [ ... final byte (CSI), ESC ] ... BEL or ESC \ (OSC), and lone ESC pairs. Tool output carries these; the UI must not.
const ANSI =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences is the point
	/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: same
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI, "").replace(CONTROL, "");
}

export const cap = (
	text: string,
	max: number,
): { text: string; cut: boolean } =>
	text.length > max
		? {
				text: `${text.slice(0, max)}\n[... ${text.length - max} more characters]`,
				cut: true,
			}
		: { text, cut: false };

/**
 * A tool input of unknown shape, bounded: strings are cut (and, past a total budget, replaced), nesting stops at depth 6,
 * arrays and objects keep 100 entries. One walk, so a 5 MB `Write` input costs no more than a small one.
 */
export function capInput(value: unknown, caps: ParseCaps = VIEW_CAPS): unknown {
	let budget = caps.input;
	const walk = (v: unknown, depth: number): unknown => {
		if (typeof v === "string") {
			if (budget <= 0) return "[cut]";
			const kept = cap(v, Math.min(caps.text, budget)).text;
			budget -= Math.min(v.length, Math.min(caps.text, budget));
			return kept;
		}
		if (typeof v !== "object" || v === null) return v;
		if (depth >= MAX_INPUT_DEPTH + 1) return "[nested too deep]";
		if (Array.isArray(v)) {
			const out: unknown[] = [];
			let n = 0;
			for (const x of v.slice(0, MAX_INPUT_ENTRIES)) {
				// every entry costs something, so many empty or tiny ones cannot get past the total
				if (budget <= 0) break;
				budget -= 2;
				out.push(walk(x, depth + 1));
				n += 1;
			}
			if (v.length > n) out.push(`[${v.length - n} more items]`);
			return out;
		}
		const out: Record<string, unknown> = {};
		const keys = Object.keys(v);
		let n = 0;
		for (const key of keys.slice(0, MAX_INPUT_ENTRIES)) {
			if (budget <= 0) break;
			// the key's characters are charged to the same budget as the strings
			const name = key.slice(0, MAX_KEY_CHARS);
			budget -= name.length + 4;
			out[name] = walk((v as Record<string, unknown>)[key], depth + 1);
			n += 1;
		}
		if (keys.length > n) out["…"] = `${keys.length - n} more keys`;
		return out;
	};
	return walk(value, 0);
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
	typeof v === "string" ? v : undefined;
const num = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** Record types that are bookkeeping of Claude Code itself: no event, not counted as unknown. */
const INTERNAL = new Set([
	"last-prompt",
	"mode",
	"session-owner",
	"derived-from",
	"api-request",
	"api-request-route",
	"api-request-shape",
	"api-request-blob",
	"data-flow-records",
	"tools-used",
	"atis-latch",
	"file-history-snapshot",
	"file-history-delta",
	"attachment",
	"progress",
]);

/**
 * The text between the first `<name>` and the first `</name>` after it; undefined when either is missing. Two `indexOf` calls, so the
 * time is linear in the text: a pattern `<name>([\s\S]*?)</name>` tries every opening tag against the whole rest of the text when the
 * closing one is missing, and a line of 2 MiB made of opening tags held the server for minutes. Transcript text is
 * written by whatever the model read, and a tag that never closes is no reason to try the next one: its closing tag would have to
 * come after the first one's end as well.
 */
const tag = (text: string, name: string): string | undefined => {
	const open = `<${name}>`;
	const from = text.indexOf(open);
	if (from < 0) return undefined;
	const start = from + open.length;
	const end = text.indexOf(`</${name}>`, start);
	return end < 0 ? undefined : text.slice(start, end);
};

const TEAMMATE_OPEN = "<teammate-message";
const TEAMMATE_CLOSE = "</teammate-message>";

/**
 * Every `<teammate-message attributes>body</teammate-message>` of a text, in order (what the pattern
 * `<teammate-message([^>]*)>([\s\S]*?)</teammate-message>` finds, in one pass): the attributes run to the first `>`, the body to the
 * first closing tag. When an opening tag has no `>` or no closing tag follows, no later one has either, so the scan ends there.
 */
function teammateMessages(text: string): { attrs: string; body: string }[] {
	const found: { attrs: string; body: string }[] = [];
	let at = 0;
	for (;;) {
		const open = text.indexOf(TEAMMATE_OPEN, at);
		if (open < 0) break;
		const attrsStart = open + TEAMMATE_OPEN.length;
		const gt = text.indexOf(">", attrsStart);
		if (gt < 0) break;
		const close = text.indexOf(TEAMMATE_CLOSE, gt + 1);
		if (close < 0) break;
		found.push({
			attrs: text.slice(attrsStart, gt),
			body: text.slice(gt + 1, close),
		});
		at = close + TEAMMATE_CLOSE.length;
	}
	return found;
}

/** The text of a message `content`: a string, or the text blocks of an array; and how many images it holds. */
function contentText(content: unknown): { text: string; images: number } {
	if (typeof content === "string") return { text: content, images: 0 };
	if (!Array.isArray(content)) return { text: "", images: 0 };
	let images = 0;
	const parts: string[] = [];
	for (const block of content) {
		if (!isRec(block)) continue;
		if (block.type === "text" && typeof block.text === "string")
			parts.push(block.text);
		else if (block.type === "image") images += 1;
	}
	return { text: parts.join("\n"), images };
}

function userOrigin(rec: Rec): UserOrigin {
	const origin = isRec(rec.origin) ? str(rec.origin.kind) : undefined;
	// a message typed while Claude worked carries origin human AND promptSource queued: the second is the more specific
	if (str(rec.promptSource) === "queued") return "queued";
	if (origin === "human") return "human";
	if (origin === "task-notification") return "task-notification";
	if (origin === "peer") return "peer";
	if (origin === "coordinator") return "coordinator";
	const source = str(rec.promptSource);
	if (source === "typed") return "human";
	if (source === "queued") return "queued";
	if (source === "sdk") return "sdk";
	if (source === "system") return "system";
	return "unknown";
}

/** The `text` of an event, capped, and `cut: true` when it was. */
function textOf(value: string, caps: ParseCaps): { text: string; cut?: true } {
	const shown = cap(value, caps.text);
	return shown.cut ? { text: shown.text, cut: true } : { text: shown.text };
}

function toolResultText(content: unknown): { text: string; images: number } {
	if (typeof content === "string") return { text: content, images: 0 };
	if (!Array.isArray(content)) return { text: "", images: 0 };
	let images = 0;
	const parts: string[] = [];
	for (const block of content) {
		if (!isRec(block)) continue;
		if (block.type === "text" && typeof block.text === "string")
			parts.push(block.text);
		else if (block.type === "image") images += 1;
	}
	return { text: parts.join("\n"), images };
}

function todosOf(input: unknown): TodoItem[] | null {
	if (!isRec(input) || !Array.isArray(input.todos)) return null;
	return input.todos.flatMap((raw): TodoItem[] => {
		if (!isRec(raw) || typeof raw.content !== "string") return [];
		const status =
			raw.status === "pending" ||
			raw.status === "in_progress" ||
			raw.status === "completed"
				? raw.status
				: "unknown";
		const item: TodoItem = { content: raw.content, status };
		if (typeof raw.activeForm === "string") item.activeForm = raw.activeForm;
		return [item];
	});
}

/** The command tags Claude Code wraps a local slash command in (both the `user` and the `system:local_command` form). */
function localCommand(
	base: { id: string; at: string; lane: Lane },
	text: string,
	commandRun: unknown,
	caps: ParseCaps,
): ViewEvent[] {
	const name = tag(text, "command-name");
	if (name !== undefined) {
		const command = name.trim().replace(/^\//, "");
		const args = (tag(text, "command-args") ?? "").trim();
		const run = isRec(commandRun) ? commandRun : undefined;
		const plugin = run ? str(run.plugin) : undefined;
		return [
			{
				...base,
				kind: "local-command",
				command,
				args,
				...(plugin ? { plugin } : {}),
			},
		];
	}
	const out =
		tag(text, "local-command-stdout") ?? tag(text, "local-command-stderr");
	if (out !== undefined) {
		const run = isRec(commandRun) ? commandRun : undefined;
		const command = run ? str(run.command) : undefined;
		const plugin = run ? str(run.plugin) : undefined;
		const shown = cap(stripAnsi(out), caps.text);
		return [
			{
				...base,
				kind: "local-command-output",
				text: shown.text,
				...(shown.cut ? { cut: true as const } : {}),
				...(command ? { command } : {}),
				...(plugin ? { plugin } : {}),
			},
		];
	}
	return [];
}

/** An agent id a record carries, or undefined: one outside the id shape (`__proto__`, `a/b`, ...) is not an agent id at all. */
function agentIdOf(v: unknown): string | undefined {
	const id = str(v);
	return id !== undefined && CLAUDE_AGENT_ID.test(id) ? id : undefined;
}

const NOTIFICATION_CLOSE = "</task-notification>";

/** The text without its `<...>` tags, in one pass (no pattern that can backtrack); a `<` with no `>` after it stays. */
function withoutTags(text: string): string {
	let out = "";
	let at = 0;
	for (;;) {
		const open = text.indexOf("<", at);
		const close = open < 0 ? -1 : text.indexOf(">", open);
		if (close < 0) return out + text.slice(at);
		out += `${text.slice(at, open)} `;
		at = close + 1;
	}
}

/** The shown form of a notification's own words: no control characters, cut. */
function noticeWords(value: string, max: number): string {
	return stripAnsi(value).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * The `<task-notification>` blocks of a record, one `task-notice` each. A record Claude Code marks as a task notification
 * (`origin.kind`) that carries no such tag is one notice too, with the text stripped of markup: it was not typed by the owner,
 * and no raw XML, path or id is shown.
 */
function taskNotices(
	text: string,
	base: { id: string; at: string; lane: Lane },
	rec: Rec,
): ViewEvent[] {
	const found: ViewEvent[] = [];
	let at = 0;
	while (found.length < 20) {
		const open = text.indexOf("<task-notification>", at);
		if (open < 0) break;
		const close = text.indexOf(NOTIFICATION_CLOSE, open);
		if (close < 0) break;
		const notification = text.slice(open, close + NOTIFICATION_CLOSE.length);
		const taskId = tag(notification, "task-id")?.trim();
		const toolUseId = tag(notification, "tool-use-id")?.trim();
		found.push({
			...base,
			...(found.length > 0 ? { id: `${base.id}~${found.length}` } : {}),
			kind: "task-notice",
			...(taskId && CLAUDE_AGENT_ID.test(taskId) ? { taskId } : {}),
			...(toolUseId && /^[A-Za-z0-9_-]{1,128}$/.test(toolUseId)
				? { toolUseId }
				: {}),
			status: noticeWords(tag(notification, "status") ?? "", 40),
			summary: noticeWords(tag(notification, "summary") ?? "", 500),
		});
		at = close + NOTIFICATION_CLOSE.length;
	}
	if (
		found.length === 0 &&
		isRec(rec.origin) &&
		str(rec.origin.kind) === "task-notification"
	) {
		// the status is read first (a failed or killed one must not look finished); then the elements that hold the status, ids,
		// paths and results go whole, an unclosed one to the end of the text, then the tags: only the words around them stay
		let words = text.slice(0, 20_000);
		const status = noticeWords(tag(words, "status") ?? "", 40);
		for (const name of [
			"output-file",
			"task-id",
			"tool-use-id",
			"status",
			"result",
		]) {
			for (;;) {
				const from = words.indexOf(`<${name}>`);
				if (from < 0) break;
				const to = words.indexOf(`</${name}>`, from);
				words =
					to < 0
						? words.slice(0, from)
						: `${words.slice(0, from)} ${words.slice(to + name.length + 3)}`;
			}
		}
		found.push({
			...base,
			kind: "task-notice",
			status,
			summary: noticeWords(withoutTags(words), 500),
		});
	}
	return found;
}

function parseUser(
	rec: Rec,
	base: { id: string; at: string; lane: Lane },
	caps: ParseCaps,
): ViewEvent[] {
	const message = isRec(rec.message) ? rec.message : {};
	const events: ViewEvent[] = [];
	const content = message.content;

	// tool results first: they complete earlier tool calls
	if (Array.isArray(content)) {
		let i = 0;
		for (const block of content) {
			i += 1;
			if (!isRec(block) || block.type !== "tool_result") continue;
			const toolCallId = str(block.tool_use_id);
			if (!toolCallId) continue;
			const { text, images } = toolResultText(block.content);
			const clean = stripAnsi(text);
			const capped = cap(clean, caps.result);
			const result = isRec(rec.toolUseResult) ? rec.toolUseResult : undefined;
			const agentId = result ? agentIdOf(result.agentId) : undefined;
			const projected = projectToolUseResult(rec.toolUseResult, caps);
			// the file Claude Code saved a big output to, when the text says where (its folder and session are checked on use)
			const savedName = persistedSavedName(clean);
			const view: ToolResultView | undefined = savedName
				? { ...projected, savedName }
				: projected;
			const permission: PermissionView | undefined = projectPermission(
				rec.permissionDecision,
			);
			const persisted = persistedSize(clean);
			events.push({
				...base,
				id: `${base.id}#${i - 1}`,
				kind: "tool-result",
				toolCallId,
				text: capped.text,
				isError: block.is_error === true,
				truncated: capped.cut || clean.includes("<persisted-output>"),
				images,
				...(agentId ? { agentId } : {}),
				...(view ? { view } : {}),
				...(permission ? { permission } : {}),
				...(persisted ? { persisted } : {}),
			});
		}
	}

	if (rec.isCompactSummary === true) {
		events.push({
			...base,
			kind: "notice",
			tone: "info",
			text: "The earlier conversation was summarized (compaction).",
		});
		return events;
	}

	const { text, images } = contentText(content);
	if (text === "" && images === 0) return events;

	if (text.includes("<command-name>") || text.includes("<local-command-")) {
		const found = localCommand(base, text, rec.commandRun, caps);
		// the caveat wrapper alone is not a command
		return [...events, ...found];
	}
	if (rec.isMeta === true) return events;

	// what the owner typed (origin human) is never a notification, whatever it quotes
	const typed = isRec(rec.origin) && str(rec.origin.kind) === "human";
	if (!typed) {
		const notices = taskNotices(text, base, rec);
		if (notices.length > 0) return [...events, ...notices];
	}

	const mates = teammateMessages(text);
	if (mates.length > 0) {
		mates.forEach((m, index) => {
			const attrs = m.attrs.slice(0, 1_000);
			const from = /teammate_id="([^"]*)"/.exec(attrs)?.[1];
			const color = agentColor(/color="([^"]*)"/.exec(attrs)?.[1]);
			events.push({
				...base,
				id: `${base.id}~${index}`,
				kind: "user-message",
				origin: "teammate",
				...(from ? { from } : {}),
				...(color ? { color } : {}),
				...textOf(stripAnsi(m.body.trim()), caps),
				images: 0,
			});
		});
		return events;
	}

	// Esc while Claude works is recorded as a user message with this text (seen in 2.1.348/2.1.349 transcripts)
	if (/^\[Request interrupted by user/.test(text.trim())) {
		events.push({
			...base,
			kind: "notice",
			tone: "warn",
			text: text.trim().replace(/^\[|\]$/g, ""),
		});
		return events;
	}

	// a message that is only a system reminder is Claude Code talking to the model, not the owner
	if (/^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(text))
		return events;

	events.push({
		...base,
		kind: "user-message",
		origin: userOrigin(rec),
		...textOf(stripAnsi(text), caps),
		images,
	});
	return events;
}

function parseAssistant(
	rec: Rec,
	base: { id: string; at: string; lane: Lane },
	caps: ParseCaps,
): ViewEvent[] {
	const message = isRec(rec.message) ? rec.message : {};
	const messageId = str(message.id) ?? base.id;
	const events: ViewEvent[] = [];
	const blocks = Array.isArray(message.content) ? message.content : [];
	blocks.forEach((block, index) => {
		if (!isRec(block)) return;
		const id = `${base.id}#${index}`;
		if (block.type === "text" && typeof block.text === "string") {
			events.push({
				...base,
				id,
				kind: "assistant-text",
				messageId,
				...textOf(stripAnsi(block.text), caps),
			});
		} else if (
			block.type === "thinking" &&
			typeof block.thinking === "string"
		) {
			if (block.thinking.trim() !== "")
				events.push({
					...base,
					id,
					kind: "assistant-thinking",
					messageId,
					...textOf(stripAnsi(block.thinking), caps),
				});
		} else if (block.type === "redacted_thinking") {
			events.push({
				...base,
				id,
				kind: "assistant-thinking",
				messageId,
				text: "",
				redacted: true,
			});
		} else if (block.type === "tool_use" && typeof block.id === "string") {
			const name = str(block.name) ?? "unknown";
			const input = capInput(block.input, caps);
			events.push({
				...base,
				id: block.id,
				kind: "tool-call",
				messageId,
				name,
				input,
			});
			if (name === "TodoWrite") {
				const items = todosOf(input);
				if (items)
					events.push({
						...base,
						id: `todos:${base.lane}`,
						kind: "todos",
						items,
					});
			}
		}
	});
	const usage = isRec(message.usage) ? message.usage : undefined;
	if (usage) {
		events.push({
			...base,
			id: `usage:${messageId}`,
			kind: "usage",
			messageId,
			model: str(message.model) ?? "",
			stopReason: str(message.stop_reason) ?? null,
			usage: {
				input: num(usage.input_tokens) ?? 0,
				output: num(usage.output_tokens) ?? 0,
				cacheRead: num(usage.cache_read_input_tokens) ?? 0,
				cacheCreation: num(usage.cache_creation_input_tokens) ?? 0,
			},
		});
	}
	return events;
}

function parseSystem(
	rec: Rec,
	base: { id: string; at: string; lane: Lane },
	caps: ParseCaps,
): ViewEvent[] {
	const subtype = str(rec.subtype);
	const content = str(rec.content) ?? "";
	switch (subtype) {
		case "local_command":
			return localCommand(base, content, rec.commandRun, caps);
		case "compact_boundary": {
			const meta = isRec(rec.compactMetadata) ? rec.compactMetadata : {};
			const pre = num(meta.preTokens);
			const post = num(meta.postTokens);
			return [
				{
					...base,
					kind: "compact",
					trigger: str(meta.trigger) ?? "unknown",
					...(pre !== undefined ? { preTokens: pre } : {}),
					...(post !== undefined ? { postTokens: post } : {}),
				},
			];
		}
		case "turn_duration": {
			const ms = num(rec.durationMs);
			return [
				{
					...base,
					kind: "turn-end",
					...(ms !== undefined ? { durationMs: ms } : {}),
				},
			];
		}
		case "informational":
		case "away_summary":
			return content === ""
				? []
				: [
						{
							...base,
							kind: "notice",
							tone: "info",
							text: cap(stripAnsi(content), caps.text).text,
						},
					];
		default:
			return [];
	}
}

export interface ParsedLine {
	events: ViewEvent[];
	skipped?: SkipReason;
	/** The record's `version` (the Claude Code that wrote it), when it is a short string. */
	version?: string;
}

/** One JSONL record (already JSON.parsed). `defaultLane` is the lane of the file ("main", or the agent id of a subagent file). */
export function parseRecord(
	raw: unknown,
	defaultLane: Lane = "main",
	caps: ParseCaps = VIEW_CAPS,
): ParsedLine {
	const parsed = parseRecordEvents(raw, defaultLane, caps);
	const version = isRec(raw) ? str(raw.version) : undefined;
	return version !== undefined && version.length <= 32
		? { ...parsed, version }
		: parsed;
}

function parseRecordEvents(
	raw: unknown,
	defaultLane: Lane,
	caps: ParseCaps,
): ParsedLine {
	if (!isRec(raw)) return { events: [], skipped: "unknown-type" };
	const type = str(raw.type);
	if (!type) return { events: [], skipped: "unknown-type" };
	if (INTERNAL.has(type)) return { events: [], skipped: "internal" };
	const agentId = agentIdOf(raw.agentId);
	// a sidechain record that names no agent must not land in the main conversation; a subagent file keeps its own lane
	const lane: Lane =
		agentId ??
		(defaultLane === "main" && raw.isSidechain === true
			? SIDECHAIN_LANE
			: defaultLane);
	const at = str(raw.timestamp) ?? "";
	const uuid = str(raw.uuid);
	const fallbackId = `${type}:${at}`;
	const base = { id: uuid ?? fallbackId, at, lane };

	switch (type) {
		case "user":
			return { events: parseUser(raw, base, caps) };
		case "assistant":
			return { events: parseAssistant(raw, base, caps) };
		case "system":
			return { events: parseSystem(raw, base, caps) };
		case "queue-operation": {
			const operation = str(raw.operation);
			if (
				operation !== "enqueue" &&
				operation !== "dequeue" &&
				operation !== "remove"
			)
				return { events: [], skipped: "unknown-type" };
			// Claude Code queues its own task notifications the same way: they are no message of the owner
			if (
				(str(raw.content) ?? "").trimStart().startsWith("<task-notification>")
			)
				return { events: [], skipped: "internal" };
			const reason = str(raw.reason);
			return {
				events: [
					{
						...base,
						id: `queue:${operation}:${at}`,
						kind: "queue",
						operation,
						text: cap(stripAnsi(str(raw.content) ?? ""), caps.text).text,
						...(reason ? { reason } : {}),
					},
				],
			};
		}
		case "custom-title":
		case "ai-title":
		case "summary": {
			const title =
				str(raw.customTitle) ?? str(raw.aiTitle) ?? str(raw.summary);
			return title
				? {
						events: [
							{ ...base, id: `title:${type}`, kind: "session-meta", title },
						],
					}
				: { events: [], skipped: "empty" };
		}
		case "permission-mode": {
			const permissionMode = str(raw.permissionMode);
			return permissionMode
				? {
						events: [
							{
								...base,
								id: "permission-mode",
								kind: "session-meta",
								permissionMode,
							},
						],
					}
				: { events: [], skipped: "empty" };
		}
		case "cost-state": {
			const total = num(raw.totalCostUSD);
			const added = num(raw.totalLinesAdded);
			const removed = num(raw.totalLinesRemoved);
			return {
				events: [
					{
						...base,
						id: "cost",
						kind: "cost",
						...(total !== undefined ? { totalCostUSD: total } : {}),
						...(added !== undefined ? { linesAdded: added } : {}),
						...(removed !== undefined ? { linesRemoved: removed } : {}),
					},
				],
			};
		}
		default:
			return { events: [], skipped: "unknown-type" };
	}
}

/** One raw line of a transcript file. */
export function parseLine(
	line: string,
	defaultLane: Lane = "main",
	caps: ParseCaps = VIEW_CAPS,
): ParsedLine {
	const trimmed = line.trim();
	if (trimmed === "") return { events: [], skipped: "empty" };
	if (trimmed.length > MAX_LINE) return { events: [], skipped: "oversize" };
	let raw: unknown;
	try {
		raw = JSON.parse(trimmed);
	} catch {
		return { events: [], skipped: "bad-json" };
	}
	return parseRecord(raw, defaultLane, caps);
}

const HEAD_TOOL_USE =
	/"type":"tool_use","id":"(toolu_[A-Za-z0-9_]{1,64})","name":"([A-Za-z0-9_:.-]{1,128})"/g;
const HEAD_TOOL_RESULT = /"tool_use_id":"(toolu_[A-Za-z0-9_]{1,64})"/g;
/** The most events one oversize head can make: the head is 64 KiB, a record cannot hold more calls than that in practice. */
const HEAD_EVENTS_MAX = 32;

/**
 * What the start of a line that was too long to parse still says: the tool calls (id and name) and the tool results (the id of
 * their call) it holds, with no input and no text, marked `oversize`. A line of a subagent's sidechain is left out, as the
 * main conversation never shows it. The key order Claude Code writes is not documented: a line that does not match yields
 * nothing, as before.
 */
export function parseOversizeHead(
	head: string,
	bytes: number,
	defaultLane: Lane = "main",
): ViewEvent[] {
	if (head.includes('"isSidechain":true')) return [];
	const at = /"timestamp":"([^"]{0,40})"/.exec(head)?.[1] ?? "";
	const events: ViewEvent[] = [];
	for (const m of head.matchAll(HEAD_TOOL_USE)) {
		if (events.length >= HEAD_EVENTS_MAX) break;
		events.push({
			id: m[1] as string,
			at,
			lane: defaultLane,
			kind: "tool-call",
			messageId: "",
			name: m[2] as string,
			input: null,
			oversize: { bytes },
		});
	}
	for (const m of head.matchAll(HEAD_TOOL_RESULT)) {
		if (events.length >= HEAD_EVENTS_MAX) break;
		events.push({
			id: `${m[1]}#result`,
			at,
			lane: defaultLane,
			kind: "tool-result",
			toolCallId: m[1] as string,
			text: "",
			isError: false,
			truncated: true,
			images: 0,
			oversize: { bytes },
		});
	}
	return events;
}
