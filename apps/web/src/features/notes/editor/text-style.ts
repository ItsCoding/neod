// Colours and alignment. A page stores the name of a colour from a fixed set, never a colour or a style: what is drawn
// for a name is the stylesheet's (ui/text.css), and any other value is not drawn at all.
//
// On text they are marks (`textColor`, `textBg`), on a whole block attributes of the same names, plus `align`. An editor
// that knows none of them leaves them as they are.
import {
	ElementApi,
	KEYS,
	type Path,
	type SlateEditor,
	type TElement,
} from "platejs";
import { createPlatePlugin } from "platejs/react";

export const COLOURS = [
	"gray",
	"brown",
	"orange",
	"yellow",
	"green",
	"blue",
	"purple",
	"red",
] as const;
export type Colour = (typeof COLOURS)[number];
export type ColourKind = "textColor" | "textBg";

export const ALIGNS = ["left", "center", "right", "justify"] as const;
export type Align = (typeof ALIGNS)[number];

export const colourOf = (value: unknown): Colour | undefined =>
	COLOURS.find((c) => c === value);

/** "left" is how a block stands without saying so. */
export const alignOf = (value: unknown): Align =>
	ALIGNS.find((a) => a === value) ?? "left";

/** The blocks that carry a colour or an alignment of their own. */
export const STYLED_BLOCKS: readonly string[] = [
	KEYS.p,
	...KEYS.heading,
	KEYS.blockquote,
	KEYS.toggle,
	KEYS.callout,
];

export function setColour(
	editor: SlateEditor,
	kind: ColourKind,
	colour: Colour | null,
) {
	if (colour) editor.tf.addMark(kind, colour);
	else editor.tf.removeMark(kind);
}

/** The blocks of the selection, or the given ones. */
function setOnBlocks(
	editor: SlateEditor,
	key: ColourKind | "align",
	value: string | null,
	paths?: Path[],
) {
	const match = (node: unknown) =>
		ElementApi.isElement(node) &&
		STYLED_BLOCKS.includes((node as TElement).type);
	const at =
		paths ??
		[...editor.api.nodes<TElement>({ match, mode: "lowest" })].map(
			([, path]) => path,
		);
	editor.tf.withoutNormalizing(() => {
		for (const path of at) {
			if (value) editor.tf.setNodes({ [key]: value }, { at: path });
			else editor.tf.unsetNodes(key, { at: path });
		}
	});
}

export const setBlockColour = (
	editor: SlateEditor,
	kind: ColourKind,
	colour: Colour | null,
	paths?: Path[],
) => setOnBlocks(editor, kind, colour, paths);

export const setAlign = (editor: SlateEditor, align: Align, paths?: Path[]) =>
	setOnBlocks(editor, "align", align === "left" ? null : align, paths);

/** The small panel that the "/" menu opens for colours or alignment, at the cursor. */
export const TextPanelPlugin = createPlatePlugin({
	key: "textPanel",
	options: { panel: null as "colour" | "align" | null },
});
