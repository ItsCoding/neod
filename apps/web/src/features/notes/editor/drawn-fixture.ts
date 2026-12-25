// A page with every drawn thing in every place it can sit, for the tests of going back to an older neod, of two devices
// and of the readers. This is the stored form: nothing here is made by the editor of today.
import * as Y from "yjs";

export type Node = {
	type?: string;
	text?: string;
	children?: Node[];
	[key: string]: unknown;
};

export const t = (text: string): Node => ({ text });
export const el = (
	type: string,
	children: Node[],
	more: object = {},
): Node => ({ type, ...more, children });
export const p = (...children: Node[]): Node => el("p", children);

/** A formula on its own line. Its source is its text: everything that reads a page reads it. */
export const formula = (tex: string, more: object = {}): Node =>
	el("equation", [t(tex)], { neoVoid: true, ...more });
/** A formula inside a line. */
export const inlineFormula = (tex: string): Node =>
	el("inline_equation", [t(tex)], { neoInline: true, neoVoid: true });
export const line = (name: string): Node =>
	p(t(`${name} before `), inlineFormula(`x_{${name}}`), t(` ${name} after`));

export const box = (variant: string, text: string, more: object = {}): Node =>
	el("callout", [t(text)], { variant, ...more });

/** A diagram is a code block in the language "mermaid". */
export const diagram = (...lines: string[]): Node =>
	el(
		"code_block",
		lines.map((text) => el("code_line", [t(text)])),
		{ lang: "mermaid" },
	);

export const tab = (title: string, ...blocks: Node[]): Node =>
	el("tab", [el("tab_title", [t(title)], { neoVoid: true }), ...blocks]);
export const tabs = (...list: Node[]): Node => el("tabs", list);

export const DRAWN_PAGE: Node[] = [
	box("note", "a note box"),
	box("tip", "a tip box"),
	box("warning", "a warning box", { folded: true }),
	box("danger", "a danger box"),
	box("success", "a success box"),
	el("callout", [t("a callout of today")], { icon: "🔥" }),
	line("paragraph"),
	p(inlineFormula("alone")),
	formula("T = \\frac{a}{b}"),
	diagram("flowchart TD", "  A[neo-host] --> B"),
	tabs(
		tab(
			"build-vm",
			line("first tab"),
			formula("in_{tab}"),
			diagram("pie", '  "a" : 1'),
			box("tip", "a box in a tab"),
		),
		tab("mail-vm", p(t("second tab"))),
	),
	el("column_group", [
		el("column", [line("column"), formula("in_{column}")], { width: "50%" }),
		el("column", [tabs(tab("in a column", p(t("column tab"))))], {
			width: "50%",
		}),
	]),
	el("toggle", [t("a fold-out "), inlineFormula("fold"), t("")]),
	el("p", [t("inside the fold-out "), inlineFormula("folded"), t("")], {
		indent: 1,
	}),
	formula("in_{fold}", { indent: 1 }),
	el("p", [t("item "), inlineFormula("list"), t("")], {
		indent: 1,
		listStyleType: "disc",
	}),
	el("blockquote", [line("quote")]),
	el("callout", [line("in box")], { variant: "note" }),
	el("table", [
		el("tr", [el("td", [line("cell")]), el("td", [formula("in_{cell}")])]),
	]),
	p(t("end")),
];

/** As it can be stored: Yjs has no empty text beside an inline element (the editor keeps one in memory). */
export const asStored = (nodes: Node[]): Node[] =>
	nodes.map((node) => {
		const children = node.children;
		if (!children) return node;
		const kept =
			children.length > 1
				? children.filter((child) => child.text !== "")
				: children;
		return { ...node, children: asStored(kept) };
	});

// A page in Yjs as slate-yjs keeps it: an element is a Y.XmlText with its attributes, its children are inserted into it.

type Insert = { insert: string | Y.XmlText; attributes?: object };

const delta = (nodes: Node[]): Insert[] =>
	nodes.flatMap((node): Insert[] => {
		const { text, children, ...attributes } = node;
		if (text !== undefined)
			return text === "" ? [] : [{ insert: text, attributes }];
		const element = new Y.XmlText();
		for (const [key, value] of Object.entries(attributes))
			element.setAttribute(key, value as string);
		element.applyDelta(delta(children ?? []), { sanitize: false });
		return [{ insert: element }];
	});

export const fill = (content: Y.XmlText, nodes: Node[]) =>
	content.applyDelta(delta(JSON.parse(JSON.stringify(nodes))), {
		sanitize: false,
	});

export const readYjs = (element: Y.XmlText): Node[] =>
	(
		element.toDelta() as {
			insert: string | Y.XmlText;
			attributes?: object;
		}[]
	).map((op) => {
		if (typeof op.insert === "string")
			return { ...op.attributes, text: op.insert };
		const children = readYjs(op.insert);
		return {
			...op.insert.getAttributes(),
			children: children.length ? children : [{ text: "" }],
		} as Node;
	});
