// Showing what is out of sight (a heading of the list, a match of the search): the tab it is in is chosen, the boxes and
// fold-outs around it are opened, and it is scrolled to. Nothing is written into the page for it.
import { TogglePlugin } from "@platejs/toggle/react";
import { KEYS, type Path, type SlateEditor, type TElement } from "platejs";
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

export function headingsOf(editor: SlateEditor): Heading[] {
	const levels = new Map<string, number>(
		KEYS.heading.map((key, index) => [editor.getType(key), index + 1]),
	);
	return Array.from(
		editor.api.nodes<TElement>({
			at: [],
			match: (node) => levels.has((node as TElement).type),
		}),
		([node, path]) => ({
			level: levels.get(node.type) as number,
			text: editor.api.string(path),
			path,
		}),
	);
}
