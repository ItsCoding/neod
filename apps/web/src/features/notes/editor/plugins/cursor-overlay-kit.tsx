import { CursorOverlayPlugin } from "@platejs/selection/react";

import { CursorOverlay } from "@/features/notes/editor/ui/cursor-overlay";

export const CursorOverlayKit = [
	CursorOverlayPlugin.configure({
		render: {
			afterEditable: () => <CursorOverlay />,
		},
	}),
];
