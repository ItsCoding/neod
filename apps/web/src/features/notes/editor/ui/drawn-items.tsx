// The boxes and drawn things as entries of the menus (the "/" menu and "Insert" of the toolbar).
import {
	Columns2Icon,
	PanelTopIcon,
	RadicalIcon,
	SigmaIcon,
	WorkflowIcon,
} from "lucide-react";
import { KEYS } from "platejs";
import type { PlateEditor } from "platejs/react";
import { insertBlock } from "@/features/notes/editor/transforms";
import { BOX_KINDS, insertInlineFormula } from "../drawn-transforms";
import { BOX_LOOKS } from "./box-node";

type Item = {
	icon: React.ReactNode;
	value: string;
	label: string;
	keywords: string[];
	onSelect: (editor: PlateEditor, value: string) => void;
};

const block = (
	value: string,
	label: string,
	icon: React.ReactNode,
	keywords: string[],
): Item => ({
	value,
	label,
	icon,
	keywords,
	onSelect: (editor) => insertBlock(editor, value, { upsert: true }),
});

const BOX_WORDS = {
	note: ["callout", "info", "box"],
	tip: ["callout", "hint", "box"],
	warning: ["callout", "caution", "box"],
	danger: ["callout", "error", "box"],
	success: ["callout", "done", "ok", "box"],
};

export const drawnGroups: { group: string; items: Item[] }[] = [
	{
		group: "Boxes",
		items: BOX_KINDS.map((kind) => {
			const { name, Icon } = BOX_LOOKS[kind];
			return block(
				`action_box_${kind}`,
				`${name} box`,
				<Icon />,
				BOX_WORDS[kind],
			);
		}),
	},
	{
		group: "Drawn",
		items: [
			block("action_diagram", "Diagram", <WorkflowIcon />, [
				"mermaid",
				"flowchart",
				"chart",
				"graph",
			]),
			block(KEYS.equation, "Formula", <SigmaIcon />, [
				"math",
				"equation",
				"katex",
				"latex",
			]),
			{
				value: KEYS.inlineEquation,
				label: "Formula in the line",
				icon: <RadicalIcon />,
				keywords: ["math", "equation", "inline", "katex"],
				onSelect: (editor) => insertInlineFormula(editor),
			},
			block("action_tabs", "Tabs", <PanelTopIcon />, ["tab block", "pages"]),
			block("action_two_columns", "2 columns", <Columns2Icon />, [
				"side by side",
				"layout",
			]),
		],
	},
];
