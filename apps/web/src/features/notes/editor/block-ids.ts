// Every block of a page needs an id of its own: block selection, dragging and the block menu find blocks by it, so two
// blocks with one id are both deleted when one is selected. Two things keep that from happening.
//
// New blocks: Plate's `NodeId` gives a split or inserted block its id by changing the operation on the way in, and
// slate-yjs records the operation it is handed. So `NodeId` has to be the outer of the two, or the stored page keeps the
// old id. It must also leave alone what comes from the document (another device, undo, redo): an id changed there would
// only be changed in this editor, not in the page.
//
// Pages stored before this have equal ids, and an editor of that time still adds such blocks, or blocks with none. They
// are not touched on opening or arriving; `repairBlockIds` gives them ids of their own right before something goes by id.
import { DndPlugin } from "@platejs/dnd";
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { TogglePlugin } from "@platejs/toggle/react";
import {
	ElementApi,
	NodeApi,
	NodeIdPlugin,
	type Path,
	type PathRef,
	type TElement,
} from "platejs";
import type { PlateEditor } from "platejs/react";

/** The part of a slate-yjs editor used here (`@slate-yjs/core` is not a dependency of the web app itself). */
type SharedEditor = {
	sharedRoot: { doc: { transact: (run: () => void, origin: unknown) => void } };
	applyRemoteEvents: (events: unknown, origin: unknown) => void;
	isLocalOrigin: (origin: unknown) => boolean;
	flushLocalChanges: () => void;
};

const shared = (editor: unknown): SharedEditor | null =>
	typeof (editor as Partial<SharedEditor>).applyRemoteEvents === "function"
		? (editor as SharedEditor)
		: null;

/** The origin of the repair's transaction: ours (not applied back to the editor), but none that undo tracks. */
const REPAIR = Symbol("repair-block-ids");

/** Makes a change that reaches the other devices like any edit and is no step of undo. */
export function outsideUndo(editor: PlateEditor, change: () => void): void {
	const yjs = shared(editor);
	// what is still waiting is a step of its own, under its own origin
	yjs?.flushLocalChanges();
	editor.tf.withoutSaving(() => {
		change();
		// A transaction inside another takes the outer one's origin.
		yjs?.sharedRoot.doc.transact(() => yjs.flushLocalChanges(), REPAIR);
	});
}

/** Editors that are applying a change from the document right now. */
const applyingRemote = new WeakSet<object>();

export const isApplyingRemote = (editor: object) => applyingRemote.has(editor);

/**
 * Gives every block whose id an earlier block already has a new one, and every block without one an id (`missing`), and
 * says whether it changed anything. The first block of an id keeps it. The new ids for a shared one follow from the old,
 * so two devices that do this at the same moment choose the same ones. An open toggle stays open. It reaches the other
 * devices like any edit, is no step of undo, and does nothing in a page that can only be read.
 */
export function repairBlockIds(
	editor: PlateEditor,
	{ missing = true }: { missing?: boolean } = {},
): boolean {
	if (editor.api.isReadOnly()) return false;
	const taken = new Set<string>();
	const again: { path: Path; id?: string }[] = [];
	for (const [node, path] of NodeApi.nodes(editor)) {
		if (path.length === 0 || !ElementApi.isElement(node)) continue;
		if (typeof node.id !== "string") {
			if (missing && editor.api.isBlock(node)) again.push({ path });
		} else if (taken.has(node.id)) again.push({ path, id: node.id });
		else taken.add(node.id);
	}
	if (again.length === 0) return false;

	const { idCreator } = editor.getOptions(NodeIdPlugin);
	const open = editor.getOption(TogglePlugin, "openIds");
	const alsoOpen: string[] = [];
	const newId = (old: string | undefined) => {
		if (old === undefined) return (idCreator as () => string)();
		let n = 2;
		while (taken.has(`${old}-${n}`)) n += 1;
		return `${old}-${n}`;
	};
	const renumber = () => {
		for (const { path, id } of again) {
			const next = newId(id);
			taken.add(next);
			if (id !== undefined && open?.has(id)) alsoOpen.push(next);
			// The operation itself: `setNodes` is turned onto the selected blocks while there is a block selection.
			// biome-ignore lint/suspicious/noExplicitAny: Plate types `apply` as unknown
			(editor as any).apply({
				type: "set_node",
				path,
				properties: id === undefined ? {} : { id },
				newProperties: { id: next },
			});
		}
	};
	outsideUndo(editor, renumber);
	if (alsoOpen.length > 0)
		editor.getApi(TogglePlugin).toggle.toggleIds(alsoOpen, true);
	return true;
}

const selected = (editor: PlateEditor): Set<string> =>
	editor.getOption(BlockSelectionPlugin, "selectedIds") ?? new Set();

const opened = (editor: PlateEditor): Set<string> =>
	editor.getOption(TogglePlugin, "openIds") ?? new Set();

/** Editors in which a drag handle is pressed: from then on the drag goes by the ids it finds. */
const pressed = new WeakSet<object>();

export function holdHandle(editor: PlateEditor, down: boolean) {
	if (down) pressed.add(editor);
	else pressed.delete(editor);
}

/** The blocks a pressed handle is about to take along (Plate keeps their ids; one block alone needs none here). */
const dragged = (editor: PlateEditor): Set<string> => {
	if (!pressed.has(editor)) return new Set();
	const id = editor.getOption(DndPlugin, "draggingId") as unknown;
	return new Set(Array.isArray(id) ? (id as string[]) : []);
};

/**
 * Remembers where the selected blocks, the open toggles and the blocks to drag are, and gives back what puts all of them
 * onto those blocks again after a change from elsewhere: that change can bring a block with the same id above one of
 * them, or give it another id. A block that was moved or removed has no place any more: it leaves the selection, and its
 * id goes to no other block's.
 */
function keepPlaces(editor: PlateEditor) {
	const ids = new Set([
		...selected(editor),
		...opened(editor),
		...dragged(editor),
	]);
	if (ids.size === 0) return null;
	const places: { id: string; ref: PathRef }[] = [];
	for (const [node, path] of NodeApi.nodes(editor)) {
		if (path.length === 0 || !ElementApi.isElement(node)) continue;
		if (ids.has(node.id as string))
			places.push({ id: node.id as string, ref: editor.api.pathRef(path) });
	}

	return () => {
		// with a handle pressed, a drag is about to go by ids: they have to mean one block each
		if (pressed.has(editor)) repairBlockIds(editor, { missing: false });
		// a selection that now means two blocks: tell them apart first
		const seen = new Set<string>();
		for (const [node] of NodeApi.nodes(editor)) {
			const id = (node as TElement).id as string | undefined;
			if (id === undefined) continue;
			if (seen.has(id) && selected(editor).has(id)) {
				repairBlockIds(editor, { missing: false });
				break;
			}
			seen.add(id);
		}

		const moved = new Map<string, string[]>();
		for (const { id, ref } of places) {
			const path = ref.unref();
			const node = path && NodeApi.get(editor, path);
			const now = (node as TElement | undefined)?.id as string | undefined;
			if (now !== undefined) moved.set(id, [...(moved.get(id) ?? []), now]);
		}
		const had = new Set(places.map((place) => place.id));
		const follow = (before: Set<string>, gone: "leave" | "keep") => {
			const after = new Set(
				[...before].flatMap(
					(id) =>
						moved.get(id) ?? (gone === "leave" && had.has(id) ? [] : [id]),
				),
			);
			const same =
				after.size === before.size && [...after].every((id) => before.has(id));
			return same ? null : after;
		};
		const selection = follow(selected(editor), "leave");
		if (selection) {
			const anchor = editor.getOption(BlockSelectionPlugin, "anchorId");
			if (anchor)
				editor.setOption(
					BlockSelectionPlugin,
					"anchorId",
					moved.get(anchor)?.[0] ?? (had.has(anchor) ? null : anchor),
				);
			editor.setOption(BlockSelectionPlugin, "selectedIds", selection);
		}
		const open = follow(opened(editor), "keep");
		if (open) editor.setOption(TogglePlugin, "openIds", open);
		const carried = follow(dragged(editor), "leave");
		if (carried) editor.setOption(DndPlugin, "draggingId", [...carried]);
	};
}

/**
 * `NodeId` around slate-yjs (the low priority: its overrides are applied after the Yjs plugin's), and the repair before
 * blocks are selected from the keyboard and whenever blocks become selected, so that an id in a selection always means
 * one block.
 */
export const BlockIdPlugin = NodeIdPlugin.configure(({ editor }) => ({
	priority: -1,
	options: { filter: () => !applyingRemote.has(editor) },
})).extend({
	extendEditor: ({ editor }) => {
		const plate = editor as unknown as PlateEditor;
		plate
			.getOptionsStore(BlockSelectionPlugin)
			?.subscribe("selectedIds", () => {
				if (selected(plate).size > 0) repairBlockIds(plate, { missing: false });
			});

		// Escape selects the block of the cursor. It reads that block's id itself, so the repair has to come first.
		const select = plate.tf.escape;
		plate.tf.escape = () => {
			if (plate.selection) repairBlockIds(plate);
			return select();
		};
		// Ctrl/Cmd+A ends here when it selects blocks (not when it only marks the text of a line).
		const blocks = (plate.api as { blockSelection?: { selectAll: () => void } })
			.blockSelection;
		if (blocks) {
			const selectAll = blocks.selectAll;
			blocks.selectAll = () => {
				repairBlockIds(plate);
				selectAll();
			};
		}

		const yjs = shared(editor);
		if (yjs) {
			const isLocalOrigin = yjs.isLocalOrigin;
			yjs.isLocalOrigin = (origin) =>
				origin === REPAIR || isLocalOrigin(origin);

			const apply = yjs.applyRemoteEvents;
			yjs.applyRemoteEvents = (events, origin) => {
				const restore = keepPlaces(plate);
				// Held back so that what the normalizers add afterwards counts as ours again.
				plate.tf.withoutNormalizing(() => {
					applyingRemote.add(editor);
					try {
						apply(events, origin);
					} finally {
						applyingRemote.delete(editor);
					}
				});
				yjs.flushLocalChanges();
				restore?.();
			};
		}
		return editor;
	},
});
