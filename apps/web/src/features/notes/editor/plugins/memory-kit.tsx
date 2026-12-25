// Memory's pages in the editor: the reference that stands for one of neod's paragraphs, and what keeps the line between
// neod's words and the owner's when text is copied, split or deleted.

import { fromAfterSplit, MEMORY_PARAGRAPH_ELEMENT } from "@neo/shared";
import {
	ElementApi,
	NodeApi,
	type Path,
	PathApi,
	type SlateEditor,
	type TElement,
} from "platejs";
import { createPlatePlugin } from "platejs/react";
import {
	duplicatesOwned,
	ownedNodes,
	refIds,
} from "@/features/memory/pages/model";
import { MemoryAbove } from "@/features/memory/pages/PageExtras";
import { MemoryOwnBlocks } from "../ui/memory-own-block";
import { MemoryParagraphNode } from "../ui/memory-paragraph-node";

const texts = new WeakMap<SlateEditor, ReadonlyMap<string, string>>();

/** The words of the page's paragraphs, for the text that is copied out of it. */
export const rememberTexts = (
	editor: SlateEditor,
	words: ReadonlyMap<string, string>,
) => void texts.set(editor, words);

const textOf = (editor: SlateEditor) => (paragraph: string) =>
	texts.get(editor)?.get(paragraph);

const isRef = (node: unknown): node is TElement =>
	ElementApi.isElement(node) && node.type === MEMORY_PARAGRAPH_ELEMENT;

/** The reference the cursor stands in, or null. */
function refAt(editor: SlateEditor): Path | null {
	const at = editor.selection;
	if (!at || !editor.api.isCollapsed()) return null;
	const entry = editor.api.above({ at: at.anchor, match: isRef, voids: true });
	return entry ? entry[1] : null;
}

/**
 * Backspace at the start of a paragraph, or Delete at its end, next to one of neod's: the first press selects neod's
 * paragraph and takes nothing away, so joining two lines never takes a paragraph off the page unseen.
 */
function stopsAtRef(editor: SlateEditor, side: "before" | "after"): boolean {
	const at = editor.selection;
	if (!at || !editor.api.isCollapsed()) return false;
	const block = editor.api.block<TElement>({ at: at.anchor });
	if (!block) return false;
	const [node, path] = block;
	// an indented block or a list item first loses its own formatting
	if (node.type !== "p" || node.indent || node.listStyleType) return false;
	if (side === "before") {
		if (!editor.api.isStart(at.anchor, path) || path.at(-1) === 0) return false;
	} else if (!editor.api.isEnd(at.anchor, path)) return false;
	const other = side === "before" ? PathApi.previous(path) : PathApi.next(path);
	if (!other || !NodeApi.has(editor, other)) return false;
	if (!isRef(NodeApi.get(editor, other))) return false;
	// an empty line between goes away as it would anywhere
	let target = other;
	if (NodeApi.string(node) === "") {
		editor.tf.removeNodes({ at: path });
		if (side === "after") target = path;
	}
	const point = editor.api.start(target);
	if (point) editor.tf.select(point);
	return true;
}

/** Focuses the first button of the reference the cursor stands in. */
function enterRef(editor: SlateEditor): boolean {
	const path = refAt(editor);
	if (!path) return false;
	const node = editor.api.node<TElement>(path)?.[0];
	const button = node && editor.api.toDOMNode(node)?.querySelector("button");
	button?.focus();
	return !!button;
}

export const MemoryParagraphPlugin = createPlatePlugin({
	key: MEMORY_PARAGRAPH_ELEMENT,
	node: {
		isElement: true,
		isVoid: true,
		component: MemoryParagraphNode,
	},
	render: { aboveNodes: MemoryOwnBlocks },
	handlers: {
		onKeyDown: ({ editor, event }) => {
			if (event.key !== "Tab" || event.shiftKey) return;
			if (!enterRef(editor)) return;
			event.preventDefault();
			return true;
		},
	},
}).overrideEditor(
	({
		editor,
		api: { getFragment },
		tf: {
			apply,
			deleteBackward,
			deleteForward,
			insertBreak,
			insertFragment,
			insertNodes,
		},
	}) => ({
		api: {
			getFragment: () => ownedNodes(getFragment(), textOf(editor)) as never,
		},
		transforms: {
			// a split keeps what a paragraph came from only in a part that holds old text
			apply: (operation) => {
				apply(operation);
				if (operation.type !== "split_node") return;
				if (!("from" in operation.properties)) return;
				const before = operation.path;
				const after = PathApi.next(before);
				const keeps = fromAfterSplit(
					NodeApi.string(NodeApi.get(editor, before) as TElement),
					NodeApi.string(NodeApi.get(editor, after) as TElement),
				);
				if (!keeps.before) editor.tf.unsetNodes("from", { at: before });
				if (!keeps.after) editor.tf.unsetNodes("from", { at: after });
			},
			// Enter on neod's paragraph: a line of the owner's under it
			insertBreak: () => {
				const path = refAt(editor);
				if (!path) return insertBreak();
				insertNodes(
					{ type: "p", children: [{ text: "" }] },
					{ at: PathApi.next(path), select: true },
				);
			},
			deleteBackward: (unit) => {
				if (!stopsAtRef(editor, "before")) deleteBackward(unit);
			},
			deleteForward: (unit) => {
				if (!stopsAtRef(editor, "after")) deleteForward(unit);
			},
			insertFragment: (fragment, options) =>
				insertFragment(ownedNodes(fragment, textOf(editor)) as never, options),
			// "Duplicate" makes a second reference; one that is only moved stays one
			insertNodes: (nodes, options) => {
				const list = Array.isArray(nodes) ? nodes : [nodes];
				if (refIds(list).length === 0) return insertNodes(nodes, options);
				insertNodes(
					duplicatesOwned(
						list,
						new Set(refIds(editor.children)),
						textOf(editor),
					) as never,
					options,
				);
			},
		},
	}),
);

export const MemoryKit = [MemoryParagraphPlugin];

/** Who wrote the page, or what the rules are for: under the toolbar, so it stands after it in the kit. */
export const MemoryHeadKit = [
	createPlatePlugin({
		key: "memory_head",
		render: { beforeEditable: MemoryAbove },
	}),
];
