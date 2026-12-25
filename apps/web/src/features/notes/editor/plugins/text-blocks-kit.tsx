// What the text lane puts into a line or between blocks: the date chip and the table of contents.
import { KEYS, type TElement } from "platejs";
import { createPlatePlugin } from "platejs/react";
import { guarded } from "@/features/notes/editor/ui/guard";
import { RevealPlugin } from "../reveal";
import { ContentsElement } from "../ui/contents";
import { DateElement } from "../ui/date-node";

const DatePlugin = createPlatePlugin({
	key: KEYS.date,
	node: {
		isElement: true,
		isInline: true,
		isVoid: true,
		component: guarded(DateElement),
	},
	handlers: {
		// Enter on a selected date opens its field.
		onKeyDown: ({ editor, event }) => {
			if (event.key !== "Enter" || event.shiftKey || editor.api.isExpanded())
				return;
			const found = editor.api.node<TElement>({
				match: { type: editor.getType(KEYS.date) },
				voids: true,
			});
			if (!found || editor.dom.readOnly) return;
			event.preventDefault();
			const inside = editor.api.toDOMNode(found[0]);
			inside?.querySelector<HTMLButtonElement>("button.nt-date")?.click();
			return true;
		},
	},
});

const ContentsPlugin = createPlatePlugin({
	key: "toc",
	node: { isElement: true, isVoid: true, component: guarded(ContentsElement) },
}).overrideEditor(({ api: { isEmpty } }) => ({
	api: {
		// It has no text, but it is something: it is not removed as an empty line.
		isEmpty: (target, options) =>
			(target as { type?: string } | null)?.type !== "toc" &&
			isEmpty(target, options),
	},
}));

export const TextBlocksKit = [DatePlugin, ContentsPlugin, RevealPlugin];
