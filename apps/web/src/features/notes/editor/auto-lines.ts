// The line that is put into a tab that was emptied. It is in no step of undo: an undo would take along what
// anybody typed into it since. The undo that brings the block's own content back takes the line away again, if nobody
// wrote into it.
import {
	ElementApi,
	KEYS,
	type Operation,
	type Path,
	PathApi,
	type TElement,
} from "platejs";
import type { PlateEditor } from "platejs/react";
import { isApplyingRemote, outsideUndo } from "./block-ids";

type Popped = (event: { type: "undo" | "redo" }) => void;
type YEditor = PlateEditor & {
	undoManager?: { on(event: "stack-item-popped", listener: Popped): void };
};

const made = new WeakMap<PlateEditor, Set<string>>();

function tidy(editor: PlateEditor, ids: Set<string>) {
	for (const id of ids) {
		const [found] = [
			...editor.api.nodes<TElement>({ at: [], match: { id } }),
		].slice(0, 1);
		if (!found) continue;
		const [line, path] = found;
		const untouched =
			line.type === editor.getType(KEYS.p) &&
			line.children.every((child) => "text" in child && child.text === "");
		const [around] = editor.api.node<TElement>(PathApi.parent(path)) ?? [];
		const others = around?.children.filter(
			(child) => "children" in child && child !== line,
		);
		// (a tab always has its name beside the line)
		const needed = (others?.length ?? 0) <= (around?.type === "tab" ? 1 : 0);
		if (!untouched || needed) continue;
		ids.delete(id);
		outsideUndo(editor, () => editor.tf.removeNodes({ at: path }));
	}
}

export function insertAutoLine(editor: PlateEditor, at: Path) {
	outsideUndo(editor, () => {
		// before the editor fills the empty block with a text of its own
		editor.tf.withoutNormalizing(() => {
			editor.tf.insertNodes(editor.api.create.block(), { at });
		});
	});
	const id = editor.api.node<TElement>(at)?.[0].id;
	const undoList = (editor as YEditor).undoManager;
	if (typeof id !== "string" || !undoList) return;
	let ids = made.get(editor);
	if (!ids) {
		const kept = new Set<string>();
		ids = kept;
		made.set(editor, kept);
		undoList.on("stack-item-popped", ({ type }) => {
			if (type === "undo") tidy(editor, kept);
		});
	}
	ids.add(id);
}

/**
 * Applies `operation` and, when this device's own change took the last block out of a tab, puts a line in its place.
 * `holds` is how many children the element has before: a tab has its name beside its block.
 */
export function keepingALine(
	editor: PlateEditor,
	operation: Operation,
	apply: (operation: Operation) => void,
	type: string,
	holds: number,
) {
	let around: { current: Path | null; unref(): Path | null } | null = null;
	if (
		(operation.type === "move_node" || operation.type === "remove_node") &&
		!isApplyingRemote(editor)
	) {
		const parent = PathApi.parent(operation.path);
		const [element] = parent.length
			? (editor.api.node<TElement>(parent) ?? [])
			: [];
		const leaving = element?.children[operation.path.at(-1) as number];
		if (
			element?.type === editor.getType(type) &&
			element.children.length === holds &&
			ElementApi.isElement(leaving) &&
			!editor.api.isInline(leaving) &&
			operation.path.at(-1) === holds - 1 &&
			// within the element it is not leaving it
			!(
				operation.type === "move_node" &&
				PathApi.isAncestor(parent, operation.newPath)
			)
		)
			around = editor.api.pathRef(parent);
	}
	apply(operation);
	if (!around) return;
	const ref = around;
	// After the change that took the block out is through.
	queueMicrotask(() => {
		const at = ref.unref();
		const [now] = at ? (editor.api.node<TElement>(at) ?? []) : [];
		const rest = now?.children.slice(holds - 1) ?? [];
		if (at && now && rest.every((child) => "text" in child && !child.text))
			insertAutoLine(editor, [...at, holds - 1]);
	});
}
