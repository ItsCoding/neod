import { createPlatePlugin } from "platejs/react";

import { FindBar } from "@/features/notes/editor/ui/find-bar";
import { FixedToolbar } from "@/features/notes/editor/ui/fixed-toolbar";
import { FixedToolbarButtons } from "@/features/notes/editor/ui/fixed-toolbar-buttons";

export const FixedToolbarKit = [
	createPlatePlugin({
		key: "fixed-toolbar",
		render: {
			beforeEditable: () => (
				// One block that stays: the search stands under the toolbar.
				<div className="sticky top-0 z-50">
					<FixedToolbar>
						<FixedToolbarButtons />
					</FixedToolbar>
					<FindBar />
				</div>
			),
		},
	}),
];
