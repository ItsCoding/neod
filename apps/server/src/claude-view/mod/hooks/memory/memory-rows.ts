// Which parts of a Claude Code transcript may leave a computer, and in what shape. The list is of what is ALLOWED: a row, a part
// or a tool that is not named here gives nothing. Pure, and it imports types only, because this file is copied as it is into the
// Claude Code plugin (apps/server/src/claude-view/mod/hooks/memory/), which cannot import a package.
//
// Texts come out whole. The caller removes secrets first and cuts with `cutRow` last, so a cut never leaves half a secret.

import type { MemoryRow } from "./memory.js";

/** The same numbers as `memory.ts` (MEMORY_TEXT_MAX and the like); its test compares them. */
const TEXT_MAX = 64_000;
const NAME_MAX = 120;
const TITLE_MAX = 200;
const FILE_MAX = 4096;
const FOLDER_MAX = 300;
const REMOTE_MAX = 2048;
const LANE_MAX = 100;
const ROW_ID = /^[A-Za-z0-9_.:-]{1,100}$/;

type Record_ = Record<string, unknown>;
const object = (value: unknown): Record_ | null =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record_)
		: null;
const string = (value: unknown): string =>
	typeof value === "string" ? value : "";
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

// ---------------------------------------------------------------------------------------------------------------- the words

// Blocks Claude Code or an editor puts into a user's message: context, file contents, outputs, messages of other agents.
const HIDDEN = [
	"system-reminder",
	"ide_opened_file",
	"ide_selection",
	"ide_diagnostics",
	"new-diagnostics",
	"local-command-stdout",
	"local-command-stderr",
	"local-command-caveat",
	"session-start-hook",
	"user-prompt-submit-hook",
	"post-tool-use-hook",
	"task-notification",
	"teammate-message",
	"agent-message",
	"cross-session-message",
	"user-memory-input",
	"tool_use_error",
	"fork-boilerplate",
	"bash-input",
	"bash-stdout",
	"bash-stderr",
	"command-name",
	"command-message",
	"command-args",
	"command-contents",
	"persisted-output",
	"interrupted-output",
	"partial-response",
	"previous-conversation",
	"repl-output",
	"webhook-payload",
	"system-note",
	"mcp-server-note",
	"mcp-resource-update",
	"mcp-polling-update",
	"preview-annotation-context",
	"launch-selected-element",
	"tools-used-before-summary",
	"sandbox_violations",
	"memory_updates",
	"memory_listing",
	"memory_listing_additions",
	"user_memory_snapshot",
	"claude_md",
];
// Such a block goes wherever it stands. One without an end takes the rest where it begins a line; within a line somebody wrote the
// word. Any other tag is what the person typed or pasted, `<pasted_content>` around a paste among them: it stays, so that a
// reader can tell the paste from the person's own words.
const HIDDEN_TAG = new RegExp(`<(${HIDDEN.join("|")})(?=[\\s>/])[^>]*>`, "g");
function withoutHidden(text: string): string {
	let out = "";
	let from = 0;
	/** Names without another end further on, so that a long text is gone through once. */
	const open = new Set<string>();
	for (const tag of text.matchAll(HIDDEN_TAG)) {
		if (tag.index < from) continue;
		const name = tag[1] as string;
		const end = open.has(name) ? -1 : text.indexOf(`</${name}>`, tag.index);
		if (end >= 0) {
			out += text.slice(from, tag.index);
			from = end + name.length + 3;
			continue;
		}
		open.add(name);
		const line = text.lastIndexOf("\n", tag.index - 1) + 1;
		if (tag.index === 0 || text.slice(line, tag.index).trim() === "")
			return out + text.slice(from, tag.index);
	}
	return out + text.slice(from);
}
const PASTE_TAG = /<\/?pasted_content(?=[\s>])[^<>]{0,200}>\n?/g;
/** A message as it reads without the marks around what was pasted. */
export const withoutPasteTags = (text: string): string =>
	text.replace(PASTE_TAG, "").trim();
const NOT_TYPED = [
	"[Request interrupted by user",
	"This session is being continued from a previous conversation",
];

function typedText(raw: string): string | null {
	if (/^\s*<command-(?:name|message)>/.test(raw)) {
		const name = /<command-name>([^<]{1,200})<\/command-name>/.exec(raw)?.[1];
		if (!name) return null;
		const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1];
		return `${name.trim()} ${args?.trim() ?? ""}`.trim();
	}
	const text = withoutHidden(raw).trim();
	if (withoutPasteTags(text) === "") return null;
	return NOT_TYPED.some((start) => text.startsWith(start)) ? null : text;
}

const BASH_INPUT = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/;

// ---------------------------------------------------------------------------------------------- commands that only print files

interface Token {
	word?: string;
	op?: string;
}

/** Words and operators of a shell line; null where the line does more than a plain list of commands (`$(`, a heredoc). */
function tokens(command: string): Token[] | null {
	const out: Token[] = [];
	let word: string | null = null;
	const end = () => {
		if (word !== null) out.push({ word });
		word = null;
	};
	for (let i = 0; i < command.length; i++) {
		const char = command[i] as string;
		const next = command[i + 1];
		if (char === "'" || char === '"') {
			const close = command.indexOf(char, i + 1);
			if (close < 0) return null;
			const inner = command.slice(i + 1, close);
			if (char === '"' && /\$\(|`/.test(inner)) return null;
			word = (word ?? "") + inner;
			i = close;
		} else if (char === "`" || (char === "$" && next === "(")) return null;
		else if (char === "\\" && next === "\n") i++;
		else if (char === " " || char === "\t") end();
		else if (char === ">") {
			// only throwing output away is harmless
			const rest = command.slice(i);
			const harmless = /^>>?\s*\/dev\/null|^>&[12]/.exec(rest);
			if (!harmless) return null;
			if (word === "1" || word === "2") word = null;
			end();
			i += harmless[0].length - 1;
		} else if (char === "<") {
			if (next === "<" || next === "(") return null;
			end();
			out.push({ op: "<" });
		} else if (char === ";" || char === "\n") {
			end();
			out.push({ op: ";" });
		} else if (char === "|" || char === "&") {
			end();
			if (next === char) {
				out.push({ op: ";" });
				i++;
			} else if (char === "|") out.push({ op: "|" });
			else return null;
		} else if (char === "(" || char === ")" || char === "{" || char === "}") {
			if (word === null) return null;
			word += char;
		} else word = (word ?? "") + char;
	}
	end();
	return out;
}

/** Options that take the next word as their value, per program. */
const VALUED: Record<string, RegExp> = {
	head: /^-[nc]$/,
	tail: /^-[nc]$/,
	nl: /^-[bfhilnsvw]$/,
	bat: /^(?:-r|--line-range|-l|--language)$/,
	batcat: /^(?:-r|--line-range|-l|--language)$/,
	"get-content": /^-(?:totalcount|tail|head|first|last|encoding|readcount)$/i,
	gc: /^-(?:totalcount|tail|head|first|last|encoding|readcount)$/i,
	type: /^-(?:totalcount|tail|encoding)$/i,
};
const PRINTERS = new Set(
	"cat tac head tail less more bat batcat nl zcat xxd od hexdump strings get-content gc type".split(
		" ",
	),
);
const SEARCHES = new Set(
	"grep egrep fgrep rg ag ack select-string sls findstr".split(" "),
);
const NEUTRAL = new Set("cd pushd popd echo printf true pwd :".split(" "));
// What may stand after a pipe: it only shows, picks or orders what it is given.
const FILTERS = new Set(
	"cat head tail grep egrep fgrep rg sed nl cut sort uniq wc less more tr column select-object select-string out-string format-table".split(
		" ",
	),
);

const operands = (program: string, args: string[]): string[] => {
	const valued = VALUED[program];
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (valued?.test(arg)) i++;
		else if (!/^[-+]./.test(arg)) out.push(arg);
	}
	return out;
};

/** The files a `sed` only prints, or null: it changes them, writes elsewhere or runs something. */
function sedFiles(args: string[]): string[] | null {
	const scripts: string[] = [];
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "-e") scripts.push(args[++i] ?? "");
		else if (/^--in-place|^-[a-z]*[if]|^--file/i.test(arg)) return null;
		else if (!arg.startsWith("-")) rest.push(arg);
	}
	if (scripts.length === 0) scripts.push(rest.shift() ?? "");
	// `w`, `e` and `r` as commands or flags of a script
	if (scripts.some((s) => /(?:^|[;{}]|\/[gpi0-9]*)\s*[wWer](?:\s|$)/.test(s)))
		return null;
	return rest;
}

/**
 * For a command that does nothing but print files (or search in them): the files it names, and for a search the command itself.
 * Null for every other command. A read is sent with its name only, so a doubtful case gives the narrower answer.
 */
export function printedFiles(
	command: string,
): { files: string[]; search: string | null } | null {
	const all = tokens(command);
	if (!all) return null;
	const pipelines: Token[][][] = [[[]]];
	for (const token of all) {
		const pipeline = pipelines[pipelines.length - 1] as Token[][];
		if (token.op === ";") pipelines.push([[]]);
		else if (token.op === "|") pipeline.push([]);
		else (pipeline[pipeline.length - 1] as Token[]).push(token);
	}
	const files: string[] = [];
	let printing = false;
	let search = false;
	for (const pipeline of pipelines) {
		for (const [stage, parts] of pipeline.entries()) {
			const redirected: string[] = [];
			const words: string[] = [];
			for (let i = 0; i < parts.length; i++) {
				const part = parts[i] as Token;
				if (part.op === "<") {
					const file = parts[++i]?.word;
					if (file === undefined) return null;
					redirected.push(file);
				} else words.push(part.word as string);
			}
			while (/^[A-Za-z_]\w*=|^sudo$/.test(words[0] ?? "")) words.shift();
			const [first, ...args] = words;
			if (first === undefined) {
				if (pipeline.length > 1) return null;
				continue;
			}
			const program = first.toLowerCase();
			if (stage > 0) {
				if (!FILTERS.has(program)) return null;
				if (program === "sed" && sedFiles(args) === null) return null;
				continue;
			}
			if (NEUTRAL.has(program)) {
				if (redirected.length > 0 || pipeline.length > 1) return null;
				continue;
			}
			if (SEARCHES.has(program)) {
				const rest = operands(program, args);
				if (rest.length === 0) return null;
				const named = args.some((a) => /^-(?:pattern|e)$/i.test(a))
					? rest
					: rest.slice(1);
				files.push(...named, ...redirected);
				search = true;
			} else if (program === "sed") {
				const named = sedFiles(args);
				if (!named || named.length + redirected.length === 0) return null;
				files.push(...named, ...redirected);
			} else if (PRINTERS.has(program)) {
				const named = [...operands(program, args), ...redirected];
				if (named.length === 0) return null;
				files.push(...named);
			} else return null;
			printing = true;
		}
	}
	return printing ? { files, search: search ? command.trim() : null } : null;
}

// ----------------------------------------------------------------------------------------------------------------- the rows

/** The single parts of a row, each as a row of its own: a row with several gets the part's number in its uuid. */
export function splitRow(row: unknown): unknown[] {
	const whole = object(row);
	if (!whole) return [];
	const message = object(whole.message);
	const content = message?.content;
	if (!message || !Array.isArray(content) || content.length < 2) return [whole];
	return content.map((part, index) => ({
		...whole,
		uuid: `${string(whole.uuid)}.${index}`,
		message: { ...message, content: [part] },
	}));
}

type Shape = Pick<MemoryRow, "kind" | "text" | "file" | "output" | "typed">;
const fileName = (value: unknown): string | undefined => {
	const file = string(value);
	return file !== "" && file.length <= FILE_MAX ? file : undefined;
};
const read = (text: string, file?: string): Shape | null =>
	text === "" && !file
		? null
		: { kind: "read", text, ...(file ? { file } : {}) };
const change = (file: unknown, text: string): Shape | null => {
	const name = fileName(file);
	return name && text !== "" ? { kind: "change", text, file: name } : null;
};

function command(line: string, output: string): Shape | null {
	const text = line.trim();
	if (text === "") return null;
	const only = printedFiles(text);
	if (only) {
		const [file, ...more] = only.files;
		return read(
			only.search ?? (more.length > 0 ? only.files.join("\n") : ""),
			fileName(file),
		);
	}
	return {
		kind: "command",
		text,
		...(output.trim() === "" ? {} : { output }),
	};
}

/** A web address without user, password, query and fragment; "" for anything else. */
const bareAddress = (value: unknown): string => {
	const parts = /^(https?:\/\/)(?:[^/?#\s]*@)?([^/?#\s]+)([^?#\s]*)/i.exec(
		string(value),
	);
	return parts ? `${parts[1]}${parts[2]}${parts[3]}` : "";
};

const labelled = (name: string, value: unknown): string =>
	string(value) === "" ? name : `${name}: ${string(value)}`;

const replaced = (input: Record_): string => {
	const before = input.old_string;
	const after = input.new_string;
	return typeof before === "string" && typeof after === "string"
		? `--- before\n${before}\n+++ after\n${after}`
		: "";
};

/**
 * The kinds of rows, parts, attachments and tools this file knows: `told` ones are taken apart here, of the others nothing is
 * sent. A kind that is on no list gives nothing, a tool that is on none its name. mod-memory-kinds.test.ts fails when Claude
 * Code's transcripts hold one that is not here.
 */
export const KINDS = {
	rows: {
		told: ["user", "assistant", "attachment"],
		nothing:
			"system summary progress queue-operation file-history-snapshot custom-title ai-title last-prompt mode permission-mode api-request api-request-shape api-request-route api-request-blob atis-latch tools-used".split(
				" ",
			),
	},
	parts: {
		told: ["text", "tool_use", "tool_result"],
		nothing: ["thinking", "redacted_thinking", "image", "document"],
	},
	attachments: {
		// a message typed while Claude was working
		told: ["queued_command"],
		nothing:
			"date file edited_text_file hook_success hook_additional_context compact_file_reference plan_mode todo_reminder plugin_note".split(
				" ",
			),
	},
	tools: {
		told: "Bash PowerShell Edit MultiEdit Write NotebookEdit Read NotebookRead LS Grep Glob WebFetch WebSearch".split(
			" ",
		),
		nothing:
			"Task Agent TaskCreate TaskUpdate TaskGet TaskList TaskOutput TaskStop TodoWrite BashOutput KillShell KillBash Monitor SendMessage Skill SlashCommand ToolSearch AskUserQuestion EnterPlanMode ExitPlanMode".split(
				" ",
			),
	},
} as const satisfies Record<
	string,
	{ told: readonly string[]; nothing: readonly string[] }
>;
const NOTHING_OF = new Set<string>(KINDS.tools.nothing);

function toolUse(part: Record_, output: string): Shape | null {
	const name = string(part.name);
	const input = object(part.input);
	if (!input) return null;
	switch (name) {
		case "Bash":
		case "PowerShell":
			return command(string(input.command), output);
		case "Edit":
			return change(input.file_path, replaced(input));
		case "MultiEdit":
			return change(
				input.file_path,
				list(input.edits)
					.map((edit) => replaced(object(edit) ?? {}))
					.filter(Boolean)
					.join("\n"),
			);
		case "Write": {
			const content = string(input.content);
			return change(input.file_path, content.trim() === "" ? "" : content);
		}
		case "NotebookEdit":
			return change(
				input.notebook_path,
				input.edit_mode === "delete"
					? "(cell deleted)"
					: string(input.new_source),
			);
		case "Read":
			return read("", fileName(input.file_path));
		case "NotebookRead":
			return read("", fileName(input.notebook_path));
		case "LS":
			return read("", fileName(input.path));
		case "Grep":
		case "Glob":
			return read(labelled(name, input.pattern), fileName(input.path));
		case "WebFetch":
			return read(labelled(name, bareAddress(input.url)));
		case "WebSearch":
			return read(labelled(name, input.query));
		default:
			// a server's tool, and one that is new: the name only
			return NOTHING_OF.has(name) || !/^[A-Za-z][\w.-]{0,199}$/.test(name)
				? null
				: read(name);
	}
}

function userShape(row: Record_, output: string): Shape | null {
	const origin = object(row.origin);
	if (
		row.isMeta ||
		row.isCompactSummary ||
		row.isVisibleInTranscriptOnly ||
		row.isSynthetic ||
		row.isApiErrorMessage ||
		(origin && origin.kind !== "human") ||
		row.promptSource === "system"
	)
		return null;
	const content = object(row.message)?.content;
	let raw = typeof content === "string" ? content : "";
	if (Array.isArray(content) && content.length === 1) {
		const part = object(content[0]);
		if (part?.type === "text") raw = string(part.text);
	}
	const shellMode = BASH_INPUT.exec(raw);
	if (shellMode) return command(shellMode[1] as string, output);
	const text = typedText(raw);
	return text === null ? null : message(text, row, origin);
}

/**
 * A message, marked as typed only where the transcript says so: `promptSource` typed or queued by a person, or, without one, an
 * origin that is a person. Never in a session a program drives (`entrypoint` sdk-…), and never because of what the text says.
 */
function message(text: string, row: Record_, origin: Record_ | null): Shape {
	const source = string(row.promptSource);
	const person = origin?.kind === "human";
	const typed =
		!string(row.entrypoint).startsWith("sdk") &&
		(source === "typed" || ((source === "queued" || source === "") && person));
	return { kind: "message", text, ...(typed ? { typed: true } : {}) };
}

// A message typed while Claude was working is kept as an attachment of this one type.
function queuedShape(row: Record_): Shape | null {
	const attachment = object(row.attachment);
	if (
		attachment?.type !== "queued_command" ||
		attachment.commandMode !== "prompt" ||
		attachment.isMeta ||
		(object(attachment.origin) && object(attachment.origin)?.kind !== "human")
	)
		return null;
	const text = typedText(
		typeof attachment.prompt === "string"
			? attachment.prompt
			: list(attachment.prompt)
					.map((part) => object(part))
					.map((part) => (part?.type === "text" ? string(part.text) : ""))
					.filter(Boolean)
					.join("\n"),
	);
	if (text === null) return null;
	// such an attachment may carry the source in itself instead of an origin
	return message(
		text,
		{ ...row, promptSource: attachment.promptSource ?? row.promptSource },
		object(attachment.origin),
	);
}

function assistantShape(row: Record_, output: string): Shape | null {
	const message = object(row.message);
	if (
		row.isMeta ||
		row.isApiErrorMessage ||
		!message ||
		message.model === "<synthetic>"
	)
		return null;
	const content = list(message.content);
	const part = content.length === 1 ? object(content[0]) : null;
	if (part?.type === "tool_use") return toolUse(part, output);
	const text = part?.type === "text" ? string(part.text).trim() : "";
	return text === "" ? null : { kind: "answer", text };
}

/**
 * One transcript row with at most one part (`splitRow`), as neod takes it, or null. A tool call, or a command typed with `!`,
 * may carry what it printed as `toolOutput`; a subagent's row may carry its `lane`.
 */
export function prepareRow(raw: unknown): MemoryRow | null {
	const row = object(raw);
	if (!row) return null;
	const uuid = string(row.uuid);
	const at = Date.parse(string(row.timestamp));
	if (!ROW_ID.test(uuid) || !Number.isSafeInteger(at) || at < 0) return null;
	const output = string(row.toolOutput);
	const shape =
		row.type === "user"
			? userShape(row, output)
			: row.type === "assistant"
				? assistantShape(row, output)
				: row.type === "attachment"
					? queuedShape(row)
					: null;
	if (!shape) return null;
	const lane = (
		string(row.lane) || (row.isSidechain ? string(row.agentId) || "agent" : "")
	).slice(0, LANE_MAX);
	return { uuid, at, ...shape, ...(lane ? { lane } : {}) };
}

/** What a row (one part of it) ran or used, for the rules about places. */
export function usedBy(raw: unknown): {
	/** A shell command, run by Claude or typed with `!`. */
	command?: string;
	tool?: string;
	pattern?: string;
} {
	const row = object(raw);
	const content = object(row?.message)?.content;
	const part =
		Array.isArray(content) && content.length === 1 ? object(content[0]) : null;
	if (row?.type === "assistant") {
		if (part?.type !== "tool_use") return {};
		const tool = string(part.name);
		const input = object(part.input);
		if (tool === "Bash" || tool === "PowerShell")
			return { command: string(input?.command).trim(), tool };
		return { tool, pattern: string(input?.pattern) };
	}
	if (row?.type !== "user") return {};
	const typed = BASH_INPUT.exec(
		typeof content === "string"
			? content
			: part?.type === "text"
				? string(part.text)
				: "",
	);
	return typed ? { command: (typed[1] as string).trim() } : {};
}

// ------------------------------------------------------------------------------------------------------------------ results

/** What the tool calls a row answers have printed. Pictures and what Claude Code added for the model are not part of it. */
export function resultsOf(raw: unknown): { id: string; output: string }[] {
	const row = object(raw);
	if (row?.type !== "user") return [];
	const results = list(object(row.message)?.content)
		.map((part) => object(part))
		.filter((part): part is Record_ => part?.type === "tool_result");
	const printed = results.length === 1 ? object(row.toolUseResult) : null;
	return results.map((part) => {
		let output = "";
		if (printed && typeof printed.stdout === "string") {
			if (!printed.isImage)
				output = [printed.stdout, string(printed.stderr)]
					.filter(Boolean)
					.join("\n");
		} else {
			output =
				typeof part.content === "string"
					? part.content
					: list(part.content)
							.map((piece) => object(piece))
							.map((piece) =>
								piece?.type === "text" ? string(piece.text) : "",
							)
							.filter(Boolean)
							.join("\n");
			output = output.replace(HIDDEN_REMINDER, "").trim();
		}
		return { id: string(part.tool_use_id), output };
	});
}

const HIDDEN_REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

/** What a command typed with `!` printed: the row after it, which names it as its parent. */
export function bashModeOutput(
	raw: unknown,
): { parent: string; output: string } | null {
	const row = object(raw);
	const content = object(row?.message)?.content;
	if (row?.type !== "user" || typeof content !== "string") return null;
	if (!/^\s*<bash-(?:stdout|stderr)>/.test(content)) return null;
	const output = ["stdout", "stderr"]
		.map(
			(name) =>
				new RegExp(`<bash-${name}>([\\s\\S]*?)</bash-${name}>`).exec(
					content,
				)?.[1] ?? "",
		)
		.filter(Boolean)
		.join("\n");
	return { parent: string(row.parentUuid), output };
}

// ------------------------------------------------------------------------------------------------------------------ cutting

const CUT_MARK = "\n[… left out …]\n";
const halfOfACharacter = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** The start and the end of a too long text, with a mark between; a character is never split. */
export function cutText(
	text: string,
	max = TEXT_MAX,
): { text: string; cut: boolean } {
	if (text.length <= max) return { text, cut: false };
	const keep = max - CUT_MARK.length;
	let head = Math.ceil(keep / 2);
	let tail = text.length - (keep - head);
	if (halfOfACharacter(text.charCodeAt(head - 1))) head--;
	if (halfOfACharacter(text.charCodeAt(tail - 1))) tail++;
	return { text: text.slice(0, head) + CUT_MARK + text.slice(tail), cut: true };
}

/** A row with its texts no longer than neod takes. Last step: after the secrets are out. */
export function cutRow(row: MemoryRow): MemoryRow {
	const text = cutText(row.text);
	const output = row.output === undefined ? null : cutText(row.output);
	if (!text.cut && !output?.cut) return row;
	return {
		...row,
		text: text.text,
		...(output ? { output: output.text } : {}),
		cut: true,
	};
}

// ------------------------------------------------------------------------------------------ names, titles, folders, addresses

const SPACING = /[\p{Cc}\p{Zl}\p{Zp}\p{Zs}]/gu;
const UNSEEN = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** One line of plain words: no slash, no control or invisible character. */
const plain = (text: string): string =>
	text
		.replace(/[/\\]/g, " ")
		.replace(SPACING, " ")
		.replace(UNSEEN, "")
		.replace(/ {2,}/g, " ")
		.trim();

/** At most `max` UTF-16 units, whole characters only. */
const shortened = (text: string, max: number): string =>
	(halfOfACharacter(text.charCodeAt(max - 1))
		? text.slice(0, max - 1)
		: text.slice(0, max)
	).trim();

/** A folder's, repository's or computer's name as neod takes it (`MemoryName`). */
export function plainName(name: string): string {
	const clean = shortened(plain(name), NAME_MAX);
	return clean === "" || [".", "..", "~"].includes(clean) ? "folder" : clean;
}

/** A session's title from its first message: the first line that says something, typed before pasted. */
export function titleOf(text: string): string {
	const typed = text.replace(
		/<pasted_content(?=[\s>])[\s\S]*?(?:<\/pasted_content(?=[\s>])[^<>]*>|$)/g,
		"\n",
	);
	const line = [typed, withoutPasteTags(text)]
		.flatMap((part) => part.split("\n"))
		.find((part) => plain(part) !== "");
	return shortened(plain(line ?? ""), TITLE_MAX);
}

const SCHEMES = new Set(["https", "http", "ssh", "git", "git+ssh", "ssh+git"]);
const HOST = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])$/;

/**
 * A repository's remote as `https://host[:port]/path`: no user, password, query or fragment, and the same repository for every
 * form of the remote. Null for a local path and anything else. The rules of `repositoryKey`, whose test compares the two.
 */
export function cleanRemote(remote: string): string | null {
	const text = remote.trim();
	if (text === "" || text.length > REMOTE_MAX) return null;
	if (/[\s\p{C}\\]/u.test(text) || /^file:/i.test(text)) return null;
	let authority: string;
	let path: string;
	const url = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(text);
	if (url) {
		if (!SCHEMES.has((url[1] as string).toLowerCase())) return null;
		authority = (url[2] as string).replace(/^.*@/, "");
		path = url[3] as string;
	} else {
		if (text.includes("://")) return null;
		const scp = /^(?:[^@/:]+@)?(\[[^\]/]*\]|[^/:@[\]]{2,}):([^?#]*)/.exec(text);
		if (!scp) return null;
		authority = scp[1] as string;
		path = scp[2] as string;
		if (/^[^/]*@/.test(path)) return null;
	}
	const parts = /^(\[[^\]]*\]|[^:[\]]*)(?::(\d{1,5}))?$/.exec(authority);
	if (!parts) return null;
	const host = (parts[1] as string).toLowerCase().replace(/\.$/, "");
	if (!HOST.test(host)) return null;
	const port =
		parts[2] === undefined || parts[2] === "22" || parts[2] === "443"
			? ""
			: `:${parts[2]}`;
	const segments = path.split("/").filter((segment) => segment !== "");
	const last = segments.pop();
	if (last === undefined) return null;
	const name = last.replace(/\.git$/i, "");
	if (name !== "") segments.push(name);
	if (segments.length === 0) return null;
	if (segments.some((segment) => segment === "." || segment === ".."))
		return null;
	return `https://${host}${port}/${segments.join("/")}`;
}

const DRIVE = /^[A-Za-z]:/;
const slashed = (path: string) =>
	DRIVE.test(path) ? path.replaceAll("\\", "/") : path;

/**
 * The ways the home folder may be written: as the environment has it, where its links lead, with and without `/private`
 * (macOS) and `/var` before `/home` (Fedora's atomic systems).
 */
export function homeVariants(home: string, real: string | null): string[] {
	const out = new Set<string>();
	for (const path of [home, real ?? ""]) {
		const clean = slashed(path).replace(/\/+$/, "");
		if (clean === "") continue;
		const bare = clean.startsWith("/private/")
			? clean.slice("/private".length)
			: clean;
		for (const variant of [bare, `/private${bare}`]) {
			if (DRIVE.test(clean)) out.add(clean);
			else out.add(variant);
		}
		if (bare.startsWith("/home/")) out.add(`/var${bare}`);
		if (bare.startsWith("/var/home/")) out.add(bare.slice("/var".length));
	}
	return [...out].sort((a, b) => b.length - a.length);
}

/** A path with `~` for the home folder. */
export function tildePath(path: string, homes: readonly string[]): string {
	const clean = slashed(path);
	// a Windows path is the same folder in any case
	const fold = (value: string) =>
		DRIVE.test(value) ? value.toLowerCase() : value;
	for (const home of homes) {
		if (fold(clean) === fold(home)) return "~";
		if (fold(clean).startsWith(`${fold(home)}/`))
			return `~${clean.slice(home.length)}`;
	}
	return path;
}

const SOMEONES_HOME =
	/^(?:\/home\/|\/Users\/|\/root|[A-Za-z]:[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/])/;
const INVISIBLE =
	/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;

/** A folder as neod may be told it (`MemoryFolder`), or nothing: one in another home folder is not sent. */
export function shownFolder(
	path: string,
	homes: readonly string[],
): string | undefined {
	const folder = tildePath(path, homes);
	if (folder === "" || folder.length > FOLDER_MAX) return undefined;
	if (INVISIBLE.test(folder)) return undefined;
	return SOMEONES_HOME.test(folder.trimStart().replace(/\/{2,}/g, "/"))
		? undefined
		: folder;
}
