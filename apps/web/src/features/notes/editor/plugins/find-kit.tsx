// The marks of the search. They are drawn over the text and are not part of the page.
import { RangeApi, type TElement } from "platejs";
import { PlateLeaf, type PlateLeafProps } from "platejs/react";
import { FindPlugin, isTextBlock, matchesInBlock } from "../find";
import "../ui/text.css";

function FindLeaf(props: PlateLeafProps) {
	return (
		<PlateLeaf
			{...props}
			attributes={{
				...props.attributes,
				"data-find": (props.leaf as { find?: string }).find,
			}}
		/>
	);
}

export const FindKit = [
	FindPlugin.configure({
		node: { component: FindLeaf },
		decorate: ({ editor, entry: [node, path], getOptions }) => {
			const { open, query, current } = getOptions();
			const element = node as TElement;
			if (
				!open ||
				!query ||
				!element.children ||
				path.length === 0 ||
				editor.api.isInline(element) ||
				!isTextBlock(editor, element)
			)
				return [];
			return matchesInBlock(editor, element, path, query).map((range) => ({
				...range,
				find: current && RangeApi.equals(range, current) ? "current" : "match",
			}));
		},
	}),
];
