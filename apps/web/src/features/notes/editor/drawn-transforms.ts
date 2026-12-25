// Making and changing the drawn things: boxes, formulas, diagrams and tabs. How each is stored:
// - a box is today's callout with `variant` (and `folded`),
// - a formula is an element without editable text whose text is its source, so that everything that reads a page reads it,
// - a diagram is a code block in the language "mermaid",
// - tabs are `tabs` > `tab` > a `tab_title` (its text is the name) and the blocks of the tab.

import { DIFF_KEY } from "@neo/shared";
import {
	ElementApi,
	KEYS,
	NodeApi,
	type Path,
	PathApi,
	type SlateEditor,
	type TElement,
} from "platejs";
import type { PlateEditor } from "platejs/react";
import { makeRoom } from "@/features/notes/editor/room";
import { outsideUndo } from "./block-ids";

export const TABS = "tabs";
export const TAB = "tab";
export const TAB_TITLE = "tab_title";
export const DIAGRAM_LANG = "mermaid";

export const BOX_KINDS = [
	"note",
	"tip",
	"warning",
	"danger",
	"success",
] as const;
export type BoxKind = (typeof BOX_KINDS)[number];

/** A callout of today has no kind: it reads as a note. */
export const boxKind = (element: { variant?: unknown }): BoxKind =>
	BOX_KINDS.find((kind) => kind === element.variant) ?? "note";

/** Blocks that another block type must not be put on. */
export const DRAWN_BOXES: ReadonlySet<string> = new Set([
	KEYS.equation,
	TABS,
	TAB,
	TAB_TITLE,
]);

const text = (value: string) => ({ text: value });
const paragraph = () => ({ type: KEYS.p, children: [text("")] });

export const tabNode = (title: string): TElement => ({
	type: TAB,
	children: [
		{ type: TAB_TITLE, neoVoid: true, children: [text(title)] },
		paragraph(),
	],
});

const columns = (count: number): TElement => ({
	type: KEYS.columnGroup,
	children: Array.from({ length: count }, () => ({
		type: KEYS.column,
		width: `${100 / count}%`,
		children: [paragraph()],
	})),
});

const EXAMPLE = ["flowchart TD", "  A[Start] --> B[Done]"];

const NEW: Record<string, () => TElement> = {
	...Object.fromEntries(
		BOX_KINDS.map((kind) => [
			`action_box_${kind}`,
			() => ({ type: KEYS.callout, variant: kind, children: [text("")] }),
		]),
	),
	[KEYS.equation]: () => ({
		type: KEYS.equation,
		neoVoid: true,
		children: [text("")],
	}),
	action_diagram: () => ({
		type: KEYS.codeBlock,
		lang: DIAGRAM_LANG,
		children: EXAMPLE.map((line) => ({
			type: KEYS.codeLine,
			children: [text(line)],
		})),
	}),
	// The table of contents: nothing in it is typed, it lists the headings.
	toc: () => ({ type: "toc", neoVoid: true, children: [text("")] }),
	action_two_columns: () => columns(2),
	action_three_columns: () => columns(3),
	action_tabs: () => ({
		type: TABS,
		children: [tabNode("Tab 1"), tabNode("Tab 2")],
	}),
};

/** Where the cursor goes in a new block; a formula is selected, so that its text is asked for. */
function selectNew(editor: SlateEditor, type: string, at: Path) {
	if (type === "toc") {
		const after = PathApi.next(at);
		const next = editor.api.node<TElement>(after)?.[0];
		if (next?.type !== KEYS.p)
			editor.tf.insertNodes(paragraph(), { at: after });
		const start = editor.api.start(after);
		if (start) editor.tf.select(start);
		return;
	}
	const inside =
		type === TABS
			? editor.api.start([...at, 0, 1])
			: type === KEYS.columnGroup
				? editor.api.start([...at, 0])
				: type === KEYS.equation
					? { path: [...at, 0], offset: 0 }
					: editor.api.start(at);
	if (inside) editor.tf.select(inside);
}

/** The inserting of the drawn blocks, in the form of the menus' table. Puts the block after the one with the cursor. */
export const drawnBlockMap = Object.fromEntries(
	Object.entries(NEW).map(([key, make]) => [
		key,
		(editor: SlateEditor) => {
			const block = editor.api.block();
			if (!block) return;
			const [now, path] = block;
			const at = PathApi.next(path);
			const node = make();
			editor.tf.insertNodes(node, { at });
			selectNew(editor, node.type, at);
			// The empty line it was asked from goes.
			if (now.type === KEYS.p && editor.api.isEmpty(now))
				editor.tf.removeNodes({ at: path });
		},
	]),
);

export function insertInlineFormula(editor: SlateEditor, tex = "") {
	makeRoom(editor, "inline");
	editor.tf.insertNodes(
		{
			type: KEYS.inlineEquation,
			neoInline: true,
			neoVoid: true,
			children: [text(tex)],
		} as TElement,
		{ select: true },
	);
}

/**
 * The text of an element in one of the two pages of a comparison of versions: what the other one added or removed is left
 * out. In a page nothing is marked, and it is simply its text.
 */
export function sideOf(node: unknown, without: "added" | "removed"): string {
	const { text: own, children } = node as {
		text?: string;
		children?: unknown[];
	};
	if ((node as Record<string, unknown>)[DIFF_KEY] === without) return "";
	return own ?? (children ?? []).map((c) => sideOf(c, without)).join("");
}

/** The source of a formula, or the name of a tab. */
export const sourceOf = (element: unknown): string =>
	NodeApi.string(element as TElement);

/** Where a sign as it is seen begins or ends: never between the two halves of one. */
function signsOf(text: string): Set<number> {
	const at = new Set([text.length]);
	for (const { index } of new Intl.Segmenter().segment(text)) at.add(index);
	return at;
}

/** How much the two texts share at their start and at their end, in whole signs. */
function differing(now: string, next: string) {
	let start = 0;
	while (start < now.length && now[start] === next[start]) start++;
	const signs = [signsOf(now), signsOf(next)] as const;
	while (start > 0 && !signs.every((at) => at.has(start))) start--;
	let end = 0;
	while (
		end < now.length - start &&
		end < next.length - start &&
		now[now.length - 1 - end] === next[next.length - 1 - end]
	)
		end++;
	while (
		end > 0 &&
		!(signs[0].has(now.length - end) && signs[1].has(next.length - end))
	)
		end--;
	return { start, end };
}

/**
 * Writes the text of an element without editable text. Only what differs is replaced, so that two devices that write at
 * the same time merge as they do in ordinary text.
 */
export function writeSource(
	editor: SlateEditor,
	element: TElement,
	next: string,
) {
	const path = editor.api.findPath(element);
	if (!path) return;
	const now = sourceOf(element);
	const { start, end } = differing(now, next);
	const at = [...path, 0];
	const removed = now.slice(start, now.length - end);
	const added = next.slice(start, next.length - end);
	if (removed)
		editor.tf.apply({
			type: "remove_text",
			path: at,
			offset: start,
			text: removed,
		});
	if (added)
		editor.tf.apply({
			type: "insert_text",
			path: at,
			offset: start,
			text: added,
		});
}

const titleOf = (tab: TElement): TElement | undefined => {
	const first = tab.children[0];
	return ElementApi.isElement(first) && first.type === TAB_TITLE
		? (first as TElement)
		: undefined;
};

export const tabName = (tab: TElement, index: number): string => {
	const title = titleOf(tab);
	return (title ? sourceOf(title).trim() : "") || `Tab ${index + 1}`;
};

export function renameTab(editor: SlateEditor, tab: TElement, name: string) {
	const title = titleOf(tab);
	if (title) {
		writeSource(editor, title, name);
		return;
	}
	const path = editor.api.findPath(tab);
	if (path)
		editor.tf.insertNodes(
			{ type: TAB_TITLE, neoVoid: true, children: [text(name)] } as TElement,
			{ at: [...path, 0] },
		);
}

/** Returns the index of the new tab. */
export function addTab(editor: SlateEditor, tabs: TElement): number {
	const path = editor.api.findPath(tabs);
	const index = tabs.children.length;
	if (path)
		editor.tf.insertNodes(tabNode(`Tab ${index + 1}`), {
			at: [...path, index],
		});
	return index;
}

export function moveTab(
	editor: SlateEditor,
	tabs: TElement,
	from: number,
	to: number,
) {
	const path = editor.api.findPath(tabs);
	if (!path || from === to || to < 0 || to >= tabs.children.length) return;
	// In no step of undo: moving is taking out and putting back, and an undo of it would take along what anybody wrote
	// in the tab since.
	outsideUndo(editor as PlateEditor, () => {
		editor.tf.moveNodes({ at: [...path, from], to: [...path, to] });
	});
}

/** With everything in it. The last tab takes the block with it. */
export function removeTab(editor: SlateEditor, tabs: TElement, index: number) {
	const path = editor.api.findPath(tabs);
	if (!path) return;
	editor.tf.removeNodes({
		at: tabs.children.length > 1 ? [...path, index] : path,
	});
}
