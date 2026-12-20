import { TogglePlugin } from "@platejs/toggle/react";

import { IndentKit } from "@/features/notes/editor/plugins/indent-kit";
import { ToggleElement } from "@/features/notes/editor/ui/toggle-node";

export const ToggleKit = [
	...IndentKit,
	TogglePlugin.withComponent(ToggleElement),
];
