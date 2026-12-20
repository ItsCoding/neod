import { createPlatePlugin } from "platejs/react";

import { FloatingToolbar } from "@/features/notes/editor/ui/floating-toolbar";
import { FloatingToolbarButtons } from "@/features/notes/editor/ui/floating-toolbar-buttons";

export const FloatingToolbarKit = [
	createPlatePlugin({
		key: "floating-toolbar",
		render: {
			afterEditable: () => (
				<FloatingToolbar>
					<FloatingToolbarButtons />
				</FloatingToolbar>
			),
		},
	}),
];
