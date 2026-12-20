// Which fields of a tool's input neo knows: a card shows the fields it knows in its own form and every
// other field verbatim, a flag that widens what runs gets a warning of its own, and an unknown field makes the request at least
// critical. The list is by tool, and a field of a known name with a value of an unexpected type counts as unknown too.

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isString = (v: unknown) => typeof v === "string";
const isBool = (v: unknown) => typeof v === "boolean";
const isNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const any = () => true;

type Check = (value: unknown) => boolean;

/** The known fields of the tools neo shows. A tool that is not here has no list (its class is already critical). */
const KNOWN: Record<string, Record<string, Check>> = {
	Bash: {
		command: isString,
		description: isString,
		run_in_background: isBool,
		timeout: isNumber,
	},
	Edit: {
		file_path: isString,
		old_string: isString,
		new_string: isString,
		replace_all: isBool,
	},
	Write: { file_path: isString, content: isString },
	WebFetch: { url: isString, prompt: isString },
	ExitPlanMode: { plan: isString, planFilePath: isString },
	AskUserQuestion: { questions: Array.isArray },
	// tools whose whole input is on the card as JSON; an unknown field still raises the class
	Read: { file_path: any, offset: any, limit: any, pages: any },
	Grep: {
		pattern: any,
		path: any,
		glob: any,
		output_mode: any,
		type: any,
		head_limit: any,
		offset: any,
		multiline: any,
		context: any,
		"-B": any,
		"-A": any,
		"-C": any,
		"-n": any,
		"-i": any,
	},
	Glob: { pattern: any, path: any },
	LS: { path: any, ignore: any },
	NotebookRead: { notebook_path: any, cell_id: any },
	WebSearch: { query: any, allowed_domains: any, blocked_domains: any },
	TodoWrite: { todos: any },
	MultiEdit: { file_path: any, edits: any },
	NotebookEdit: {
		notebook_path: any,
		cell_id: any,
		new_source: any,
		cell_type: any,
		edit_mode: any,
	},
};

const QUESTION_KEYS: Record<string, Check> = {
	question: isString,
	header: isString,
	options: Array.isArray,
	multiSelect: isBool,
};
const OPTION_KEYS: Record<string, Check> = {
	label: isString,
	description: isString,
};
const knows = (known: Record<string, Check>, key: string, value: unknown) =>
	Object.hasOwn(known, key) && known[key]?.(value) === true;

/** Fields of a tool call that Claude Code itself names as widening what runs (2.1.352 binary), with the line the card shows. */
const NAMED_FLAGS: Record<string, string> = {
	dangerouslydisablesandbox: "Runs outside the sandbox",
	wantsunfiltered: "Network filter off",
};

/**
 * Every field of `input` that the tool's card does not show in a known form, with its value as it came (nested fields of a question
 * are named by their path). Empty for a tool without a list.
 */
export function unknownFields(
	tool: string | undefined,
	input: Record<string, unknown>,
): Record<string, unknown> {
	const known =
		tool !== undefined && Object.hasOwn(KNOWN, tool) ? KNOWN[tool] : undefined;
	if (!known) return {};
	// no prototype: an own `__proto__` key of the input is an ordinary field here, not a way to hide the others
	const extra: Record<string, unknown> = Object.create(null);
	for (const [key, value] of Object.entries(input)) {
		const check = Object.hasOwn(known, key) ? known[key] : undefined;
		if (!check?.(value)) extra[key] = value;
	}
	if (tool === "AskUserQuestion" && Array.isArray(input.questions)) {
		input.questions.forEach((question, qi) => {
			if (!isRecord(question)) return;
			for (const [key, value] of Object.entries(question))
				if (!knows(QUESTION_KEYS, key, value))
					extra[`questions[${qi}].${key}`] = value;
			if (!Array.isArray(question.options)) return;
			question.options.forEach((option, oi) => {
				if (!isRecord(option)) return;
				for (const [key, value] of Object.entries(option))
					if (!knows(OPTION_KEYS, key, value))
						extra[`questions[${qi}].options[${oi}].${key}`] = value;
			});
		});
	}
	return extra;
}

/**
 * The flags of a call that widen what runs and are on: the two Claude Code names, and any field whose name starts with
 * `dangerous` unless its value is `false`. `line` is the card's text for a flag Claude Code names; any other gets its line from the card, with the name made visible.
 */
export function dangerFlags(
	input: Record<string, unknown>,
): { name: string; line?: string }[] {
	const flags: { name: string; line?: string }[] = [];
	for (const [name, value] of Object.entries(input)) {
		if (value === false || value === undefined || value === null) continue;
		const lower = name.toLowerCase();
		const named = Object.hasOwn(NAMED_FLAGS, lower)
			? NAMED_FLAGS[lower]
			: undefined;
		if (named) flags.push({ name, line: named });
		else if (lower.startsWith("dangerous")) flags.push({ name });
	}
	return flags;
}
