// How mentions and live cards are put into a page and changed. What is stored stands in `@neo/shared` notes-mentions.

import {
	type MentionKind,
	mentionElement,
	THING_CARD,
	type ThingKind,
	thingCardElement,
} from "@neo/shared";
import { KEYS, NodeApi, PathApi, type TElement } from "platejs";
import type { PlateEditor } from "platejs/react";
import { makeRoom } from "@/features/notes/editor/room";

/** The "@" that is being typed. It is gone once something is picked; an older editor leaves it as it is. */
export const MENTION_INPUT = "mention_input";

export const mentionInput = (card: boolean) => ({
	type: MENTION_INPUT,
	neoInline: true,
	neoVoid: true,
	...(card ? { card: true } : {}),
	children: [{ text: "" }],
});

function insertInput(editor: PlateEditor, card: boolean) {
	makeRoom(editor, card ? "card" : "inline");
	// Only the device that typed it takes the keyboard.
	const user = (editor.meta as { userId?: string }).userId;
	editor.tf.insertNodes({
		...mentionInput(card),
		...(user ? { userId: user } : {}),
	} as TElement);
}

export const insertAtInput = (editor: PlateEditor) =>
	insertInput(editor, false);
/** The same list for a card: machines, stacks and backups. */
export const insertCardInput = (editor: PlateEditor) =>
	insertInput(editor, true);

/** At the cursor, which goes on behind it. */
export function putMention(
	editor: PlateEditor,
	kind: MentionKind,
	ref: string,
	name: string,
) {
	editor.tf.insertNodes(mentionElement(kind, ref, name) as TElement);
	editor.tf.move({ unit: "offset" });
}

/** A block of its own: in place of the empty line it was asked from, else below it. */
export function putCard(
	editor: PlateEditor,
	kind: ThingKind,
	ref: string,
	name: string,
) {
	makeRoom(editor, "card");
	const block = editor.api.block<TElement>();
	if (!block) return;
	const [node, path] = block;
	const card = thingCardElement(kind, ref, name) as TElement;
	const empty = node.type === KEYS.p && NodeApi.string(node) === "";
	const onlyText = node.children.every((child) => "text" in child);
	editor.tf.withoutNormalizing(() => {
		const at = empty && onlyText ? path : PathApi.next(path);
		editor.tf.insertNodes(card, { at });
		const after = PathApi.next(at);
		// Something to type into behind it.
		if (!(empty && onlyText) || !editor.api.node(after))
			if (!editor.api.node(after))
				editor.tf.insertNodes(editor.api.create.block({ type: KEYS.p }), {
					at: after,
				});
		const start = editor.api.start(after);
		if (start) editor.tf.select(start);
	});
}

/** Another thing for a card that is there: the block stays, with its id. */
export function setCard(
	editor: PlateEditor,
	element: TElement,
	kind: ThingKind,
	ref: string,
	name: string,
) {
	const at = editor.api.findPath(element);
	if (!at) return;
	const child = at.concat(0);
	const old = NodeApi.string(element);
	editor.tf.withoutNormalizing(() => {
		// All three are written, also what does not change: when two devices choose at once, the same one then wins every
		// one of them, so the kind of one choice never goes with the id of the other. `name` also says which of the two
		// names is the right one (mention-kit).
		const had = element as TElement & {
			kind?: unknown;
			ref?: unknown;
			name?: unknown;
		};
		editor.tf.apply({
			type: "set_node",
			path: at,
			properties: { kind: had.kind, ref: had.ref, name: had.name },
			newProperties: { kind, ref, name },
		} as never);
		// The name is the text of a box that is not typed into, so it is written as operations.
		if (old)
			editor.tf.apply({
				type: "remove_text",
				path: child,
				offset: 0,
				text: old,
			});
		editor.tf.apply({
			type: "insert_text",
			path: child,
			offset: 0,
			text: name,
		});
	});
}

/** The card as a mention in a line of its own. */
export function cardToMention(editor: PlateEditor, element: TElement) {
	const at = editor.api.findPath(element);
	if (!at || element.type !== THING_CARD) return;
	const { kind, ref } = element as TElement & { kind: ThingKind; ref: string };
	const line = {
		type: KEYS.p,
		children: [
			{ text: "" },
			mentionElement(kind, ref, NodeApi.string(element)),
			{ text: "" },
		],
	};
	editor.tf.withoutNormalizing(() => {
		editor.tf.removeNodes({ at });
		editor.tf.insertNodes(line as TElement, { at });
	});
}

/**
 * The keyboard back into the text, after it was in something that is gone now. The editor may still think it has the
 * keyboard, and would then do nothing: it is told first that it has not.
 */
export function refocus(editor: PlateEditor) {
	editor.tf.blur();
	editor.tf.focus();
}
