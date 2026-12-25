// Colours of text and of blocks, and alignment. See ../text-style.ts.
import {
	createPlatePlugin,
	PlateLeaf,
	type PlateLeafProps,
} from "platejs/react";
import {
	alignOf,
	colourOf,
	STYLED_BLOCKS,
	TextPanelPlugin,
} from "../text-style";
import { TextPanel } from "../ui/text-panel";
import "../ui/text.css";

const leaf = (kind: "textColor" | "textBg", attribute: string) =>
	createPlatePlugin({
		key: kind,
		node: {
			isLeaf: true,
			component: (props: PlateLeafProps) => (
				<PlateLeaf
					{...props}
					attributes={{
						...props.attributes,
						[attribute]: colourOf(
							(props.leaf as Record<string, unknown>)[kind],
						),
					}}
				/>
			),
		},
	});

const BlockStylePlugin = createPlatePlugin({
	key: "blockStyle",
	inject: {
		targetPlugins: [...STYLED_BLOCKS],
		nodeProps: {
			nodeKey: "align",
			// Only names of the fixed sets reach the page; nothing of its values goes into a class or a style.
			transformProps: ({ element }) => {
				const block = element as Record<string, unknown> | undefined;
				const align = alignOf(block?.align);
				return {
					"data-align": align === "left" ? undefined : align,
					"data-text-color": colourOf(block?.textColor),
					"data-text-bg": colourOf(block?.textBg),
				} as object;
			},
		},
	},
});

export const TextStyleKit = [
	leaf("textColor", "data-text-color"),
	leaf("textBg", "data-text-bg"),
	BlockStylePlugin,
	TextPanelPlugin.configure({ render: { afterEditable: TextPanel } }),
];
