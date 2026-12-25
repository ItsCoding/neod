import { TogglePlugin } from "@platejs/toggle/react";
import { IndentKit } from "@/features/notes/editor/plugins/indent-kit";
import { guarded } from "@/features/notes/editor/ui/guard";
import { ToggleElement } from "@/features/notes/editor/ui/toggle-node";

export const ToggleKit = [
	...IndentKit,
	TogglePlugin.withComponent(guarded(ToggleElement)),
];
