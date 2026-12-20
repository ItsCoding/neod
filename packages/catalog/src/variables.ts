// The `$` variables of a compose file, as Compose reads them: `$X`, `${X}`, `${X:-default}`, `${X:?message}` and the forms
// without the colon; `$$` is a literal dollar. The content of a config is not read (neo doubles every `$` in it).

import { isPlaceholder } from "./placeholders.js";

export interface Reference {
	name: string;
	/** `:-`, `-`, `:?`, `?`, or null for `$X` and `${X}`. */
	op: string | null;
	arg: string;
}

/** The text comes from a catalog: how deep its defaults may nest, and how many variables one file may name. */
const MAX_DEPTH = 8;
const MAX_REFERENCES = 5000;

export class VariableLimit extends Error {}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** Linear in the length of `text` (times the depth): it runs on neo's main thread. */
function scan(text: string, out: Reference[], depth: number): void {
	const add = (reference: Reference) => {
		if (depth > MAX_DEPTH)
			throw new VariableLimit("its variables are nested too deeply");
		if (out.length >= MAX_REFERENCES)
			throw new VariableLimit("it has too many variables");
		out.push(reference);
	};
	for (let i = 0; i < text.length; i++) {
		if (text[i] !== "$") continue;
		if (text[i + 1] === "$") {
			i++;
			continue;
		}
		const braced = text[i + 1] === "{";
		const start = i + (braced ? 2 : 1);
		const name = NAME.exec(text.slice(start))?.[0];
		if (!name) continue;
		if (!braced) {
			add({ name, op: null, arg: "" });
			i = start + name.length - 1;
			continue;
		}
		// the matching brace, past the braces of nested variables
		let open = 1;
		let end = start + name.length;
		for (; end < text.length; end++) {
			if (text[end] === "$" && text[end + 1] === "{") open++;
			else if (text[end] === "}" && --open === 0) break;
		}
		// Never closed: Compose refuses the whole text, and looking again from the next `$` would be quadratic.
		if (open !== 0) return;
		const rest = text.slice(start + name.length, end);
		const op = /^(:?[-?])/.exec(rest)?.[1] ?? null;
		const arg = op ? rest.slice(op.length) : "";
		add({ name, op, arg });
		scan(arg, out, depth + 1);
		i = end;
	}
}

/** Every variable reference in `value` (a parsed compose file or a part of it), in order. Throws {@link VariableLimit}. */
export function referencesOf(value: unknown): Reference[] {
	const out: Reference[] = [];
	const walk = (node: unknown, depth: number): void => {
		if (typeof node === "string") scan(node, out, 1);
		else if (depth > 64) return;
		else if (Array.isArray(node))
			for (const item of node) walk(item, depth + 1);
		else if (node !== null && typeof node === "object")
			for (const item of Object.values(node)) walk(item, depth + 1);
	};
	walk(value, 0);
	return out;
}

/** What a reference to a variable whose default is a placeholder becomes: no default, and the variable is needed. */
export const NEEDED = ":?needed";

const NAME_AT = /[A-Za-z_][A-Za-z0-9_]*/y;

/** `text` with each `${NAME:-placeholder}` as `${NAME:?needed}`. Linear like {@link scan}; an unclosed brace leaves the rest alone. */
function askPlaceholders(text: string, depth: number): string {
	if (!text.includes("${")) return text;
	let out = "";
	let from = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] !== "$") continue;
		if (text[i + 1] === "$") {
			i++;
			continue;
		}
		if (text[i + 1] !== "{") continue;
		const start = i + 2;
		NAME_AT.lastIndex = start;
		const name = NAME_AT.exec(text)?.[0];
		if (!name) continue;
		let open = 1;
		let end = start + name.length;
		for (; end < text.length; end++) {
			if (text[end] === "$" && text[end + 1] === "{") open++;
			else if (text[end] === "}" && --open === 0) break;
		}
		if (open !== 0) break;
		const rest = text.slice(start + name.length, end);
		const op = /^(:?[-?])/.exec(rest)?.[1] ?? null;
		if (op === ":-" || op === "-") {
			const arg = rest.slice(op.length);
			const next = isPlaceholder(arg)
				? NEEDED
				: depth < MAX_DEPTH
					? `${op}${askPlaceholders(arg, depth + 1)}`
					: rest;
			if (next !== rest) {
				out += `${text.slice(from, start + name.length)}${next}`;
				from = end;
			}
		}
		i = end;
	}
	return out + text.slice(from);
}

/** `value` (a parsed compose file or a part of it) with every placeholder default of a variable taken out: the variable is asked for. */
export function askPlaceholderDefaults<T>(value: T): T {
	const walk = (node: unknown, depth: number): unknown => {
		if (typeof node === "string") return askPlaceholders(node, 1);
		if (depth > 64) return node;
		if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
		if (node !== null && typeof node === "object")
			return Object.fromEntries(
				Object.entries(node).map(([k, v]) => [k, walk(v, depth + 1)]),
			);
		return node;
	};
	return walk(value, 0) as T;
}
