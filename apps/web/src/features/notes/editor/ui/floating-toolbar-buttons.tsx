// The buttons of the floating toolbar (shown over selected text). Based on the Plate playground template (MIT, see
// THIRD-PARTY-NOTICES.md) without its AI, comment, suggestion and equation buttons.
import {
	BoldIcon,
	Code2Icon,
	ItalicIcon,
	StrikethroughIcon,
	UnderlineIcon,
} from "lucide-react";
import { KEYS } from "platejs";
import { useEditorReadOnly } from "platejs/react";

import { LinkToolbarButton } from "./link-toolbar-button";
import { MarkToolbarButton } from "./mark-toolbar-button";
import { MoreToolbarButton } from "./more-toolbar-button";
import { ColourToolbarButton } from "./text-style-buttons";
import { ToolbarGroup } from "./toolbar";
import { TurnIntoToolbarButton } from "./turn-into-toolbar-button";

export function FloatingToolbarButtons() {
	const readOnly = useEditorReadOnly();

	return (
		<>
			{!readOnly && (
				<>
					<ToolbarGroup>
						<TurnIntoToolbarButton />

						<MarkToolbarButton nodeType={KEYS.bold} tooltip="Bold (⌘+B)">
							<BoldIcon />
						</MarkToolbarButton>

						<MarkToolbarButton nodeType={KEYS.italic} tooltip="Italic (⌘+I)">
							<ItalicIcon />
						</MarkToolbarButton>

						<MarkToolbarButton
							nodeType={KEYS.underline}
							tooltip="Underline (⌘+U)"
						>
							<UnderlineIcon />
						</MarkToolbarButton>

						<MarkToolbarButton
							nodeType={KEYS.strikethrough}
							tooltip="Strikethrough (⌘+⇧+X)"
						>
							<StrikethroughIcon />
						</MarkToolbarButton>

						<MarkToolbarButton nodeType={KEYS.code} tooltip="Code (⌘+E)">
							<Code2Icon />
						</MarkToolbarButton>

						<LinkToolbarButton />
					</ToolbarGroup>

					<ToolbarGroup>
						<ColourToolbarButton />
					</ToolbarGroup>

					<ToolbarGroup>
						<MoreToolbarButton />
					</ToolbarGroup>
				</>
			)}
		</>
	);
}
