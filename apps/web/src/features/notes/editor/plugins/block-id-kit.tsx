import { createPlatePlugin, toPlatePlugin } from "platejs/react";

import { BlockIdPlugin } from "@/features/notes/editor/block-ids";
import { BlockIdRepair } from "@/features/notes/editor/ui/block-id-repair";

export const BlockIdKit = [
	toPlatePlugin(BlockIdPlugin),
	createPlatePlugin({
		key: "blockIdRepair",
		render: { afterEditable: BlockIdRepair },
	}),
];
