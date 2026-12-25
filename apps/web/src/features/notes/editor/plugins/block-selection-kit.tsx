import { BlockSelectionPlugin } from "@platejs/selection/react";
import { getPluginTypes, KEYS, type TRange } from "platejs";
import { createPlatePlugin } from "platejs/react";

import { BlockSelection } from "@/features/notes/editor/ui/block-selection";

export const hasSelectableClass = ({
	attributes,
	className,
}: {
	attributes: { className?: string };
	className?: string;
}) =>
	[className, attributes.className]
		.filter(Boolean)
		.join(" ")
		.includes("slate-selectable");

// Copying selected blocks selects, for an empty block, from its start to the point after it. At the end of the page there is
// none, the select throws and nothing is copied. An empty last line is there under every picture that ends a page.
const EmptyLastBlockPlugin = createPlatePlugin({
	key: "emptyLastBlockCopy",
}).overrideEditor(({ tf: { select } }) => ({
	transforms: {
		select(target, options) {
			const range = target as Partial<TRange>;
			select(
				range?.anchor && "focus" in range && !range.focus
					? { anchor: range.anchor, focus: range.anchor }
					: target,
				options,
			);
		},
	},
}));

export const BlockSelectionKit = [
	EmptyLastBlockPlugin,
	BlockSelectionPlugin.configure(({ editor }) => ({
		options: {
			// Which block a right click is about is decided in one place (block-menu-target.ts).
			enableContextMenu: false,
			// No selection area by finger (it would read the ids before they are repaired): a swipe scrolls.
			areaOptions: { features: { touch: false, singleTap: { allow: false } } },
			isSelectable: (element) =>
				![
					...getPluginTypes(editor, [KEYS.column, KEYS.codeLine, KEYS.td]),
					// a tab and its name are parts of their block of tabs
					"tab",
					"tab_title",
				].includes(element.type),
		},
		render: {
			belowRootNodes: (props) => {
				if (!hasSelectableClass(props)) return null;
				// biome-ignore lint/suspicious/noExplicitAny: the template's props are wider than the block's
				return <BlockSelection {...(props as any)} />;
			},
		},
	})),
];
