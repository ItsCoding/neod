// What the "/" menu and "Insert" of the toolbar offer, in groups. `mark` is what can be typed (or pressed) instead.
import {
	AlignLeftIcon,
	AtSignIcon,
	BaselineIcon,
	CalendarIcon,
	ChevronRightIcon,
	Code2Icon,
	Columns2Icon,
	Columns3Icon,
	DatabaseIcon,
	FileUpIcon,
	FilmIcon,
	Heading1Icon,
	Heading2Icon,
	Heading3Icon,
	ImageIcon,
	KeyboardIcon,
	Link2Icon,
	ListIcon,
	ListOrderedIcon,
	ListTreeIcon,
	MinusIcon,
	PanelTopIcon,
	PilcrowIcon,
	QuoteIcon,
	RadicalIcon,
	SigmaIcon,
	SmilePlusIcon,
	SquareActivityIcon,
	SquareCheckIcon,
	SubscriptIcon,
	SuperscriptIcon,
	TableIcon,
	TablePropertiesIcon,
	WorkflowIcon,
} from "lucide-react";
import { KEYS } from "platejs";
import type { PlateEditor } from "platejs/react";
import type * as React from "react";
import { askForDatabase } from "@/features/notes/editor/plugins/database-kit";
import { insertInlineElement } from "@/features/notes/editor/transforms";
import { insertDate } from "../date-chip";
import { BOX_KINDS, insertInlineFormula } from "../drawn-transforms";
import { askForEmoji } from "../emoji";
import { insertAtInput, insertCardInput } from "../mention-transforms";
import { TextPanelPlugin } from "../text-style";
import { BOX_LOOKS } from "./box-node";

export type Entry = {
	value: string;
	label: string;
	icon: React.ReactNode;
	keywords?: string[];
	mark?: string;
} & (
	| { block: true; run?: never }
	| {
			block?: never;
			run: (editor: PlateEditor) => void;
			/** It opens a dialog or a list, which keeps the keyboard. */
			dialog?: boolean;
	  }
);

export type EntryGroup = { group: string; items: Entry[] };

/** A block of the kind `value` (see transforms.ts). */
const block = (
	value: string,
	label: string,
	icon: React.ReactNode,
	mark?: string,
	keywords?: string[],
): Entry => ({ value, label, icon, mark, keywords, block: true });

const action = (
	value: string,
	label: string,
	icon: React.ReactNode,
	run: (editor: PlateEditor) => void,
	mark?: string,
	keywords?: string[],
): Entry => ({ value, label, icon, run, mark, keywords });

const BOXES = {
	note: { mark: "!note", words: ["callout", "info", "box"] },
	tip: { mark: "!tip", words: ["callout", "hint", "box"] },
	warning: { mark: "!warn", words: ["callout", "caution", "box"] },
	danger: { mark: "!danger", words: ["callout", "error", "box"] },
	success: { mark: "!ok", words: ["callout", "done", "box"] },
};

/** After the menu has closed and the keyboard is back in the page, so that the list keeps it. */
const later = (run: () => void) => void setTimeout(run, 0);

const toggleMark = (mark: string, remove?: string) => (editor: PlateEditor) => {
	editor.tf.toggleMark(mark, remove ? { remove } : undefined);
};

export const ENTRIES: EntryGroup[] = [
	{
		group: "Text",
		items: [
			block(KEYS.p, "Text", <PilcrowIcon />, undefined, ["paragraph"]),
			block(KEYS.h1, "Heading 1", <Heading1Icon />, "#", ["title", "h1"]),
			block(KEYS.h2, "Heading 2", <Heading2Icon />, "##", ["subtitle", "h2"]),
			block(KEYS.h3, "Heading 3", <Heading3Icon />, "###", ["subtitle", "h3"]),
			block(KEYS.blockquote, "Quote", <QuoteIcon />, ">", [
				"citation",
				"blockquote",
			]),
		],
	},
	{
		group: "Lists",
		items: [
			block(KEYS.ul, "Bulleted list", <ListIcon />, "-", ["unordered", "ul"]),
			block(KEYS.ol, "Numbered list", <ListOrderedIcon />, "1.", [
				"ordered",
				"ol",
			]),
			block(KEYS.listTodo, "Check list", <SquareCheckIcon />, "[]", [
				"to-do list",
				"task",
				"checkbox",
			]),
			block(KEYS.toggle, "Fold-out", <ChevronRightIcon />, "+", [
				"toggle",
				"collapsible",
				"expandable",
			]),
		],
	},
	{
		group: "Boxes",
		items: BOX_KINDS.map((kind) => {
			const { name, Icon } = BOX_LOOKS[kind];
			return block(
				`action_box_${kind}`,
				`${name} box`,
				<Icon />,
				BOXES[kind].mark,
				BOXES[kind].words,
			);
		}),
	},
	{
		group: "Layout",
		items: [
			block(KEYS.table, "Table", <TableIcon />),
			block("action_two_columns", "2 columns", <Columns2Icon />, undefined, [
				"side by side",
				"layout",
			]),
			block("action_three_columns", "3 columns", <Columns3Icon />, undefined, [
				"side by side",
				"layout",
			]),
			block("action_tabs", "Tabs", <PanelTopIcon />, undefined, [
				"tab block",
				"pages",
			]),
			block(KEYS.hr, "Divider", <MinusIcon />, "---", ["line", "rule"]),
			block("toc", "Table of contents", <ListTreeIcon />, undefined, [
				"outline",
				"headings",
			]),
		],
	},
	{
		group: "Technical",
		items: [
			block(KEYS.codeBlock, "Code block", <Code2Icon />, "```"),
			block("action_diagram", "Diagram", <WorkflowIcon />, undefined, [
				"mermaid",
				"flowchart",
				"chart",
				"graph",
			]),
			block(KEYS.equation, "Formula", <SigmaIcon />, "$$", [
				"math",
				"equation",
				"katex",
				"latex",
			]),
			action(
				KEYS.inlineEquation,
				"Formula in the line",
				<RadicalIcon />,
				(editor) => insertInlineFormula(editor),
				"$$x$$",
				["math", "equation", "inline", "katex"],
			),
			action(
				"action_kbd",
				"Keyboard key",
				<KeyboardIcon />,
				toggleMark(KEYS.kbd),
				undefined,
				["shortcut", "kbd"],
			),
		],
	},
	{
		group: "In the line",
		items: [
			action("action_date", "Date", <CalendarIcon />, insertDate, "//", [
				"today",
				"day",
			]),
			action("action_emoji", "Emoji", <SmilePlusIcon />, askForEmoji, ":", [
				"smiley",
				"symbol",
			]),
			action(
				KEYS.link,
				"Web link",
				<Link2Icon />,
				(editor) => insertInlineElement(editor, KEYS.link),
				undefined,
				["url"],
			),
		],
	},
	{
		group: "neod",
		items: [
			{
				value: "action_mention",
				label: "Mention",
				icon: <AtSignIcon />,
				keywords: ["page", "machine", "stack", "link", "thing"],
				mark: "@",
				dialog: true,
				run: (editor) => later(() => insertAtInput(editor)),
			},
			{
				value: "action_card",
				label: "Live card",
				icon: <SquareActivityIcon />,
				keywords: ["status", "machine", "stack", "backup", "neod"],
				dialog: true,
				run: (editor) => later(() => insertCardInput(editor)),
			},
		],
	},
	{
		group: "Style",
		items: [
			action(
				"action_colour",
				"Text and background colour",
				<BaselineIcon />,
				(editor) => editor.setOption(TextPanelPlugin, "panel", "colour"),
				undefined,
				["color", "highlight"],
			),
			action(
				"action_align",
				"Alignment",
				<AlignLeftIcon />,
				(editor) => editor.setOption(TextPanelPlugin, "panel", "align"),
				undefined,
				["center", "centre", "right", "justify"],
			),
			action(
				"action_sup",
				"Superscript",
				<SuperscriptIcon />,
				toggleMark(KEYS.sup, KEYS.sub),
				"Ctrl .",
			),
			action(
				"action_sub",
				"Subscript",
				<SubscriptIcon />,
				toggleMark(KEYS.sub, KEYS.sup),
				"Ctrl ,",
			),
		],
	},
	{
		group: "Media",
		items: [
			block(KEYS.img, "Image", <ImageIcon />, undefined, [
				"picture",
				"photo",
				"upload",
			]),
			block(KEYS.file, "File", <FileUpIcon />, undefined, [
				"attachment",
				"upload",
				"pdf",
			]),
			block(KEYS.mediaEmbed, "Embed", <FilmIcon />, undefined, ["iframe"]),
		],
	},
	{
		group: "Database",
		items: [
			{
				value: "action_show_database",
				label: "Show a database",
				icon: <TablePropertiesIcon />,
				keywords: ["database", "table", "board", "show"],
				dialog: true,
				run: (editor) => askForDatabase(editor, "choose"),
			},
			{
				value: "action_new_database",
				label: "New database",
				icon: <DatabaseIcon />,
				keywords: ["database", "table", "board"],
				dialog: true,
				run: (editor) => askForDatabase(editor, "new"),
			},
		],
	},
];
