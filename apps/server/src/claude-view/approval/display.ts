import { dangerFlags, unknownFields } from "./fields.js";
import type { HookRequest } from "./request.js";

// What a card shows of a request. Everything here is plain text for a `<pre>`: no Markdown, no HTML. The one rule that matters
//: what the owner reads must be what Claude Code runs, so no character is ever removed or folded. Invisible and
// direction-changing characters are replaced by a visible `⟨U+XXXX⟩` marker (never silently dropped), and a text that is too
// long to show whole is not shown at all (the dialog in the terminal handles it).

export interface Shown {
	text: string;
	/** How many characters were replaced by a marker. */
	hidden: number;
	/** Any character above U+007E (a look-alike letter in a command, say). */
	nonAscii: boolean;
}

export const DISPLAY_LIMITS = {
	/** A command or a file text, in characters of the raw text. */
	text: 65_536,
	/** The JSON of a generic input or an MCP input. */
	json: 32_768,
	/** The JSON of one whole display, in bytes. */
	bytes: 120_000,
} as const;

const FIELD_LIMITS = {
	question: 2_000,
	label: 500,
	optionDescription: 2_000,
	header: 200,
	questions: 8,
	options: 12,
	fields: 32,
	fieldName: 64,
	enumOptions: 50,
	enumOption: 200,
	fieldText: 500,
	description: 2_000,
} as const;

// What is made visible: control, format, line and paragraph separator characters, every default-ignorable code point (variation
// selectors, tag characters, Hangul and Braille fillers, ...) and lone surrogates. A line feed and a tab are text; U+FE0E and
// U+FE0F stay because every emoji carries one.
const HIDDEN_CLASS =
	/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;

function isHidden(c: number): boolean {
	if (c >= 0x20 && c < 0x7f) return false;
	if (c === 0x0a || c === 0x09 || c === 0xfe0e || c === 0xfe0f) return false;
	// the brackets of the marker itself: a command that holds the text "⟨U+202E⟩" must not look like one that holds U+202E
	if (c === 0x27e8 || c === 0x27e9) return true;
	if (c >= 0xd800 && c <= 0xdfff) return true; // a lone surrogate (a pair is read as one code point by the caller)
	return HIDDEN_CLASS.test(String.fromCodePoint(c));
}

const marker = (c: number) =>
	`⟨U+${c.toString(16).toUpperCase().padStart(4, "0")}⟩`;

/** The raw text with every hidden character made visible; `null` when it is longer than `max` (never cut, never shown half). */
export function shown(
	raw: string,
	max: number = DISPLAY_LIMITS.text,
): Shown | null {
	if (raw.length > max) return null;
	let text = "";
	let hidden = 0;
	let nonAscii = false;
	for (let i = 0; i < raw.length; i++) {
		let c = raw.charCodeAt(i);
		// a surrogate pair is one character; a lone one stays a lone code unit and is marked
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = raw.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				c = (c - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
				i += 1;
			}
		}
		if (c === 0x0d && raw.charCodeAt(i + 1) === 0x0a) continue; // CRLF is one line break
		if (c > 0x7e) nonAscii = true;
		if (isHidden(c)) {
			text += marker(c);
			hidden += 1;
		} else text += String.fromCodePoint(c);
	}
	return { text, hidden, nonAscii };
}

export type ApprovalKind = "tool" | "question" | "plan" | "form";

export interface FormField {
	name: string;
	title?: Shown;
	description?: Shown;
	type: "string" | "number" | "integer" | "boolean" | "enum";
	required: boolean;
	options?: string[];
	min?: number;
	max?: number;
	maxLength?: number;
}

type DisplayVariant =
	| {
			type: "bash";
			command: Shown;
			description?: Shown;
			background: boolean;
			timeoutMs?: number;
	  }
	| {
			type: "edit";
			path: Shown;
			oldText: Shown;
			newText: Shown;
			replaceAll: boolean;
	  }
	| { type: "write"; path: Shown; content: Shown }
	| { type: "fetch"; url: Shown; host: string | null; prompt?: Shown }
	| { type: "mcp"; server: string; tool: string; input: Shown }
	| { type: "generic"; tool: string; path?: Shown; input: Shown }
	| {
			type: "question";
			questions: {
				question: string;
				shownQuestion: Shown;
				header: Shown;
				multiSelect: boolean;
				options: { label: string; shownLabel: Shown; description: Shown }[];
			}[];
	  }
	| { type: "plan"; plan: string; planFilePath?: Shown }
	| { type: "form"; server: string; message: Shown; fields: FormField[] };

/**
 * What every tool card also carries: `flags` are warnings of their own (a setting that widens what runs is on), `extra` is every
 * field of the tool's input that the card does not show in a known form, as JSON, verbatim and with hidden characters marked.
 */
export interface DisplayExtras {
	extra?: Shown;
	flags?: string[];
}

export type ApprovalDisplay = DisplayVariant & DisplayExtras;

export type DisplayFailure =
	"too-large" | "url-elicitation" | "unsupported-form" | "malformed";

export type DisplayResult =
	| { ok: true; kind: ApprovalKind; display: ApprovalDisplay }
	| { ok: false; reason: DisplayFailure };

const fail = (reason: DisplayFailure): DisplayResult => ({ ok: false, reason });

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Thrown inside the builders and turned into a failed result by `displayOf`. */
class Refused extends Error {
	constructor(readonly reason: DisplayFailure) {
		super(reason);
	}
}

const need = (text: string, max?: number): Shown => {
	const result = shown(text, max);
	if (!result) throw new Refused("too-large");
	return result;
};

const str = (value: unknown): string => {
	if (typeof value !== "string") throw new Refused("malformed");
	return value;
};

const CUT = "\u2026(cut)";

/** A text of Claude's own words or a title: cut to `max` characters (it is not what runs) with a visible mark, then made visible. */
const loose = (value: unknown, max: number): Shown | undefined => {
	if (typeof value !== "string") return undefined;
	const result = shown(value.slice(0, max));
	if (!result) return undefined;
	return value.length > max ? { ...result, text: result.text + CUT } : result;
};

function hostOf(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
			return null;
		return parsed.hostname.toLowerCase() || null;
	} catch {
		return null;
	}
}

function questionDisplay(input: Record<string, unknown>): ApprovalDisplay {
	const list = input.questions;
	if (
		!Array.isArray(list) ||
		list.length < 1 ||
		list.length > FIELD_LIMITS.questions
	)
		throw new Refused("malformed");
	const seen = new Set<string>();
	const questions = list.map((entry) => {
		if (!isRecord(entry)) throw new Refused("malformed");
		const question = str(entry.question);
		if (question.length > FIELD_LIMITS.question) throw new Refused("too-large");
		if (seen.has(question)) throw new Refused("malformed");
		seen.add(question);
		if (!Array.isArray(entry.options) || entry.options.length < 1)
			throw new Refused("malformed");
		if (entry.options.length > FIELD_LIMITS.options)
			throw new Refused("too-large");
		const options = entry.options.map((option) => {
			if (!isRecord(option)) throw new Refused("malformed");
			const label = str(option.label);
			if (label.length === 0) throw new Refused("malformed");
			if (label.length > FIELD_LIMITS.label) throw new Refused("too-large");
			return {
				label,
				shownLabel: need(label),
				description:
					loose(option.description, FIELD_LIMITS.optionDescription) ?? need(""),
			};
		});
		return {
			question,
			shownQuestion: need(question),
			header: loose(entry.header, FIELD_LIMITS.header) ?? need(""),
			multiSelect: entry.multiSelect === true,
			options,
		};
	});
	return { type: "question", questions };
}

function numberOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

/** `undefined`: the property has no enum; `null`: it has one that neo cannot offer whole (never a free text field instead). */
function enumOptions(
	property: Record<string, unknown>,
): string[] | null | undefined {
	if (property.enum === undefined && property.oneOf === undefined)
		return undefined;
	const list = Array.isArray(property.enum)
		? property.enum
		: Array.isArray(property.oneOf)
			? property.oneOf.map((entry) =>
					isRecord(entry) ? entry.const : undefined,
				)
			: null;
	if (!list || list.length === 0 || list.length > FIELD_LIMITS.enumOptions)
		return null;
	const options: string[] = [];
	for (const option of list) {
		if (
			typeof option !== "string" ||
			option.length > FIELD_LIMITS.enumOption ||
			(shown(option)?.hidden ?? 1) > 0
		)
			return null;
		options.push(option);
	}
	return options;
}

function formDisplay(request: HookRequest): ApprovalDisplay {
	const schema = request.schema;
	const properties = schema?.properties;
	if (!schema || !isRecord(properties)) throw new Refused("unsupported-form");
	const names = Object.keys(properties);
	if (names.length > FIELD_LIMITS.fields) throw new Refused("unsupported-form");
	const required = new Set(
		Array.isArray(schema.required)
			? schema.required.filter((n): n is string => typeof n === "string")
			: [],
	);
	const fields = names.map((name): FormField => {
		const property = properties[name];
		if (
			!isRecord(property) ||
			name.length === 0 ||
			name.length > FIELD_LIMITS.fieldName ||
			(shown(name)?.hidden ?? 1) > 0
		)
			throw new Refused("unsupported-form");
		const field: Partial<FormField> = { name };
		const title = loose(property.title, FIELD_LIMITS.fieldText);
		const description = loose(property.description, FIELD_LIMITS.fieldText);
		if (title) field.title = title;
		if (description) field.description = description;
		const options = enumOptions(property);
		if (options === null) throw new Refused("unsupported-form");
		if (options) {
			field.type = "enum";
			field.options = options;
		} else if (
			property.type === "string" ||
			property.type === "number" ||
			property.type === "integer" ||
			property.type === "boolean"
		) {
			field.type = property.type;
			if (property.type === "number" || property.type === "integer") {
				const min = numberOf(property.minimum);
				const max = numberOf(property.maximum);
				if (min !== undefined) field.min = min;
				if (max !== undefined) field.max = max;
			}
			if (property.type === "string") {
				const maxLength = numberOf(property.maxLength);
				if (maxLength !== undefined) field.maxLength = maxLength;
			}
		} else throw new Refused("unsupported-form");
		field.required = required.has(name);
		return field as FormField;
	});
	return {
		type: "form",
		server: request.mcp ?? "unknown",
		message: need(request.message ?? "", FIELD_LIMITS.description),
		fields,
	};
}

function toolDisplay(request: HookRequest, tool: string): ApprovalDisplay {
	const input = request.input;
	if (tool === "Bash") {
		const display: ApprovalDisplay = {
			type: "bash",
			command: need(str(input.command)),
			background: input.run_in_background === true,
		};
		const description = loose(input.description, FIELD_LIMITS.description);
		if (description) display.description = description;
		const timeout = numberOf(input.timeout);
		if (timeout !== undefined) display.timeoutMs = timeout;
		return display;
	}
	if (tool === "Edit")
		return {
			type: "edit",
			path: need(str(input.file_path)),
			oldText: need(str(input.old_string)),
			newText: need(str(input.new_string)),
			replaceAll: input.replace_all === true,
		};
	if (tool === "Write")
		return {
			type: "write",
			path: need(str(input.file_path)),
			content: need(str(input.content)),
		};
	if (tool === "WebFetch") {
		const url = str(input.url);
		const display: ApprovalDisplay = {
			type: "fetch",
			url: need(url, FIELD_LIMITS.description),
			host: hostOf(url),
		};
		// the prompt is part of what runs: shown whole or not at all
		if (typeof input.prompt === "string")
			display.prompt = need(input.prompt, FIELD_LIMITS.description);
		return display;
	}
	const json = need(JSON.stringify(input, null, 2), DISPLAY_LIMITS.json);
	if (tool.startsWith("mcp__")) {
		const [, server = "", ...rest] = tool.split("__");
		return { type: "mcp", server, tool: rest.join("__"), input: json };
	}
	const path = [input.file_path, input.path, input.notebook_path].find(
		(value) => typeof value === "string",
	);
	const display: ApprovalDisplay = { type: "generic", tool, input: json };
	if (typeof path === "string") display.path = need(path);
	return display;
}

function build(request: HookRequest): {
	kind: ApprovalKind;
	display: ApprovalDisplay;
} {
	if (request.event === "Elicitation") {
		if (request.elicitation === "url") throw new Refused("url-elicitation");
		return { kind: "form", display: formDisplay(request) };
	}
	const tool = request.tool;
	if (tool === undefined) throw new Refused("malformed");
	if (tool === "AskUserQuestion")
		return { kind: "question", display: questionDisplay(request.input) };
	if (tool === "ExitPlanMode") {
		const plan = need(str(request.input.plan));
		const display: ApprovalDisplay = { type: "plan", plan: plan.text };
		if (typeof request.input.planFilePath === "string")
			display.planFilePath = need(
				request.input.planFilePath,
				FIELD_LIMITS.description,
			);
		return { kind: "plan", display };
	}
	return { kind: "tool", display: toolDisplay(request, tool) };
}

/** Warnings and the verbatim rest of the input, added to every display of a tool call (a form has no tool input). */
function withExtras(
	request: HookRequest,
	built: { kind: ApprovalKind; display: DisplayVariant },
): { kind: ApprovalKind; display: ApprovalDisplay } {
	if (built.kind === "form") return built;
	const display: ApprovalDisplay = { ...built.display };
	const flags = dangerFlags(request.input).map(
		(flag) =>
			flag.line ??
			`Dangerous setting "${need(flag.name, FIELD_LIMITS.fieldName).text}" is on`,
	);
	if (flags.length > 0) display.flags = flags;
	// a generic or MCP card already holds the whole input as JSON
	if (display.type !== "generic" && display.type !== "mcp") {
		const rest = unknownFields(request.tool, request.input);
		if (Object.keys(rest).length > 0)
			display.extra = need(JSON.stringify(rest, null, 2), DISPLAY_LIMITS.json);
	}
	return { kind: built.kind, display };
}

export function displayOf(request: HookRequest): DisplayResult {
	try {
		const { kind, display } = withExtras(request, build(request));
		if (Buffer.byteLength(JSON.stringify(display)) > DISPLAY_LIMITS.bytes)
			return fail("too-large");
		return { ok: true, kind, display };
	} catch (error) {
		if (error instanceof Refused) return fail(error.reason);
		throw error;
	}
}
