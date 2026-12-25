// The plugin kit of the notes editor: the Plate playground template's `EditorKit` (MIT, see THIRD-PARTY-NOTICES.md) without
// its AI and copilot kits, comments/discussion/suggestions, docx import and export, Markdown paste/export, mentions, emoji,
// date, equation, table of contents, fonts, colours, alignment and line height.
import { TrailingBlockPlugin } from "platejs";
import type { PlateEditor } from "platejs/react";
import { outsideUndo } from "@/features/notes/editor/block-ids";

import { AutoformatKit } from "@/features/notes/editor/plugins/autoformat-kit";
import { BasicBlocksKit } from "@/features/notes/editor/plugins/basic-blocks-kit";
import { BasicMarksKit } from "@/features/notes/editor/plugins/basic-marks-kit";
import { BlockIdKit } from "@/features/notes/editor/plugins/block-id-kit";
import { BlockMenuKit } from "@/features/notes/editor/plugins/block-menu-kit";
import { BlockPlaceholderKit } from "@/features/notes/editor/plugins/block-placeholder-kit";
import { CalloutKit } from "@/features/notes/editor/plugins/callout-kit";
import { CodeBlockKit } from "@/features/notes/editor/plugins/code-block-kit";
import { ColumnKit } from "@/features/notes/editor/plugins/column-kit";
import { CursorOverlayKit } from "@/features/notes/editor/plugins/cursor-overlay-kit";
import {
	DatabaseKit,
	DatabasePlugin,
} from "@/features/notes/editor/plugins/database-kit";
import { DndKit } from "@/features/notes/editor/plugins/dnd-kit";
import { DrawnKit } from "@/features/notes/editor/plugins/drawn-kit";
import { EmojiKit } from "@/features/notes/editor/plugins/emoji-kit";
import { ExitBreakKit } from "@/features/notes/editor/plugins/exit-break-kit";
import { FindKit } from "@/features/notes/editor/plugins/find-kit";
import { FixedToolbarKit } from "@/features/notes/editor/plugins/fixed-toolbar-kit";
import { FloatingToolbarKit } from "@/features/notes/editor/plugins/floating-toolbar-kit";
import {
	LaterFirstKit,
	LaterKit,
	LaterLastKit,
} from "@/features/notes/editor/plugins/later-kit";
import { LinkKit } from "@/features/notes/editor/plugins/link-kit";
import { ListKit } from "@/features/notes/editor/plugins/list-kit";
import { MediaKit } from "@/features/notes/editor/plugins/media-kit";
import {
	MemoryHeadKit,
	MemoryKit,
} from "@/features/notes/editor/plugins/memory-kit";
import { MentionKit } from "@/features/notes/editor/plugins/mention-kit";
import { SlashKit } from "@/features/notes/editor/plugins/slash-kit";
import { TableKit } from "@/features/notes/editor/plugins/table-kit";
import { TextBlocksKit } from "@/features/notes/editor/plugins/text-blocks-kit";
import { TextStyleKit } from "@/features/notes/editor/plugins/text-style-kit";
import { ToggleKit } from "@/features/notes/editor/plugins/toggle-kit";
import { DatabaseCard } from "@/features/notes/editor/ui/database-card";

export const NotesEditorKit = [
	// Elements of a later version. `LaterFirstKit` stays first and `LaterLastKit` last: see there.
	...LaterFirstKit,
	...LaterKit,
	// An id per block (block selection and dragging go by it)
	...BlockIdKit,

	// Elements
	...BasicBlocksKit,
	...CodeBlockKit,
	...TableKit,
	...ToggleKit,
	...MediaKit,
	...CalloutKit,
	...ColumnKit,
	...DrawnKit,
	...MentionKit,
	...TextBlocksKit,
	...LinkKit,
	...DatabaseKit,
	// A paragraph neod wrote on a Memory page
	...MemoryKit,

	// Marks
	...BasicMarksKit,
	...TextStyleKit,

	// Block style
	...ListKit,

	// Editing
	...EmojiKit,
	...FindKit,
	...SlashKit,
	...AutoformatKit,
	...CursorOverlayKit,
	...BlockMenuKit,
	...DndKit,
	...ExitBreakKit,
	// The line it adds is in no undo step: undoing it would take along what anybody typed into it since.
	TrailingBlockPlugin.configure({
		options: {
			insert: (editor, { insert }) =>
				outsideUndo(editor as PlateEditor, insert),
		},
	}),

	// UI
	...BlockPlaceholderKit,
	...FixedToolbarKit,
	// after the toolbar, so that it stands under it
	...MemoryHeadKit,
	...FloatingToolbarKit,

	...LaterLastKit,
];

/** What writes or offers to write; the rest only draws. */
const WRITING = new Set<string>([
	"fixed-toolbar",
	"floating-toolbar",
	TrailingBlockPlugin.key,
]);

/** The kit of a page that is only looked at (a kept version). */
export const NotesViewKit = NotesEditorKit.filter(
	(plugin) => !WRITING.has(plugin.key),
).map((plugin) =>
	// A version shows a database block by its name alone: no live data.
	plugin.key === DatabasePlugin.key
		? DatabasePlugin.withComponent(DatabaseCard)
		: plugin,
);
