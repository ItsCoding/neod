// The slash menu. Vendored from the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md) without its AI, date,
// footnote, equation, drawing and table-of-contents entries.
import {
	ChevronRightIcon,
	Code2,
	Columns3Icon,
	DatabaseIcon,
	FileUpIcon,
	Heading1Icon,
	Heading2Icon,
	Heading3Icon,
	ImageIcon,
	LinkIcon,
	ListIcon,
	ListOrdered,
	PilcrowIcon,
	Quote,
	Square,
	Table,
	TablePropertiesIcon,
} from "lucide-react";
import { KEYS, type TComboboxInputElement } from "platejs";
import type { PlateEditor, PlateElementProps } from "platejs/react";
import { PlateElement } from "platejs/react";
import type * as React from "react";
import { insertDate } from "@/features/notes/editor/date-chip";
import { askForDatabase } from "@/features/notes/editor/plugins/database-kit";
import { insertBlock } from "@/features/notes/editor/transforms";
import { drawnGroups } from "./drawn-items";
import {
	InlineCombobox,
	InlineComboboxContent,
	InlineComboboxEmpty,
	InlineComboboxGroup,
	InlineComboboxGroupLabel,
	InlineComboboxInput,
	InlineComboboxItem,
	InlineComboboxShortcut,
} from "./inline-combobox";

type Group = {
	group: string;
	items: {
		icon: React.ReactNode;
		value: string;
		onSelect: (editor: PlateEditor, value: string) => void;
		className?: string;
		focusEditor?: boolean;
		keywords?: string[];
		label?: string;
	}[];
};

const block = (
	item: Omit<Group["items"][number], "onSelect">,
): Group["items"][number] => ({
	...item,
	onSelect: (editor, value) => {
		insertBlock(editor, value, { upsert: true });
	},
});

const groups: Group[] = [
	{
		group: "Basic blocks",
		items: [
			block({
				icon: <PilcrowIcon />,
				keywords: ["paragraph"],
				label: "Text",
				value: KEYS.p,
			}),
			block({
				icon: <Heading1Icon />,
				keywords: ["title", "h1"],
				label: "Heading 1",
				value: KEYS.h1,
			}),
			block({
				icon: <Heading2Icon />,
				keywords: ["subtitle", "h2"],
				label: "Heading 2",
				value: KEYS.h2,
			}),
			block({
				icon: <Heading3Icon />,
				keywords: ["subtitle", "h3"],
				label: "Heading 3",
				value: KEYS.h3,
			}),
			block({
				icon: <ListIcon />,
				keywords: ["unordered", "ul", "-"],
				label: "Bulleted list",
				value: KEYS.ul,
			}),
			block({
				icon: <ListOrdered />,
				keywords: ["ordered", "ol", "1"],
				label: "Numbered list",
				value: KEYS.ol,
			}),
			block({
				icon: <Square />,
				keywords: ["checklist", "task", "checkbox", "[]"],
				label: "To-do list",
				value: KEYS.listTodo,
			}),
			block({
				icon: <ChevronRightIcon />,
				keywords: ["collapsible", "expandable"],
				label: "Toggle",
				value: KEYS.toggle,
			}),
			block({
				icon: <Code2 />,
				keywords: ["```"],
				label: "Code Block",
				value: KEYS.codeBlock,
			}),
			block({ icon: <Table />, label: "Table", value: KEYS.table }),
			block({
				icon: <Quote />,
				keywords: ["citation", "blockquote", "quote", ">"],
				label: "Blockquote",
				value: KEYS.blockquote,
			}),
		],
	},
	...drawnGroups,
	{
		group: "Media",
		items: [
			block({
				icon: <ImageIcon />,
				keywords: ["picture", "photo", "upload"],
				label: "Image",
				value: KEYS.img,
			}),
			block({
				icon: <FileUpIcon />,
				keywords: ["attachment", "upload", "pdf"],
				label: "File",
				value: KEYS.file,
			}),
			block({
				icon: <LinkIcon />,
				keywords: ["embed", "iframe"],
				label: "Embed",
				value: KEYS.mediaEmbed,
			}),
		],
	},
	{
		group: "Database",
		items: [
			{
				focusEditor: false,
				icon: <TablePropertiesIcon />,
				keywords: ["database", "table", "board", "show"],
				label: "Show a database",
				value: "action_show_database",
				onSelect: (editor) => askForDatabase(editor, "choose"),
			},
			{
				focusEditor: false,
				icon: <DatabaseIcon />,
				keywords: ["database", "table", "board"],
				label: "New database",
				value: "action_new_database",
				onSelect: (editor) => askForDatabase(editor, "new"),
			},
		],
	},
	{
		group: "Advanced blocks",
		items: [
			block({
				icon: <Columns3Icon />,
				label: "3 columns",
				value: "action_three_columns",
			}),
		],
	},
];

export function SlashInputElement(
	props: PlateElementProps<TComboboxInputElement>,
) {
	const { editor, element } = props;

	return (
		<PlateElement {...props} as="span">
			<InlineCombobox element={element} trigger="/">
				<InlineComboboxInput />
				{/* "//" and a space: today's date */}
				<InlineComboboxShortcut
					run={() => {
						insertDate(editor);
						editor.tf.focus();
					}}
					when="/ "
				/>

				<InlineComboboxContent>
					<InlineComboboxEmpty>No results</InlineComboboxEmpty>

					{groups.map(({ group, items }) => (
						<InlineComboboxGroup key={group}>
							<InlineComboboxGroupLabel>{group}</InlineComboboxGroupLabel>

							{items.map(
								({ focusEditor, icon, keywords, label, value, onSelect }) => (
									<InlineComboboxItem
										focusEditor={focusEditor}
										group={group}
										key={value}
										keywords={keywords}
										label={label}
										onClick={() => onSelect(editor, value)}
										value={value}
									>
										<div className="mr-2 text-muted-foreground">{icon}</div>
										{label ?? value}
									</InlineComboboxItem>
								),
							)}
						</InlineComboboxGroup>
					))}
				</InlineComboboxContent>
			</InlineCombobox>

			{props.children}
		</PlateElement>
	);
}
