// The "Insert" menu of the fixed toolbar. Based on the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md); its
// entries are those of the "/" menu (menu-entries.tsx), without the styles of text.
import type { DropdownMenuProps } from "@radix-ui/react-dropdown-menu";
import { PlusIcon } from "lucide-react";
import { useEditorRef } from "platejs/react";
import * as React from "react";

import { insertBlock } from "@/features/notes/editor/transforms";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/features/notes/editor/ui/dropdown-menu";
import { ENTRIES } from "./menu-entries";
import { ToolbarButton, ToolbarMenuGroup } from "./toolbar";

const groups = ENTRIES.filter(({ group }) => group !== "Style").map(
	({ group, items }) => ({
		group,
		items: items.filter((entry) => entry.value !== "action_kbd"),
	}),
);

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
						{nestedItems.map((entry) => (
							<DropdownMenuItem
								className="min-w-[180px]"
								key={entry.value}
								onSelect={() => {
									if (entry.block) insertBlock(editor, entry.value);
									// After the menu has closed, so that the dialog keeps the focus.
									else if (entry.dialog) {
										setTimeout(() => entry.run(editor), 0);
										return;
									} else entry.run(editor);
									editor.tf.focus();
								}}
							>
								{entry.icon}
								{entry.label}
							</DropdownMenuItem>
						))}
					</ToolbarMenuGroup>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
