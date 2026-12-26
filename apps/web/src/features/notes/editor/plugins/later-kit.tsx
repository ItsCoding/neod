// Elements of a later version of neod. This editor has no plugin for them and every change of a page is synced to all
// devices, so it must leave them as they are. It goes by the marks a later element carries, never by its type:
// `neoInline: true` for an element inside a line, `neoVoid: true` for one without editable text.

import { MEMORY_PARAGRAPH_ELEMENT, THING_CARD } from "@neo/shared";
import {
	ElementApi,
	getPluginByType,
	NodeApi,
	type SlateEditor,
} from "platejs";
import { createPlatePlugin } from "platejs/react";
import { DATABASE_BLOCK } from "../database-element";
import { DRAWN_BOXES } from "../drawn-transforms";

/** The normalizing of Slate and Plate alone, without that of the plugins of this editor. */
const plain = new WeakMap<SlateEditor, SlateEditor["tf"]["normalizeNode"]>();

type Marked = { neoInline?: unknown; neoVoid?: unknown; type?: unknown };

/** No plugin of this editor draws the element. */
const isLater = (editor: SlateEditor, node: unknown): node is Marked =>
	ElementApi.isElement(node) &&
	!getPluginByType(editor, node.type)?.node.isElement;

const isLaterVoid = (editor: SlateEditor, node: unknown) =>
	isLater(editor, node) && node.neoVoid === true;

/** A block without text that the shortcuts must not turn into something else. */
const isBox = (editor: SlateEditor, node: unknown) =>
	isLaterVoid(editor, node) ||
	(ElementApi.isElement(node) &&
		(node.type === DATABASE_BLOCK ||
			node.type === MEMORY_PARAGRAPH_ELEMENT ||
			node.type === THING_CARD ||
			DRAWN_BOXES.has(node.type)));

export const LaterKit = [
	createPlatePlugin({ key: "neoLater" }).overrideEditor(
		({ editor, api: { isEmpty, isInline, isVoid }, tf: { toggleBlock } }) => ({
			api: {
				isInline: (element) =>
					(isLater(editor, element) && element.neoInline === true) ||
					isInline(element),
				isVoid: (element) => isLaterVoid(editor, element) || isVoid(element),
				// It has no text, but it is something: a block that holds one is not removed as an empty block.
				isEmpty: (target, options) => {
					const holds =
						ElementApi.isElement(target) &&
						[[target], ...NodeApi.elements(target)].some(([node]) =>
							isLaterVoid(editor, node),
						);
					return !holds && isEmpty(target, options);
				},
			},
			transforms: {
				// The keyboard shortcuts for headings, quotes and code would give a box another type.
				toggleBlock: (type, options) => {
					const at = options?.at ?? editor.selection;
					if (
						at &&
						editor.api.some({
							at,
							voids: true,
							match: (node) => isBox(editor, node),
						})
					)
						return;
					toggleBlock(type, options);
				},
			},
		}),
	),
];

/**
 * A later element without its marks (a mistake of that version) reads as a block. Where it sits among text, Slate would
 * remove it or the text: the element that holds both is left untouched instead.
 */
const isMixedByMistake = (editor: SlateEditor, node: unknown) => {
	if (!ElementApi.isElement(node)) return false;
	const { children } = node;
	const isBlock = (child: unknown) =>
		ElementApi.isElement(child) && !editor.api.isInline(child);
	return (
		children.some(isBlock) &&
		!children.every(isBlock) &&
		(isLater(editor, node) ||
			children.some((child) => isBlock(child) && isLater(editor, child)))
	);
};

/**
 * The first and the last plugin of the kit. The plugins between them tidy what they do not know: the indent plugin takes
 * the indent (and with it the list) from a type it was not told about. A later element is normalized without them.
 */
export const LaterFirstKit = [
	createPlatePlugin({ key: "neoLaterFirst" }).overrideEditor(
		({ editor, tf: { normalizeNode } }) => {
			plain.set(editor, normalizeNode);
			return {};
		},
	),
];
export const LaterLastKit = [
	createPlatePlugin({ key: "neoLaterLast" }).overrideEditor(
		({ editor, tf: { normalizeNode } }) => ({
			transforms: {
				normalizeNode: (entry, options) => {
					if (isMixedByMistake(editor, entry[0])) return;
					const tidy =
						(isLater(editor, entry[0]) && plain.get(editor)) || normalizeNode;
					tidy(entry, options);
				},
			},
		}),
	),
];
