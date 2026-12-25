// The clipboard content of a selection that holds pictures: formatted text with the pictures inside, and plain text with
// one line per picture. It is made from the copied Slate fragment, not from the editor's DOM, so that the line a picture
// names is exactly its line, and a mail or a document gets no editor buttons. Everything is set as text or as a checked
// address: nothing of the page is ever read as markup.
import { NOTE_COPY } from "@neo/shared";
import { isOwnFileUrl, LINK_SCHEMES } from "./embed";
import { alignOf, type Colour, colourOf } from "./text-style";

/** The colours of the light theme (ui/text.css): what is pasted elsewhere stands on white. */
const INK: Record<Colour, string> = {
	gray: "#5f5f5f",
	brown: "#7a4f32",
	orange: "#a84a00",
	yellow: "#7a5c00",
	green: "#156b3a",
	blue: "#1556b8",
	purple: "#6b32b8",
	red: "#b3202a",
};
const TINT: Record<Colour, string> = {
	gray: "rgba(120, 120, 120, 0.16)",
	brown: "rgba(150, 100, 65, 0.18)",
	orange: "rgba(247, 118, 30, 0.18)",
	yellow: "rgba(245, 200, 20, 0.24)",
	green: "rgba(45, 180, 100, 0.18)",
	blue: "rgba(60, 130, 255, 0.16)",
	purple: "rgba(140, 90, 240, 0.16)",
	red: "rgba(240, 70, 80, 0.16)",
};

const isStyled = (node: CopyNode): boolean =>
	colourOf(node.textColor) !== undefined ||
	colourOf(node.textBg) !== undefined ||
	alignOf(node.align) !== "left";

/** A colour or alignment of the page as a style. Only values of the fixed sets get there. */
function paint(element: Element, node: CopyNode) {
	const { style } = element as HTMLElement;
	const ink = colourOf(node.textColor);
	const tint = colourOf(node.textBg);
	if (ink) style.color = INK[ink];
	if (tint) style.backgroundColor = TINT[tint];
	const align = alignOf(node.align);
	if (align !== "left") style.textAlign = align;
}

/** The parts of a Slate node that are read here. */
export type CopyNode = {
	type?: string;
	text?: string;
	children?: CopyNode[];
	url?: string;
	name?: string;
	caption?: CopyNode[];
	indent?: number;
	listStyleType?: string;
	listStart?: number;
	checked?: boolean;
	[mark: string]: unknown;
};

/** A picture's bytes as they go on the clipboard. */
export type PictureBytes = { src?: string; bytes: number; name?: string };

const isPicture = (node: CopyNode): boolean =>
	node.type === "img" && isOwnFileUrl(node.url ?? "");

export const hasOwnPicture = (nodes: readonly CopyNode[]): boolean =>
	nodes.some((n) => isPicture(n) || hasOwnPicture(n.children ?? []));

const isDrawn = (node: CopyNode): boolean =>
	[
		"inline_equation",
		"equation",
		"tabs",
		"callout",
		"mention",
		"thing_card",
		"date",
	].includes(node.type ?? "") ||
	(node.type === "code_block" && node.lang === "mermaid");

/**
 * Whether the copy is made here and not from what the editor shows: there are own pictures, something whose drawing is
 * not its text (a formula, a diagram, tabs, a box), or colours and alignment, which another program does not get from
 * the editor's own markup.
 */
export const needsOwnCopy = (nodes: readonly CopyNode[]): boolean =>
	nodes.some(
		(n) =>
			isPicture(n) ||
			isDrawn(n) ||
			isStyled(n) ||
			needsOwnCopy(n.children ?? []),
	);

const rawText = (node: CopyNode): string =>
	node.text ?? (node.children ?? []).map(rawText).join("");

/** A formula in a line reads "$…$", as it is written in other programs. */
const plainText = (node: CopyNode): string =>
	node.type === "inline_equation"
		? `$${rawText(node)}$`
		: (node.text ?? (node.children ?? []).map(plainText).join(""));

/** A name inside `[Image: ...]`: one line, no square brackets. */
function label(name: string): string {
	const clean = name
		.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
		.replaceAll("[", "(")
		.replaceAll("]", ")")
		.trim();
	return `[Image: ${[...clean].slice(0, 200).join("") || "picture"}]`;
}

function link(href: string): string | null {
	try {
		const scheme = new URL(href).protocol.slice(0, -1);
		return (LINK_SCHEMES as readonly string[]).includes(scheme) ? href : null;
	} catch {
		return null;
	}
}

const isBlock = (node: CopyNode) =>
	node.text === undefined &&
	node.type !== "a" &&
	node.type !== "mention" &&
	node.type !== "inline_equation" &&
	node.type !== "date";

const MARKS: [string, string][] = [
	["bold", "strong"],
	["italic", "em"],
	["underline", "u"],
	["strikethrough", "s"],
	["code", "code"],
	["highlight", "mark"],
	["kbd", "kbd"],
	["subscript", "sub"],
	["superscript", "sup"],
];

export function buildCopy(
	fragment: readonly CopyNode[],
	/** Slate's own encoded fragment, so that pasting into a note works as it always did. */
	encoded: string,
	picture: (node: CopyNode & { url: string }) => PictureBytes | null,
): { html: string; text: string; tooMany: number; notLoaded: number } {
	// A document of its own: what is built here loads and runs nothing.
	const doc = document.implementation.createHTMLDocument("");
	const lines: string[] = [];
	let taken = 0;
	let size = 0;
	let tooMany = 0;
	let notLoaded = 0;

	const element = (tag: string, parent: Node, text?: string) => {
		const made = doc.createElement(tag);
		if (text !== undefined) made.textContent = text;
		parent.appendChild(made);
		return made;
	};

	const inline = (nodes: readonly CopyNode[], parent: Node) => {
		for (const node of nodes) {
			// Its name is all a mail or a document can have of it.
			if (node.type === "mention") {
				parent.appendChild(doc.createTextNode(plainText(node)));
				continue;
			}
			if (node.type === "inline_equation") {
				element("code", parent, plainText(node));
				continue;
			}
			if (node.text === undefined) {
				const href = node.type === "a" ? link(node.url ?? "") : null;
				const target = href ? element("a", parent) : parent;
				if (href) (target as Element).setAttribute("href", href);
				inline(node.children ?? [], target);
				continue;
			}
			let at = parent;
			for (const [mark, tag] of MARKS) if (node[mark]) at = element(tag, at);
			if (isStyled(node)) {
				const span = element("span", at);
				paint(span, node);
				at = span;
			}
			node.text.split("\n").forEach((part, i) => {
				if (i > 0) element("br", at);
				at.appendChild(doc.createTextNode(part));
			});
		}
	};

	const image = (node: CopyNode & { url: string }, parent: Node) => {
		const caption = (node.caption ?? []).map(plainText).join("");
		const found = picture(node);
		const name = caption || node.name || found?.name || "";
		const index = lines.length;
		lines.push(label(name));
		if (!found) notLoaded++;
		else if (
			!found.src ||
			taken >= NOTE_COPY.MAX_IMAGES ||
			size + found.bytes > NOTE_COPY.MAX_BYTES
		)
			tooMany++;
		else {
			taken++;
			size += found.bytes;
			const figure = element("figure", parent);
			const img = element("img", figure);
			img.setAttribute("src", found.src);
			img.setAttribute("alt", name);
			img.setAttribute("style", "max-width: 100%");
			img.setAttribute(NOTE_COPY.LINE_ATTRIBUTE, String(index));
			if (caption) element("figcaption", figure, caption);
			return;
		}
		element("p", parent, label(name));
	};

	/** The list a block with `listStyleType` belongs in; consecutive blocks share it, deeper indents nest. */
	let lists: { list: Element; indent: number; tag: string }[] = [];
	const listItem = (node: CopyNode, parent: Node) => {
		const indent = node.indent ?? 1;
		const tag = node.listStyleType === "decimal" ? "ol" : "ul";
		lists = lists.filter(
			(l) => l.indent < indent || (l.indent === indent && l.tag === tag),
		);
		let top = lists.at(-1);
		if (!top || top.indent < indent) {
			const list = element(tag, top?.list.lastElementChild ?? parent);
			if (tag === "ol" && node.listStart)
				list.setAttribute("start", String(node.listStart));
			top = { list, indent, tag };
			lists.push(top);
		}
		const item = element("li", top.list);
		if (node.listStyleType === "todo")
			item.appendChild(doc.createTextNode(node.checked ? "☑ " : "☐ "));
		return item;
	};

	/** What a block holds starts its own lists; the list around the block goes on after it. */
	const inside = (children: readonly CopyNode[], parent: Node) => {
		const around = lists;
		lists = [];
		for (const child of children) block(child, parent);
		lists = around;
	};

	const block = (node: CopyNode, into: Node) => {
		const children = node.children ?? [];
		// A list item stays in its list, whatever it is (a table is too much for one); anything else ends the list.
		const listed =
			Boolean(node.listStyleType) &&
			node.type !== "table" &&
			node.type !== "tr";
		if (!listed) lists = [];
		const parent = listed ? listItem(node, into) : into;
		if (isPicture(node)) {
			image(node as CopyNode & { url: string }, parent);
			return;
		}
		switch (node.type) {
			case "equation": {
				const tex = `$$${rawText(node)}$$`;
				element("code", element("p", parent), tex);
				lines.push(tex);
				return;
			}
			case "tab_title":
				element("strong", element("p", parent), rawText(node));
				lines.push(rawText(node));
				return;
			case "callout": {
				const kind = String(node.variant ?? "");
				if (!kind) break;
				const name = kind.charAt(0).toUpperCase() + kind.slice(1);
				const box = element("div", parent);
				element("b", element("p", box), name);
				lines.push(name);
				if (children.some(isBlock)) inside(children, box);
				else {
					inline(children, element("p", box));
					lines.push(...plainText(node).split("\n"));
				}
				return;
			}
			case "hr":
				element("hr", parent);
				lines.push("");
				return;
			case "file":
				element("p", parent, node.name ?? "file");
				lines.push(node.name ?? "file");
				return;
			case "img":
			case "media_embed": {
				const url = node.url ?? "";
				const href = link(url);
				const at = element("p", parent);
				const made = element(href ? "a" : "span", at, url);
				if (href) made.setAttribute("href", href);
				lines.push(url);
				return;
			}
			case "code_block": {
				const code = children.map(plainText).join("\n");
				element("code", element("pre", parent), code);
				lines.push(...code.split("\n"));
				return;
			}
			case "table": {
				const table = element("table", parent);
				table.setAttribute("border", "1");
				table.setAttribute("style", "border-collapse: collapse");
				const body = element("tbody", table);
				for (const row of children) block(row, body);
				return;
			}
			case "tr": {
				const row = element("tr", parent);
				const cells = hasOwnPicture(children) ? null : ([] as string[]);
				for (const cell of children) {
					const from = lines.length;
					const made = element(cell.type === "th" ? "th" : "td", row);
					inside(cell.children ?? [], made);
					// a row without pictures is one line, its cells apart by tabs
					if (cells) cells.push(lines.splice(from).join(" "));
				}
				if (cells) lines.push(cells.join("\t"));
				return;
			}
		}
		const tag = /^h[1-6]$|^blockquote$/.test(node.type ?? "")
			? (node.type as string)
			: children.some(isBlock)
				? "div"
				: "p";
		if (children.some(isBlock)) {
			inside(children, element(tag, parent));
			return;
		}
		const at = listed ? (parent as HTMLElement) : element(tag, parent);
		if (node.indent && !listed)
			at.setAttribute("style", `margin-left: ${Number(node.indent) * 24}px`);
		paint(at, node);
		inline(children, at);
		lines.push(...plainText(node).split("\n"));
	};

	const root = element("div", doc.body);
	root.setAttribute("data-slate-fragment", encoded);
	if (fragment.every((n) => !isBlock(n))) {
		inline(fragment, root);
		lines.push(...fragment.map(plainText).join("").split("\n"));
	} else for (const node of fragment) block(node, root);

	return {
		html: doc.body.innerHTML,
		text: lines.join("\n"),
		tooMany,
		notLoaded,
	};
}
