// The "Insert" menu of the fixed toolbar. Vendored from the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md)
// without its date, footnote, equation, drawing and table-of-contents entries.
import type { DropdownMenuProps } from "@radix-ui/react-dropdown-menu";
import {
	ChevronRightIcon,
	Columns3Icon,
	DatabaseIcon,
	FileCodeIcon,
	FileUpIcon,
	FilmIcon,
	Heading1Icon,
	Heading2Icon,
	Heading3Icon,
	ImageIcon,
	Link2Icon,
	ListIcon,
	ListOrderedIcon,
	MinusIcon,
	PilcrowIcon,
	PlusIcon,
	QuoteIcon,
	SquareIcon,
	TableIcon,
	TablePropertiesIcon,
} from "lucide-react";
import { KEYS } from "platejs";
import { type PlateEditor, useEditorRef } from "platejs/react";
import * as React from "react";
import { askForDatabase } from "@/features/notes/editor/plugins/database-kit";
import {
	insertBlock,
	insertInlineElement,
} from "@/features/notes/editor/transforms";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/features/notes/editor/ui/dropdown-menu";
import { drawnGroups } from "./drawn-items";
import { mentionGroups } from "./mention-items";

import { ToolbarButton, ToolbarMenuGroup } from "./toolbar";

type Item = {
	icon: React.ReactNode;
	value: string;
	label: string;
	onSelect: (editor: PlateEditor, value: string) => void;
};

type Group = { group: string; items: Item[] };

const blockItem = (
	icon: React.ReactNode,
	label: string,
	value: string,
): Item => ({
	icon,
	label,
	value,
	onSelect: (editor, v) => insertBlock(editor, v),
});

const groups: Group[] = [
	{
		group: "Basic blocks",
		items: [
			blockItem(<PilcrowIcon />, "Paragraph", KEYS.p),
			blockItem(<Heading1Icon />, "Heading 1", "h1"),
			blockItem(<Heading2Icon />, "Heading 2", "h2"),
			blockItem(<Heading3Icon />, "Heading 3", "h3"),
			blockItem(<TableIcon />, "Table", KEYS.table),
			blockItem(<FileCodeIcon />, "Code", KEYS.codeBlock),
			blockItem(<QuoteIcon />, "Quote", KEYS.blockquote),
			blockItem(<MinusIcon />, "Divider", KEYS.hr),
		],
	},
	{
		group: "Lists",
		items: [
			blockItem(<ListIcon />, "Bulleted list", KEYS.ul),
			blockItem(<ListOrderedIcon />, "Numbered list", KEYS.ol),
			blockItem(<SquareIcon />, "To-do list", KEYS.listTodo),
			blockItem(<ChevronRightIcon />, "Toggle list", KEYS.toggle),
		],
	},
	...drawnGroups,
	...mentionGroups,
	{
		group: "Media",
		items: [
			blockItem(<ImageIcon />, "Image", KEYS.img),
			blockItem(<FileUpIcon />, "File", KEYS.file),
			blockItem(<FilmIcon />, "Embed", KEYS.mediaEmbed),
		],
	},
	{
		group: "Database",
		items: [
			{
				icon: <TablePropertiesIcon />,
				label: "Show a database",
				value: "action_show_database",
				// After the menu has closed, so that the dialog keeps the focus.
				onSelect: (editor) =>
					void setTimeout(() => askForDatabase(editor, "choose"), 0),
			},
			{
				icon: <DatabaseIcon />,
				label: "New database",
				value: "action_new_database",
				onSelect: (editor) =>
					void setTimeout(() => askForDatabase(editor, "new"), 0),
			},
		],
	},
	{
		group: "Advanced blocks",
		items: [blockItem(<Columns3Icon />, "3 columns", "action_three_columns")],
	},
	{
		group: "Inline",
		items: [
			{
				icon: <Link2Icon />,
				label: "Link",
				value: KEYS.link,
				onSelect: (editor, value) => insertInlineElement(editor, value),
			},
		],
	},
];

export function InsertToolbarButton(props: DropdownMenuProps) {
	const editor = useEditorRef();
	const [open, setOpen] = React.useState(false);

	return (
		<DropdownMenu modal={false} onOpenChange={setOpen} open={open} {...props}>
			<DropdownMenuTrigger asChild>
				<ToolbarButton isDropdown pressed={open} tooltip="Insert">
					<PlusIcon />
				</ToolbarButton>
			</DropdownMenuTrigger>

			<DropdownMenuContent
				align="start"
				className="flex max-h-[500px] min-w-0 flex-col overflow-y-auto"
			>
				{groups.map(({ group, items: nestedItems }) => (
					<ToolbarMenuGroup key={group} label={group}>
						{nestedItems.map(({ icon, label, value, onSelect }) => (
							<DropdownMenuItem
								className="min-w-[180px]"
								key={value}
								onSelect={() => {
									onSelect(editor, value);
									editor.tf.focus();
								}}
							>
								{icon}
								{label}
							</DropdownMenuItem>
						))}
					</ToolbarMenuGroup>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
