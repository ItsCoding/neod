import { BlockSelectionPlugin } from "@platejs/selection/react";
import { getPluginTypes, KEYS } from "platejs";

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

export const BlockSelectionKit = [
	BlockSelectionPlugin.configure(({ editor }) => ({
		options: {
			enableContextMenu: true,
			isSelectable: (element) =>
				!getPluginTypes(editor, [KEYS.column, KEYS.codeLine, KEYS.td]).includes(
					element.type,
				),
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
