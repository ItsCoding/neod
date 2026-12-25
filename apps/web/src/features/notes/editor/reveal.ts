// Showing what is out of sight (a heading of the list, a match of the search): the tab it is in is chosen, the boxes and
// fold-outs around it are opened, and it is scrolled to. Nothing is written into the page for it.
import { TogglePlugin } from "@platejs/toggle/react";
import {
	KEYS,
	NodeApi,
	type Path,
	type SlateEditor,
	type TElement,
} from "platejs";
import { createPlatePlugin, type PlateEditor } from "platejs/react";

/** What names an element: its id, or the element itself on a page that has none yet. */
export const keyOf = (element: TElement): unknown => element.id ?? element;

export const RevealPlugin = createPlatePlugin({
	key: "reveal",
	options: {
		/** The boxes and tabs to hold open, by keyOf. */
		open: [] as unknown[],
	},
});

const smooth = () =>
	window.matchMedia?.("(prefers-reduced-motion: reduce)").matches !== true;

export function reveal(editor: PlateEditor, path: Path) {
	const open: unknown[] = [];
	for (let depth = 1; depth <= path.length; depth++) {
		const node = editor.api.node<TElement>(path.slice(0, depth))?.[0];
		if (node && "children" in node) open.push(keyOf(node));
	}
	editor.setOption(RevealPlugin, "open", open);
	// A fold-out hides the blocks under it that are set in further.
	const top = editor.children[path[0] as number] as TElement | undefined;
	const around =
		editor.getOption(TogglePlugin, "toggleIndex")?.get(top?.id as string) ?? [];
	if (around.length > 0)
		editor.getApi(TogglePlugin).toggle.toggleIds(around, true);
	// After what was opened has been drawn.
	setTimeout(() => {
		const node = editor.api.node<TElement>(path)?.[0];
		const dom = node && editor.api.toDOMNode(node);
		dom?.scrollIntoView({
			block: "center",
			behavior: smooth() ? "smooth" : "auto",
		});
	}, 0);
}

export type Heading = { level: number; text: string; path: Path };

// (the contents and the list beside the page both ask after every change: worked out once)
const found = new WeakMap<object, Heading[]>();

export function headingsOf(editor: SlateEditor): Heading[] {
	const known = found.get(editor.children);
	if (known) return known;
	const levels = new Map<string, number>(
		KEYS.heading.map((key, index) => [editor.getType(key), index + 1]),
	);
	// Walked by hand: `editor.api.nodes` takes many times as long over a long page.
	const headings: Heading[] = [];
	const walk = (nodes: unknown[], above: Path) => {
		for (let index = 0; index < nodes.length; index++) {
			const node = nodes[index] as TElement;
			if (!node.children) continue;
			const level = levels.get(node.type);
			if (level !== undefined) {
				const path = [...above, index];
				headings.push({ level, text: NodeApi.string(node), path });
			} else walk(node.children, [...above, index]);
		}
	};
	walk(editor.children, []);
	found.set(editor.children, headings);
	return headings;
}
