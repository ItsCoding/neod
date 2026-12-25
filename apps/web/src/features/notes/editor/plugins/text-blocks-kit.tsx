// What the text lane puts into a line or between blocks: the date chip.
import { KEYS } from "platejs";
import { createPlatePlugin } from "platejs/react";
import { DateElement } from "../ui/date-node";

const DatePlugin = createPlatePlugin({
	key: KEYS.date,
	node: {
		isElement: true,
		isInline: true,
		isVoid: true,
		component: DateElement,
	},
});

export const TextBlocksKit = [DatePlugin];
