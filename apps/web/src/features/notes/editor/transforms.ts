// Block transforms of the editor's menus (slash, "Insert", "Turn into"). Vendored from the Plate playground template
// (MIT, see THIRD-PARTY-NOTICES.md) and cut down: the template's date, footnote, equation, table of contents, drawing and
// suggestion blocks are not part of the notes app.

import { MEMORY_PARAGRAPH_ELEMENT } from "@neo/shared";
import { insertCallout } from "@platejs/callout";
import { insertCodeBlock, toggleCodeBlock } from "@platejs/code-block";
import { toggleColumnGroup } from "@platejs/layout";
import { triggerFloatingLink } from "@platejs/link/react";
import { insertFilePlaceholder, insertMedia } from "@platejs/media";
import { TablePlugin } from "@platejs/table/react";
import {
	getPluginByType,
	KEYS,
	type NodeEntry,
	type Path,
	PathApi,
	type TElement,
} from "platejs";
import type { PlateEditor } from "platejs/react";
import { makeRoom } from "@/features/notes/editor/room";
import { DATABASE_BLOCK } from "./database-element";
import { DRAWN_BOXES, drawnBlockMap } from "./drawn-transforms";

const ACTION_THREE_COLUMNS = "action_three_columns";

const insertList = (editor: PlateEditor, type: string) => {
	editor.tf.insertNodes(
		editor.api.create.block({ indent: 1, listStyleType: type }),
		{ select: true },
	);
};

const createBlockquote = (editor: PlateEditor) => ({
	children: [editor.api.create.block({ type: KEYS.p })],
	type: KEYS.blockquote,
});

const selectBlockquoteStart = (editor: PlateEditor, path: Path) => {
	const start = editor.api.start(path.concat([0]));
	if (start) editor.tf.select(start);
};

const insertBlockMap: Record<
	string,
	(editor: PlateEditor, type: string) => void
> = {
	[KEYS.listTodo]: insertList,
	[KEYS.ol]: insertList,
	[KEYS.ul]: insertList,
	[KEYS.callout]: (editor) => insertCallout(editor, { select: true }),
	[KEYS.codeBlock]: (editor) => insertCodeBlock(editor, { select: true }),
	[KEYS.file]: (editor) => insertFilePlaceholder(editor, { select: true }),
	[KEYS.img]: (editor) => insertMedia(editor, { select: true, type: KEYS.img }),
	[KEYS.mediaEmbed]: (editor) =>
		insertMedia(editor, { select: true, type: KEYS.mediaEmbed }),
	[KEYS.table]: (editor) =>
		editor.getTransforms(TablePlugin).insert.table({}, { select: true }),
	...drawnBlockMap,
};

const insertInlineMap: Record<
	string,
	(editor: PlateEditor, type: string) => void
> = {
	[KEYS.link]: (editor) => triggerFloatingLink(editor, { focused: true }),
};

type InsertBlockOptions = { upsert?: boolean };

export const insertBlock = (
	editor: PlateEditor,
	type: string,
	options: InsertBlockOptions = {},
) => {
	const { upsert = false } = options;
	editor.tf.withoutNormalizing(() => {
		makeRoom(editor, type);
		const block = editor.api.block();
		if (!block) return;
		const [currentNode, path] = block;
		const isCurrentBlockEmpty = editor.api.isEmpty(currentNode);
		const isSameBlockType = type === getBlockType(currentNode);
		if (upsert && isCurrentBlockEmpty && isSameBlockType) return;

		if (type === KEYS.blockquote) {
			const insertPath = PathApi.next(path);
			editor.tf.insertNodes(createBlockquote(editor), { at: insertPath });
			if (!isSameBlockType && isCurrentBlockEmpty) {
				editor.tf.removeNodes({ at: path });
			}
			selectBlockquoteStart(
				editor,
				isCurrentBlockEmpty && !isSameBlockType ? path : insertPath,
			);
			return;
		}
		if (type in insertBlockMap) {
			insertBlockMap[type]?.(editor, type);
		} else {
			editor.tf.insertNodes(editor.api.create.block({ type }), {
				at: PathApi.next(path),
				select: true,
			});
		}
		if (!isSameBlockType) {
			editor.tf.removeNodes({ previousEmptyBlock: true });
		}
	});
};

export const insertInlineElement = (editor: PlateEditor, type: string) => {
	makeRoom(editor, "inline");
	insertInlineMap[type]?.(editor, type);
};

const setList = (
	editor: PlateEditor,
	type: string,
	entry: NodeEntry<TElement>,
) => {
	editor.tf.setNodes(
		editor.api.create.block({ indent: 1, listStyleType: type }),
		{ at: entry[1] },
	);
};

const setBlockMap: Record<
	string,
	(editor: PlateEditor, type: string, entry: NodeEntry<TElement>) => void
> = {
	[KEYS.listTodo]: setList,
	[KEYS.ol]: setList,
	[KEYS.ul]: setList,
	[ACTION_THREE_COLUMNS]: (editor) => toggleColumnGroup(editor, { columns: 3 }),
	[KEYS.codeBlock]: (editor) => toggleCodeBlock(editor),
};

export const setBlockType = (
	editor: PlateEditor,
	type: string,
	{ at }: { at?: Path } = {},
) => {
	// A database, or a box of a later version, keeps its type and its place.
	const isLaterBox = (path: Path) => {
		const node = editor.api.node<TElement>(path)?.[0];
		if (node && DRAWN_BOXES.has(node.type)) return true;
		return (
			!!node &&
			editor.api.isVoid(node) &&
			(node.type === DATABASE_BLOCK ||
				node.type === MEMORY_PARAGRAPH_ELEMENT ||
				!getPluginByType(editor, node.type)?.node.isElement)
		);
	};
	if (at && isLaterBox(at)) return;
	editor.tf.withoutNormalizing(() => {
		if (type === KEYS.blockquote) {
			const target = at ?? editor.selection;
			if (!target || editor.api.some({ at: target, match: { type } })) return;
			editor.tf.toggleBlock(type, { ...(at ? { at } : {}), wrap: true });
			return;
		}
		const setEntry = (entry: NodeEntry<TElement>) => {
			const [node, path] = entry;
			if (isLaterBox(path)) return;
			if (node[KEYS.listType]) {
				editor.tf.unsetNodes([KEYS.listType, "indent"], { at: path });
			}
			if (type in setBlockMap) {
				return setBlockMap[type]?.(editor, type, entry);
			}
			if (node.type !== type) {
				editor.tf.setNodes({ type }, { at: path });
			}
		};
		if (at) {
			const entry = editor.api.node<TElement>(at);
			if (entry) {
				setEntry(entry);
				return;
			}
		}
		for (const entry of editor.api.blocks({ mode: "lowest" })) setEntry(entry);
	});
};

export const getBlockType = (block: TElement) => {
	if (block[KEYS.listType]) {
		if (block[KEYS.listType] === KEYS.ol) return KEYS.ol;
		if (block[KEYS.listType] === KEYS.listTodo) return KEYS.listTodo;
		return KEYS.ul;
	}
	return block.type;
};
