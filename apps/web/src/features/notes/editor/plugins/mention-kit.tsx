import { guarded } from "@/features/notes/editor/ui/guard";
// Mentions ("@") and live cards: the elements, and the "@" that opens the list.

import { MENTION, THING_CARD } from "@neo/shared";
import { withTriggerCombobox } from "@platejs/combobox";
import { ElementApi, KEYS, type SlateEditor, type TElement } from "platejs";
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
}).overrideEditor(({ api: { isEmpty } }) => ({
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
