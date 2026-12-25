// Finding text in the page and replacing it. A match is a range within one block: it may run through marks and links,
// not through a date or a formula, whose source is not text of the page.
import type { Path, SlateEditor, TElement, TRange, TText } from "platejs";
import { createPlatePlugin, type PlateEditor } from "platejs/react";

export const FindPlugin = createPlatePlugin({
	key: "find",
	node: { isLeaf: true },
	options: {
		open: false,
		query: "",
		/** The match that is shown. */
		current: null as TRange | null,
	},
});

const patternOf = (query: string) =>
	new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");

type Node = TElement | TText;
const isElement = (node: Node): node is TElement => "children" in node;

/** Whether the text of this element is its own: it holds no blocks. */
export function isTextBlock(editor: SlateEditor, element: TElement): boolean {
	return (
		!editor.api.isVoid(element) &&
		!(element.children as Node[]).some(
			(child) => isElement(child) && !editor.api.isInline(child),
		)
	);
}

export function matchesInBlock(
	editor: SlateEditor,
	block: TElement,
	path: Path,
	query: string,
): TRange[] {
	if (!query) return [];
	let text = "";
	const parts: { path: Path; start: number; end: number }[] = [];
	const read = (element: TElement, at: Path) => {
		(element.children as Node[]).forEach((child, index) => {
			const here = [...at, index];
			if (!isElement(child)) {
				parts.push({
					path: here,
					start: text.length,
					end: text.length + child.text.length,
				});
				text += child.text;
			} else if (editor.api.isVoid(child)) text += "\n";
			else read(child, here);
		});
	};
	read(block, path);
	return Array.from(text.matchAll(patternOf(query)), (found) => {
		const start = found.index;
		const end = start + found[0].length;
		const from = parts.find((p) => p.start <= start && start < p.end);
		const to = parts.find((p) => p.start < end && end <= p.end);
		return from && to
			? {
					anchor: { path: from.path, offset: start - from.start },
					focus: { path: to.path, offset: end - to.start },
				}
			: null;
	}).filter((range) => range !== null);
}

/** Every match in the page, from its top. */
export function findMatches(editor: SlateEditor, query: string): TRange[] {
	const found: TRange[] = [];
	const walk = (element: TElement, path: Path) => {
		if (editor.api.isVoid(element)) return;
		if (isTextBlock(editor, element)) {
			found.push(...matchesInBlock(editor, element, path, query));
			return;
		}
		(element.children as Node[]).forEach((child, index) => {
			if (isElement(child)) walk(child, [...path, index]);
		});
	};
	if (query)
		(editor.children as TElement[]).forEach((block, index) => {
			walk(block, [index]);
		});
	return found;
}

/** The new text takes the marks of where the match begins. */
function replaceOne(
	editor: SlateEditor,
	{ anchor, focus }: TRange,
	by: string,
) {
	if (by) editor.tf.insertText(by, { at: anchor });
	const oneLeaf = anchor.path.join() === focus.path.join();
	editor.tf.delete({
		at: {
			anchor: { path: anchor.path, offset: anchor.offset + by.length },
			focus: {
				path: focus.path,
				offset: focus.offset + (oneLeaf ? by.length : 0),
			},
		},
	});
}

/** Replaces the matches, as one step of undo. */
export function replaceAll(editor: PlateEditor, matches: TRange[], by: string) {
	const yjs = editor as unknown as {
		undoManager?: { stopCapturing(): void };
		flushLocalChanges?: () => void;
	};
	const apart = () => {
		// What was typed just before goes into the shared document as a step of its own.
		yjs.flushLocalChanges?.();
		yjs.undoManager?.stopCapturing();
	};
	apart();
	editor.tf.withNewBatch(() => {
		editor.tf.withoutNormalizing(() => {
			// From the end, so that the places before stay where they are.
			for (const match of [...matches].reverse()) replaceOne(editor, match, by);
		});
	});
	apart();
}
