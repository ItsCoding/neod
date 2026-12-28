import type { AutonomyLevel, StoredToolOutcome, ToolRisk } from "@neo/shared";
import { TOOL_NAMES } from "./tool-names";
import type { PendingApproval } from "./watch";

// Tool calls and approval cards as the thread shows them, read from the message's tool parts (`tool-<name>` and `dynamic-tool`).
// Everything here is text taken from the model's input and the tools' output: it is shown as text, never as markup.
//
// The server does not speak the AI SDK's approval protocol. A call that waits for the owner is an in-process wait inside the tool's
// execute; the page learns of it from the watch's `approval` event (or `chats.get`'s `approvals`), whose id is the tool call's id.
// What became of a call is the stored part's `outcome`. Nothing here reads an approval field of a part.

type AnyPart = { type: string; [key: string]: unknown };

export type ToolState = "running" | "ok" | "failed" | "denied" | "stopped";

export type ToolView = {
	toolCallId: string;
	name: string;
	state: ToolState;
	input: unknown;
	output: unknown;
	errorText: string | null;
	title: string | null;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;

const asString = (value: unknown): string | null =>
	typeof value === "string" ? value : null;

const OUTCOMES: readonly string[] = [
	"ran",
	"denied",
	"stopped",
	"failed",
] satisfies StoredToolOutcome[];

/**
 * What became of a tool part: the stored `outcome`, or (a live final part, whose chunk cannot carry it, or a message stored before
 * outcomes existed) the flags of its output and its state. Null while the call has not finished.
 */
export function outcomeOf(part: AnyPart): StoredToolOutcome | null {
	const stored = asString(part.outcome);
	if (stored && OUTCOMES.includes(stored)) return stored as StoredToolOutcome;
	const state = asString(part.state);
	if (state === "output-error") return "failed";
	if (state === "output-available") {
		const output = asRecord(part.output);
		if (output?.denied === true) return "denied";
		if (output?.stopped === true) return "stopped";
		if (output?.failed === true) return "failed";
		return "ran";
	}
	return null;
}

const STATE_OF: Record<StoredToolOutcome, ToolState> = {
	ran: "ok",
	denied: "denied",
	stopped: "stopped",
	failed: "failed",
};

/**
 * The sentence of a failed call. The stored part has it as `errorText`; the live part is `output-available` with the server's
 * `{ text, failed: true }` result (the run's step is not over, so nothing has been stored yet), and the sentence is its `text`.
 * Both paths give the same words.
 */
function failureText(part: AnyPart): string | null {
	const stored = asString(part.errorText);
	if (stored) return stored;
	const output = asRecord(part.output);
	return output?.failed === true ? asString(output.text) : null;
}

/** The tool view of a message part, or null when the part is not a tool call. */
export function toolView(part: AnyPart): ToolView | null {
	let name: string;
	if (part.type === "dynamic-tool") {
		name = asString(part.toolName) ?? "tool";
	} else if (part.type.startsWith("tool-")) {
		name = part.type.slice("tool-".length);
	} else {
		return null;
	}
	const toolCallId = asString(part.toolCallId);
	if (!toolCallId) return null;
	const outcome = outcomeOf(part);
	return {
		toolCallId,
		name,
		state: outcome ? STATE_OF[outcome] : "running",
		input: part.input,
		output: part.output,
		errorText: failureText(part),
		title: asString(part.title),
	};
}

const TARGET_KEYS = [
	"machine",
	"name",
	"stack",
	"container",
	"snapshot",
	"iso",
	"path",
	"query",
	"id",
];

/** "machine_create" becomes "Machine create". */
export function humanizeTool(name: string): string {
	const words = name.replace(/[_-]+/g, " ").trim();
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Tool";
}

/** The two tools that change a fact of Memory: named in words, and their input is never on the page. */
const MEMORY_CHANGES = new Map([
	["memory_correct", "Correct a fact"],
	["memory_delete", "Delete a fact"],
]);

/** The input a web tool was aimed at. */
const WEB_TARGET = new Map([
	["web_search", "query"],
	["web_fetch", "url"],
]);

/** `toolLabel` with the plain name of the tool, as a row and its open part say it. */
export function rowLabel(view: Pick<ToolView, "name" | "title" | "input">): {
	verb: string;
	target: string;
} {
	const label = toolLabel(view);
	return Object.hasOwn(TOOL_NAMES, view.name)
		? { ...label, verb: TOOL_NAMES[view.name] as string }
		: label;
}

/** What a tool is and what it was aimed at (the first named field of its input), as an approval card asks about it. */
export function toolLabel(view: Pick<ToolView, "name" | "title" | "input">): {
	verb: string;
	target: string;
} {
	const input = asRecord(view.input);
	const webTarget = WEB_TARGET.get(view.name);
	if (webTarget)
		return {
			verb: TOOL_NAMES[view.name] as string,
			target: asString(input?.[webTarget]) ?? "",
		};
	const change = MEMORY_CHANGES.get(view.name);
	if (change) return { verb: change, target: "" };
	let target = "";
	if (input) {
		for (const key of TARGET_KEYS) {
			const value = input[key];
			if (typeof value === "string" && value) {
				target = value;
				break;
			}
		}
	}
	return { verb: view.title ?? humanizeTool(view.name), target };
}

const clip = (text: string, chars: number) =>
	text.length > chars ? `${text.slice(0, chars - 1)}…` : text;

/**
 * A tool's output as text. The server's outputs are `{ text, shotIds?, ... }`: the text is the result (the picture ids are the step
 * cards'). A string is taken as it is; anything else is shown as indented JSON.
 */
export function outputText(output: unknown): string {
	if (output === undefined || output === null) return "";
	if (typeof output === "string") return output;
	const record = asRecord(output);
	if (record && typeof record.text === "string") return record.text;
	return jsonText(output);
}

function jsonText(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? "";
	} catch {
		return String(value);
	}
}

/**
 * What a web search or fetch found, as lines of text: from the stored output (`{ text, results }`, `{ text, url, title }`) and from
 * the live one (the provider's own result list, or its fetch result). Never the page itself.
 */
function webFound(view: Pick<ToolView, "name" | "output">): {
	summary: string;
	lines: string[];
} {
	const record = asRecord(view.output);
	const list = Array.isArray(view.output)
		? view.output
		: Array.isArray(record?.results)
			? record.results
			: null;
	if (view.name === "web_search" && list) {
		const lines = list.flatMap((item) => {
			const found = asRecord(item);
			const url = asString(found?.url);
			if (!url) return [];
			const title = asString(found?.title);
			return [title ? `${title} - ${url}` : url];
		});
		return {
			summary: `${lines.length} result${lines.length === 1 ? "" : "s"}`,
			lines,
		};
	}
	if (view.name === "web_fetch" && record) {
		const content = asRecord(record.content);
		const title = asString(record.title) ?? asString(content?.title);
		const url = asString(record.url);
		return {
			summary: title ? `Fetched ${title}` : "Fetched",
			lines: url ? [url] : [],
		};
	}
	return { summary: "", lines: [] };
}

const isWebTool = (name: string) => WEB_TARGET.has(name);

/** The short result of a finished call: its error sentence, or the first line of its output. */
export function toolResult(view: ToolView): string {
	if (view.state === "running") return "working";
	if (view.state === "denied") return "denied";
	if (view.state === "stopped") return "stopped";
	if (view.state === "failed") return view.errorText ?? "The tool failed.";
	if (isWebTool(view.name)) {
		const found = webFound(view);
		if (found.summary) return clip(found.summary, 90);
	}
	return clip(outputText(view.output).split("\n")[0] ?? "", 90);
}

/** The expanded text of a tool row: the input the model gave and what came back. */
export function toolDetail(view: ToolView): string {
	if (isWebTool(view.name) && view.state === "ok") {
		const found = webFound(view);
		return (
			[toolLabel(view).target, ...found.lines].filter(Boolean).join("\n") ||
			"No details recorded for this call."
		);
	}
	const input = view.input === undefined ? "" : jsonText(view.input).trim();
	const result =
		view.state === "failed"
			? (view.errorText ?? "The tool failed.")
			: outputText(view.output).trim();
	const parts = [
		input ? `input\n${input}` : "",
		result ? `result\n${result}` : "",
	].filter(Boolean);
	return parts.join("\n\n") || "No details recorded for this call.";
}

/**
 * Where a card stands. `wait`: the owner is asked now (the call is in the watch's approvals). `running`: no question is open and the
 * call has not finished. The rest is the call's stored outcome. A call that waits never reads as one that ran.
 */
export type ApprovalStatus =
	"wait" | "running" | "ran" | "denied" | "stopped" | "failed";

export type ApprovalView = {
	/** The approval id is the tool call's id. */
	approvalId: string;
	toolCallId: string;
	tool: string;
	status: ApprovalStatus;
	/** What the question is, in neo's words (the event's summary, else the tool's name and target). */
	title: string;
	/** The exact command of a host shell call. Never cut, never summarised (mock note 9). */
	command: string | null;
	/** What neod says about the call, as labelled rows; a card with them shows no input. */
	lines: { label: string; text: string }[] | null;
	/** The exact input of any other call (indented JSON), or of a shell call whose command is not a string. */
	details: string | null;
	/** The input the model gave, as it came (the card of a file tool draws the change from it). */
	input?: unknown;
	/** The machine the call acts on, from the event. */
	machine: string | null;
	risk: ToolRisk | null;
	/** "Allow for this chat" is offered: a control call on one machine, still waiting. Never for an always-ask or a shell call. */
	canGrant: boolean;
	/** The card of the web gate (`web_access`): what the Assistant says it needs the web for, and the searches it plans. */
	web: { reason: string; queries: string[] } | null;
	/** "Allow for this conversation" is offered: the web gate, still waiting, in Normal. In Ask the owner is asked every time. */
	canGrantWeb: boolean;
	/** The change the server composed for the card, line by line, while the question is open. It stands in place of the input. */
	change?: string[] | null;
	/** What the change is called on the card; "The change" without it. */
	heading?: string;
	/** The output of a host shell command, once it ran. */
	output: string | null;
	/** The failure sentence of a call that failed. */
	failure: string | null;
};

const isShell = (name: string) => name === "host_shell";
/** The gate tool of web access (server `tools/web.ts`). */
export const WEB_GATE = "web_access";

const STATUS_OF: Record<ToolState, ApprovalStatus> = {
	running: "running",
	ok: "ran",
	denied: "denied",
	stopped: "stopped",
	failed: "failed",
};

/**
 * The approval card of a call, or null when the call needs none. `info` is the open approval from the watch (or `chats.get`) with the
 * same id as the call; `view` is the tool part, or null when the call has no part yet (a reload: a call that waits is not stored).
 * A card is drawn for a call that is asked now, for a host shell call whatever happened (its exact command must be on the page),
 * and for any call the owner denied or Stop ended.
 */
export function approvalView(
	view: ToolView | null,
	info?: PendingApproval,
	/** The owner was asked about this call while the page was open: its card stays and says what became of it. */
	asked = false,
	/** The chat's level: the web card offers "Allow for this conversation" in Normal only. */
	level?: AutonomyLevel,
): ApprovalView | null {
	const name = view?.name ?? info?.tool;
	if (!name) return null;
	if (
		!info &&
		!(
			view &&
			(asked ||
				isShell(name) ||
				view.state === "denied" ||
				view.state === "stopped")
		)
	) {
		return null;
	}
	const input = view?.input !== undefined ? view.input : info?.input;
	const record = asRecord(input);
	const commandText = isShell(name) ? asString(record?.command) : null;
	const detailText =
		commandText !== null || input === undefined || input === null
			? ""
			: jsonText(input).trim();
	const status: ApprovalStatus = info
		? "wait"
		: view
			? STATUS_OF[view.state]
			: "running";
	const label = toolLabel({
		name,
		title: view?.title ?? null,
		input,
	});
	const risk = info?.risk ?? null;
	const machine = info?.machine ?? null;
	const gate = name === WEB_GATE;
	const queries = Array.isArray(record?.queries)
		? record.queries.filter((q): q is string => typeof q === "string")
		: [];
	return {
		approvalId: info?.approvalId ?? view?.toolCallId ?? "",
		toolCallId: view?.toolCallId ?? info?.approvalId ?? "",
		tool: name,
		status,
		lines: info?.card?.lines ?? null,
		title: info?.card
			? info.card.title
			: gate
				? "Web access"
				: info?.summary ||
					(isShell(name)
						? "Host command"
						: `${label.verb}${label.target ? ` ${label.target}` : ""}`),
		command: commandText,
		input,
		// The web card shows the reason and the queries in their own form, not the input's JSON.
		// a change of a fact that waits without neod's lines shows the input, so that nothing is allowed unseen
		details:
			info?.card || (MEMORY_CHANGES.has(name) && status !== "wait")
				? null
				: !gate && detailText && detailText !== "{}"
					? detailText
					: null,
		web: gate ? { reason: asString(record?.reason) ?? "", queries } : null,
		canGrantWeb: gate && status === "wait" && level === "normal",
		change: info?.card?.change ?? null,
		...(info?.card?.heading && { heading: info.card.heading }),
		machine,
		risk,
		canGrant: status === "wait" && risk === "control" && machine !== null,
		output:
			isShell(name) && status === "ran"
				? outputText(view?.output).trim()
					? outputText(view?.output)
					: null
				: null,
		failure:
			status === "failed" ? (view?.errorText ?? "The tool failed.") : null,
	};
}

/** The tools whose steps show a machine's screen. */
const SCREEN_TOOLS = new Set(["computer", "machine_wait"]);

/** Whether the run that answers the owner's last message has used a machine's screen. */
export function screenStep(
	messages: readonly { role: string; parts: unknown[] }[],
): boolean {
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = messages[at] as (typeof messages)[number];
		if (message.role === "user") return false;
		if (
			message.parts.some((part) =>
				SCREEN_TOOLS.has(
					toolView(part as Parameters<typeof toolView>[0])?.name ?? "",
				),
			)
		)
			return true;
	}
	return false;
}
