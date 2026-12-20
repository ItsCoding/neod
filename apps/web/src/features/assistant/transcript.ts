import type { AutonomyLevel } from "@neo/shared";
import type { UIMessage } from "ai";
import { sizeText } from "./attach";
import { LEVELS } from "./autonomy";
import { failureNotice } from "./failure";
import { type Source, sourcesOf } from "./Sources";
import { approvalView, outputText, type ToolView, toolView } from "./tools";

// The Markdown of an answer (Copy) and of a whole conversation (Export). Built from the stored messages only: no new data, and
// no secret value (the Assistant never sees one). A tool call is one fenced block: its name, its input, then its result.

/** How many characters of a tool's output are written; the rest is noted, not written. */
export const TOOL_RESULT_LIMIT = 2000;

/** How many characters of a tool's input (its JSON) are written; the rest is noted, not written. */
export const TOOL_INPUT_LIMIT = 4000;

type AnyPart = { type: string; [key: string]: unknown };

const APPROVAL_WORD = {
	wait: "asked",
	// A call still running when the chat is exported has no answer yet; it is not an approval state.
	running: "still running at export time",
	// A failed call ran after it was allowed; its failure is in the result.
	ran: "allowed",
	failed: "allowed",
	denied: "denied",
	stopped: "stopped",
} as const;

function json(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? "";
	} catch {
		return String(value);
	}
}

/** A fence longer than any run of backticks in the body, so no line inside it can close it. */
function fenceFor(body: string): string {
	const longest = Math.max(
		0,
		...(body.match(/`+/g) ?? []).map((run) => run.length),
	);
	return "`".repeat(Math.max(3, longest + 1));
}

/** The first `limit` characters of a text, and a note of how many more there were. */
function cut(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n[truncated: ${text.length - limit} more characters]`;
}

function resultText(view: ToolView): string {
	if (
		view.state === "running" ||
		view.state === "denied" ||
		view.state === "stopped"
	) {
		return "";
	}
	const text =
		view.state === "failed"
			? (view.errorText ?? "The tool failed.")
			: outputText(view.output).trim();
	return cut(text, TOOL_RESULT_LIMIT);
}

/** A text as a Markdown quote, every line of it (a line that is only a break gets a bare `>`). */
const quote = (text: string) =>
	text
		.split("\n")
		.map((line) => (line.trim() ? `> ${line}` : ">"))
		.join("\n");

/** The approval word of a call, or null when the call needed no approval (and was not asked). */
function approvalWord(
	view: ToolView,
	waiting: ReadonlySet<string>,
): string | null {
	if (waiting.has(view.toolCallId)) return APPROVAL_WORD.wait;
	const card = approvalView(view);
	return card ? APPROVAL_WORD[card.status] : null;
}

function toolBlock(part: AnyPart, waiting: ReadonlySet<string>): string | null {
	const view = toolView(part);
	if (!view) return null;
	const lines = [view.name];
	if (view.input !== undefined)
		lines.push("input:", cut(json(view.input), TOOL_INPUT_LIMIT));
	const result = resultText(view);
	if (result) lines.push("result:", result);
	const body = lines.join("\n");
	const fence = fenceFor(body);
	const block = `${fence}text\n${body}\n${fence}`;
	const word = approvalWord(view, waiting);
	return word ? `${block}\n\nApproval: ${word}` : block;
}

/**
 * Whether `turnMarkdown` would write anything for the answer: the same test, without building the text. A Copy button is shown
 * only for such an answer.
 */
export function hasTurnMarkdown(message: UIMessage): boolean {
	const parts = message.parts as unknown as AnyPart[];
	return (
		sourcesOf(parts).length > 0 ||
		parts.some((part) =>
			part.type === "text"
				? typeof part.text === "string" && part.text.trim() !== ""
				: failureNotice(part) !== null || toolView(part) !== null,
		)
	);
}

/** Link text with its brackets escaped, so a title cannot break the link. */
const escapeLinkText = (text: string) => text.replace(/[\\[\]]/g, "\\$&");

/** The characters that would end a link's address early, and what they become. */
const URL_ESCAPE: Record<string, string> = { "(": "%28", ")": "%29" };

/** An address with its whitespace, parentheses and angle brackets percent-encoded, so it stays on its line and inside its link. */
const encodeUrl = (url: string) =>
	url.replace(
		/[\s()<>]/g,
		(char) => URL_ESCAPE[char] ?? encodeURIComponent(char),
	);

function sourceLine(source: Source): string {
	const label = oneLine(source.title || source.domain);
	if (!source.link) return `${label}: ${encodeUrl(source.url)}`;
	return `[${escapeLinkText(label)}](${encodeUrl(source.url)})`;
}

/**
 * One assistant answer as Markdown: its text as written, each tool call of the turn in order as a fenced block with the approval
 * on the line after it, a failed run's sentence as a quote, and the sources as a numbered list. `waiting` holds the call ids the
 * owner is asked about now. Empty when the answer has nothing to write.
 */
export function turnMarkdown(
	message: UIMessage,
	waiting: ReadonlySet<string> = new Set(),
): string {
	const parts = message.parts as unknown as AnyPart[];
	const blocks: string[] = [];
	for (const part of parts) {
		if (part.type === "text") {
			const text = typeof part.text === "string" ? part.text.trim() : "";
			if (text) blocks.push(text);
			continue;
		}
		const failure = failureNotice(part);
		if (failure) {
			blocks.push(quote(failure));
			continue;
		}
		const block = toolBlock(part, waiting);
		if (block) blocks.push(block);
	}
	const sources = sourcesOf(parts);
	if (sources.length > 0) {
		blocks.push(
			[
				"**Sources**",
				"",
				...sources.map((source, i) => `${i + 1}. ${sourceLine(source)}`),
			].join("\n"),
		);
	}
	return blocks.join("\n\n");
}

/** Text on one line: every run of whitespace (a newline too) becomes one space. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const pad = (n: number) => String(n).padStart(2, "0");

/** The local date and time, to the minute: `2026-11-23 15:33`. */
function stamp(ms: number): string {
	const at = new Date(ms);
	return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * A whole conversation as one Markdown document: the title, the date and the level, then a "You" section for each owner message and
 * an "Assistant" section for each answer, written as Copy writes it.
 */
export function conversationMarkdown(
	chat: { title: string; createdAt: number; level: AutonomyLevel },
	messages: readonly UIMessage[],
): string {
	const title = chat.title.replace(/\s+/g, " ").trim() || "Untitled chat";
	const sections = [
		`# ${title}`,
		`Date: ${stamp(chat.createdAt)}. Level: ${LEVELS[chat.level].label}.`,
	];
	for (const message of messages) {
		if (message.role === "user") {
			const parts = message.parts as unknown as AnyPart[];
			const text = parts
				.flatMap((part) =>
					part.type === "text" && typeof part.text === "string"
						? [part.text]
						: [],
				)
				.join("\n")
				.trim();
			// A file is named with its size only: its content is not in the export.
			const files = parts.flatMap((part) =>
				part.type === "attachment" &&
				typeof part.name === "string" &&
				typeof part.bytes === "number"
					? [
							`Attachment: ${oneLine(part.name)} (${sizeText(part.bytes)}), content not exported.`,
						]
					: [],
			);
			const body = [text, files.join("\n")].filter(Boolean).join("\n\n");
			if (body) sections.push(`**You**\n\n${body}`);
		} else if (message.role === "assistant") {
			const body = turnMarkdown(message);
			if (body) sections.push(`**Assistant**\n\n${body}`);
		}
	}
	return `${sections.join("\n\n")}\n`;
}

/** The bidi controls (marks, embeddings, overrides and isolates), which would show a name in the wrong order. */
const BIDI_CONTROL = /[؜‎‏‪-‮⁦-⁩]/g;

/** A name Windows reserves as a device, with or without an extension (`CON`, `nul.txt`, `COM1`, `LPT9`). */
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/**
 * The file name of an export: the chat's title with the characters a file name cannot hold removed, at most 80 characters,
 * and `.md` added. A title with nothing left is named "conversation".
 */
export function exportFileName(title: string): string {
	const kept = Array.from(
		title.replace(/[\\/:*?"<>|]/g, " ").replace(BIDI_CONTROL, ""),
	)
		.filter((char) => char.charCodeAt(0) >= 32)
		.join("")
		.replace(/\s+/g, " ")
		.replace(/^[\s.]+|[\s.]+$/g, "");
	// Windows refuses a file named CON, NUL, COM1 and the like, whatever the extension: the name gets a `_` in front.
	const safe = RESERVED_NAME.test(kept) ? `_${kept}` : kept;
	const short = Array.from(safe)
		.slice(0, 80)
		.join("")
		.replace(/[\s.]+$/, "");
	return `${short || "conversation"}.md`;
}
