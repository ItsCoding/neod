// What the text lane puts into a line or between blocks: the date chip and the table of contents.
import { KEYS } from "platejs";
import { createPlatePlugin } from "platejs/react";
import { RevealPlugin } from "../reveal";
import { ContentsElement } from "../ui/contents";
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

const ContentsPlugin = createPlatePlugin({
	key: "toc",
	node: { isElement: true, isVoid: true, component: ContentsElement },
});

export const TextBlocksKit = [DatePlugin, ContentsPlugin, RevealPlugin];
