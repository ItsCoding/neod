// The text of a note as the Assistant reads and writes it: plain text with a little Markdown. The page itself is a Slate
// document (Plate's JSON in a Yjs shared type); these two functions convert between the two, and nothing else here knows
// about Slate. Writing keeps to blocks the editor has (paragraph, headings, lists, task list, quote, rule); reading turns any
// block into one or more lines, so a page with tables, files or columns still reads.

import { MEMORY_PARAGRAPH_ELEMENT } from "@neo/shared";

type Json = Record<string, unknown>;

const isJson = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const leaf = (text: string): Json => ({ text });

const block = (type: string, text: string, extra: Json = {}): Json => ({
	type,
	...extra,
	children: [leaf(text)],
});

/** The most list nesting a line may ask for. */
const MAX_INDENT = 6;

/**
 * Slate blocks for text with a little Markdown: `#` to `######` headings, `-`/`*` bullets (indented by two spaces per level),
 * `1.` numbered items, `- [ ]` and `- [x]` tasks, `>` quotes and `---` rules; every other non-blank line is a paragraph.
 * Blank lines separate nothing (the editor spaces its blocks itself) and are dropped.
 */
export function slateBlocksOf(text: string): Json[] {
	const blocks: Json[] = [];
	for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
		const line = raw.trimEnd();
		if (line.trim() === "") continue;
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			blocks.push(block(`h${heading[1]?.length}`, heading[2] ?? ""));
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			blocks.push(block("hr", ""));
			continue;
		}
		const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
		if (task) {
			blocks.push(
				block("p", task[3] ?? "", {
					indent: indentOf(task[1]),
					listStyleType: "todo",
					checked: task[2] !== " ",
				}),
			);
			continue;
		}
		const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
		if (bullet) {
			blocks.push(
				block("p", bullet[2] ?? "", {
					indent: indentOf(bullet[1]),
					listStyleType: "disc",
				}),
			);
			continue;
		}
		const numbered = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
		if (numbered) {
			blocks.push(
				block("p", numbered[2] ?? "", {
					indent: indentOf(numbered[1]),
					listStyleType: "decimal",
				}),
			);
			continue;
		}
		const quote = /^>\s?(.*)$/.exec(line);
		if (quote) {
			blocks.push(block("blockquote", quote[1] ?? ""));
			continue;
		}
		blocks.push(block("p", line));
	}
	return blocks;
}

const indentOf = (spaces: string | undefined): number =>
	Math.min(
		1 + Math.floor((spaces ?? "").replace(/\t/g, "  ").length / 2),
		MAX_INDENT,
	);

/** Elements that sit inside a line of text. */
const INLINE = new Set(["a", "mention", "date", "inline_equation", "link"]);
const MAX_DEPTH = 24;

/** The text of a node and everything below it, without any line breaks of its own besides the ones the nodes carry. */
function textOf(node: unknown, depth = 0): string {
	if (!isJson(node) || depth > MAX_DEPTH) return "";
	if (typeof node.text === "string") return node.text;
	if (!Array.isArray(node.children)) return "";
	return node.children.map((child) => textOf(child, depth + 1)).join("");
}

const isBlock = (node: unknown): node is Json =>
	isJson(node) &&
	typeof node.type === "string" &&
	!INLINE.has(node.type) &&
	Array.isArray(node.children);

function linesOf(node: unknown, out: string[], depth: number): void {
	if (!isJson(node) || depth > MAX_DEPTH) return;
	if (typeof node.text === "string") {
		if (node.text !== "") out.push(node.text);
		return;
	}
	const type = typeof node.type === "string" ? node.type : "";
	// Where a paragraph of Memory stands: its text is not in the note, and the reference says nothing.
	if (type === MEMORY_PARAGRAPH_ELEMENT) return;
	const children = Array.isArray(node.children) ? node.children : [];
	const heading = /^h([1-6])$/.exec(type);
	if (heading) {
		out.push(`${"#".repeat(Number(heading[1]))} ${textOf(node)}`);
		return;
	}
	if (type === "hr") {
		out.push("---");
		return;
	}
	if (type === "blockquote") {
		out.push(`> ${textOf(node)}`);
		return;
	}
	if (type === "code_block") {
		out.push("```", ...children.map((line) => textOf(line)), "```");
		return;
	}
	if (type === "table") {
		for (const row of children)
			if (isJson(row) && Array.isArray(row.children))
				out.push(row.children.map((cell) => textOf(cell)).join(" | "));
		return;
	}
	if (children.some(isBlock)) {
		for (const child of children) linesOf(child, out, depth + 1);
		return;
	}
	const text = textOf(node);
	const style =
		typeof node.listStyleType === "string" ? node.listStyleType : "";
	if (style !== "") {
		const level = typeof node.indent === "number" ? node.indent : 1;
		const pad = "  ".repeat(Math.max(0, Math.min(level, MAX_INDENT) - 1));
		const mark =
			style === "todo"
				? `- [${node.checked === true ? "x" : " "}]`
				: style === "decimal"
					? "1."
					: "-";
		out.push(`${pad}${mark} ${text}`);
		return;
	}
	// A file, picture or embed has no text of its own: say that something is there.
	if (text === "" && type !== "" && type !== "p") {
		const name = typeof node.name === "string" ? `: ${node.name}` : "";
		out.push(`[${type}${name}]`);
		return;
	}
	out.push(text);
}

/** The Markdown-ish text of a page (the Slate nodes), cut to `maxChars`; `cut` says whether it was. */
export function textOfSlate(
	nodes: unknown,
	maxChars: number,
): { text: string; cut: boolean } {
	const out: string[] = [];
	if (Array.isArray(nodes)) for (const node of nodes) linesOf(node, out, 0);
	const text = out.join("\n");
	return text.length > maxChars
		? { text: text.slice(0, maxChars), cut: true }
		: { text, cut: false };
}
