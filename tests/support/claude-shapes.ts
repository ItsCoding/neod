// A structure-only description of what Claude Code writes: key paths and JSON types, never a value. The one exception is a short
// enum-like value under a key of ENUM_KEYS (a record type, a status): it matches /^[A-Za-z0-9_-]{1,40}$/ and is printed as `=value`.
// Used by the real-Claude scenario (claude-team.real-claude.test.ts) to report the shapes of an agent-team run without a word of
// the conversation, a path, a name or a token in it.

export const ENUM_KEYS: ReadonlySet<string> = new Set([
	"type",
	"subtype",
	"status",
	"kind",
	"operation",
	"backendType",
	"agentType",
	"origin.kind",
	"promptSource",
	"isSidechain",
	"finished",
	"isFork",
]);

const ENUM_VALUE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_DEPTH = 8;
const MAX_KEYS = 200;

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function isEnumKey(path: string): boolean {
	if (ENUM_KEYS.has(path)) return true;
	const dot = path.lastIndexOf(".");
	if (dot >= 0 && ENUM_KEYS.has(path.slice(dot + 1))) return true;
	const parts = path.split(".");
	return parts.length >= 2 && ENUM_KEYS.has(parts.slice(-2).join("."));
}

export function shapeOf(
	value: unknown,
	prefix = "",
	into: Map<string, Set<string>> = new Map(),
	depth = 0,
): Map<string, Set<string>> {
	const add = (path: string, what: string) => {
		const set = into.get(path) ?? new Set<string>();
		set.add(what);
		if (into.size < 5_000 || into.has(path)) into.set(path, set);
	};
	const here = prefix === "" ? "$" : prefix;
	const type = typeOf(value);
	if (type === "array") {
		add(here, "array");
		if (depth >= MAX_DEPTH) return into;
		for (const element of (value as unknown[]).slice(0, 50))
			shapeOf(element, `${prefix}[]`, into, depth + 1);
		return into;
	}
	if (type === "object") {
		add(here, "object");
		if (depth >= MAX_DEPTH) return into;
		for (const [key, child] of Object.entries(
			value as Record<string, unknown>,
		).slice(0, MAX_KEYS)) {
			// a key that is data (a path, an id) and not a field name must not leak: only short plain names pass
			const name = /^[A-Za-z0-9_@.-]{1,40}$/.test(key) ? key : "<key>";
			shapeOf(
				child,
				prefix === "" ? name : `${prefix}.${name}`,
				into,
				depth + 1,
			);
		}
		return into;
	}
	add(here, type);
	if (
		(type === "string" || type === "boolean") &&
		isEnumKey(here) &&
		ENUM_VALUE.test(String(value))
	)
		add(here, `=${String(value)}`);
	return into;
}

function lines(label: string, shape: Map<string, Set<string>>): string[] {
	const out: string[] = [];
	for (const [path, set] of shape) {
		if (path === "$") continue;
		const types = [...set].filter((t) => !t.startsWith("=")).sort();
		const enums = [...set].filter((t) => t.startsWith("=")).sort();
		const text = `${label} ${path}: ${types.join("|")}${enums.length > 0 ? ` ${enums.join(" ")}` : ""}`;
		out.push(text.length > 280 ? `${text.slice(0, 277)}...` : text);
	}
	return out;
}

const XML_TAGS = ["teammate-message", "task-notification"];

/** `<teammate-message ...>` and `<task-notification>` wrappers in a text: tag, attribute names, child tag names (and the keys of a JSON body). */
function xmlShapes(text: string, out: Set<string>): void {
	for (const tag of XML_TAGS) {
		const open = new RegExp(`<${tag}([^>]*)>([\\s\\S]*?)</${tag}>`, "g");
		for (const match of text.matchAll(open)) {
			const attrs = [
				...new Set(
					[...(match[1] ?? "").matchAll(/([A-Za-z_:-]{1,40})=/g)].map(
						(m) => m[1] as string,
					),
				),
			].sort();
			const body = (match[2] ?? "").trim();
			const children = [
				...new Set(
					[...body.matchAll(/<([a-z][a-z0-9-]{0,40})>/g)].map(
						(m) => m[1] as string,
					),
				),
			].sort();
			let json = "";
			if (body.startsWith("{")) {
				try {
					const keys = [...shapeOf(JSON.parse(body))]
						.filter(([path]) => path !== "$")
						.map(([path, set]) => {
							const enums = [...set].filter((t) => t.startsWith("="));
							return `${path}${enums.length > 0 ? enums.join("") : ""}`;
						})
						.sort();
					json = ` json=${keys.join(",")}`;
				} catch {
					json = " json=broken";
				}
			}
			out.add(
				`xml:${tag} attrs=${attrs.join(",")} children=${children.join(",")}${json}`.slice(
					0,
					280,
				),
			);
		}
	}
}

function textsOf(record: Record<string, unknown>): string[] {
	const message = record.message as { content?: unknown } | undefined;
	const content = message?.content;
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content
		.map((block) =>
			block &&
			typeof block === "object" &&
			typeof (block as { text?: unknown }).text === "string"
				? (block as { text: string }).text
				: "",
		)
		.filter((t) => t !== "");
}

function jsonlShapes(label: string, text: string): string[] {
	const out = new Map<string, Map<string, Set<string>>>();
	const xml = new Set<string>();
	const toolNames = new Map<string, string>();
	const into = (group: string) => {
		let shape = out.get(group);
		if (!shape) {
			shape = new Map();
			out.set(group, shape);
		}
		return shape;
	};
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			into("broken-line").set("$", new Set(["string"]));
			continue;
		}
		if (!record || typeof record !== "object" || Array.isArray(record))
			continue;
		const rec = structuredClone(record) as Record<string, unknown>;
		const type =
			typeof rec.type === "string" && ENUM_VALUE.test(rec.type)
				? rec.type
				: "?";
		const sub =
			typeof rec.subtype === "string" && ENUM_VALUE.test(rec.subtype)
				? `/${rec.subtype}`
				: "";
		const content = (rec.message as { content?: unknown } | undefined)?.content;
		let resultOf: string | undefined;
		if (Array.isArray(content)) {
			for (const block of content as Record<string, unknown>[]) {
				if (!block || typeof block !== "object") continue;
				if (block.type === "tool_use" && typeof block.name === "string") {
					const name = ENUM_VALUE.test(block.name) ? block.name : "?";
					if (typeof block.id === "string") toolNames.set(block.id, name);
					shapeOf(block.input, "", into(`tool:${name}.input`));
					block.input = {};
				} else if (
					block.type === "tool_result" &&
					typeof block.tool_use_id === "string"
				) {
					resultOf = toolNames.get(block.tool_use_id) ?? "?";
					// the result's own content: its type only (a string, or blocks)
					if (typeof block.content !== "string") block.content = "(blocks)";
					else block.content = "";
				}
			}
		}
		if (rec.toolUseResult !== undefined) {
			shapeOf(rec.toolUseResult, "", into(`tool:${resultOf ?? "?"}.result`));
			rec.toolUseResult = {};
		}
		for (const t of textsOf(rec)) xmlShapes(t, xml);
		shapeOf(rec, "", into(`rec:${type}${sub}`));
	}
	const result: string[] = [];
	for (const [group, shape] of out)
		result.push(...lines(`${label} ${group}`, shape));
	for (const x of xml) result.push(`${label} ${x}`);
	return result;
}

export function shapeReport(
	files: { label: string; text: string; jsonl: boolean }[],
): string {
	const all: string[] = [];
	for (const file of files) {
		if (file.jsonl) {
			all.push(...jsonlShapes(file.label, file.text));
			continue;
		}
		try {
			const shape = shapeOf(JSON.parse(file.text));
			const rows = lines(file.label, shape);
			// a top-level array or scalar still says what it is
			all.push(
				...(rows.length > 0
					? rows
					: [`${file.label} $: ${[...(shape.get("$") ?? [])].join("|")}`]),
			);
		} catch {
			all.push(`${file.label} $: not-json`);
		}
	}
	return `${all.sort().join("\n")}\n`;
}
