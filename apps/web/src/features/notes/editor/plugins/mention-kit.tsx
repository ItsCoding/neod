import { guarded } from "@/features/notes/editor/ui/guard";
// Mentions ("@") and live cards: the elements, and the "@" that opens the list.

import { MENTION, THING_CARD } from "@neo/shared";
import { withTriggerCombobox } from "@platejs/combobox";
import {
	ElementApi,
	KEYS,
	NodeApi,
	type SlateEditor,
	type TElement,
} from "platejs";
import { createPlatePlugin } from "platejs/react";

import { MentionInputElement } from "@/features/notes/editor/ui/mention-input-node";
import { MentionElement } from "@/features/notes/editor/ui/mention-node";
import { ThingCardElement } from "@/features/notes/editor/ui/thing-card-node";
import { MENTION_INPUT, mentionInput } from "../mention-transforms";

const isType = (node: unknown, type: string) =>
	ElementApi.isElement(node) && node.type === type;

const MentionPlugin = createPlatePlugin({
	key: MENTION,
	node: {
		isElement: true,
		isInline: true,
		isVoid: true,
		component: guarded(MentionElement),
	},
	handlers: {
		// Enter on a selected mention opens its card, as a press does.
		onKeyDown: ({ editor, event }) => {
			if (event.key !== "Enter" || event.shiftKey || editor.api.isExpanded())
				return;
			const found = editor.api.node<TElement>({
				match: (n) => isType(n, MENTION),
				voids: true,
			});
			if (!found) return;
			event.preventDefault();
			editor.api
				.toDOMNode(found[0])
				?.querySelector<HTMLButtonElement>("button.nt-chip")
				?.click();
			return true;
		},
	},
});

const ThingCardPlugin = createPlatePlugin({
	key: THING_CARD,
	node: { isElement: true, isVoid: true, component: guarded(ThingCardElement) },
	handlers: {
		// Enter on a selected card goes to its buttons.
		onKeyDown: ({ editor, event }) => {
			if (event.key !== "Enter" || event.shiftKey || event.ctrlKey) return;
			if (event.metaKey || editor.api.isExpanded()) return;
			const found = editor.api.node<TElement>({
				match: (n) => isType(n, THING_CARD),
				voids: true,
			});
			const button =
				found && editor.api.toDOMNode(found[0])?.querySelector("button");
			if (!button) return;
			event.preventDefault();
			button.focus();
			return true;
		},
	},
}).overrideEditor(({ editor, api: { isEmpty }, tf: { normalizeNode } }) => ({
	transforms: {
		// Two devices that chose another thing at once leave both names run together. Only what is not the name that won
		// is removed: both devices remove the same letters, so nothing doubles again.
		normalizeNode(entry, options) {
			const [node, path] = entry;
			if (isType(node, THING_CARD)) {
				const { name } = node as TElement & { name?: unknown };
				const text = NodeApi.string(node);
				const at = typeof name === "string" ? text.indexOf(name) : -1;
				if (typeof name === "string" && at >= 0 && text !== name) {
					const child = path.concat(0);
					const remove = (offset: number, gone: string) => {
						if (gone)
							editor.tf.apply({
								type: "remove_text",
								path: child,
								offset,
								text: gone,
							});
					};
					remove(at + name.length, text.slice(at + name.length));
					remove(0, text.slice(0, at));
					return;
				}
			}
			normalizeNode(entry, options);
		},
	},
	api: {
		// A card is something, also one whose name was lost: it is not removed as an empty block.
		isEmpty: (target, options) =>
			!isType(target, THING_CARD) && isEmpty(target, options),
	},
}));

const InputPlugin = createPlatePlugin({
	key: MENTION_INPUT,
	editOnly: true,
	node: {
		isElement: true,
		isInline: true,
		isVoid: true,
		component: guarded(MentionInputElement),
	},
});

const TriggerPlugin = createPlatePlugin({
	key: "neoAt",
	editOnly: true,
	options: {
		trigger: "@",
		// after a space or a bracket, or at the start: an address keeps its "@"
		triggerPreviousCharPattern: /^[\s(]?$/,
		createComboboxInput: () => mentionInput(false),
		triggerQuery: (editor: SlateEditor) =>
			!editor.api.some({
				match: { type: editor.getType(KEYS.codeBlock) },
			}),
	},
}).overrideEditor(withTriggerCombobox as never);

export const MentionKit = [
	MentionPlugin,
	ThingCardPlugin,
	InputPlugin,
	TriggerPlugin,
];
