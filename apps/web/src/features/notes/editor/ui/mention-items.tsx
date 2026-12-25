// Mentions and live cards as entries of the menus (the "/" menu and "Insert" of the toolbar).
import { AtSignIcon, SquareActivityIcon } from "lucide-react";
import type { PlateEditor } from "platejs/react";
import { insertAtInput, insertCardInput } from "../mention-transforms";

/** After the menu has closed and the keyboard is back in the page, so that the list keeps it. */
const later = (run: () => void) => void setTimeout(run, 0);

export const mentionGroups = [
	{
		group: "neod",
		items: [
			{
				value: "action_mention",
				label: "Mention",
				icon: <AtSignIcon />,
				keywords: ["@", "page", "machine", "stack", "link", "thing"],
				// The list takes the keyboard itself.
				focusEditor: false,
				onSelect: (editor: PlateEditor) => later(() => insertAtInput(editor)),
			},
			{
				value: "action_card",
				label: "Live card",
				icon: <SquareActivityIcon />,
				keywords: ["status", "machine", "stack", "backup", "neod"],
				// The list takes the keyboard itself.
				focusEditor: false,
				onSelect: (editor: PlateEditor) => later(() => insertCardInput(editor)),
			},
		],
	},
];
