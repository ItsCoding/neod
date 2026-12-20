import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { yTextToSlateElement } from "@slate-yjs/core";
import * as Y from "yjs";
import type {
	NoteContentSource,
	NoteTreeNode,
	NoteTreeReader,
} from "./ports.js";
import type { NotesStore } from "./store.js";

// The two ports N2's attachments and JSON backup read through, over N1's store: the tree (with the trash state of a
// note decided by its ancestors too) and the content of a page (the Slate JSON of its Yjs document).

type Row = ReturnType<NotesStore["tree"]>[number];

const toNode = (row: Row, trashedAt: number | null): NoteTreeNode => ({
	id: row.id,
	parentId: row.parentId,
	kind: row.kind,
	title: row.title,
	trashedAt,
	tags: row.tags,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
});

/**
 * A note counts as trashed when it or any folder above it is. The store trashes a subtree as one, so this is the same
 * answer; computing it here keeps the backup safe if a page ever stays live below a trashed folder (it would otherwise be
 * exported next to the live notes). A parent cycle cannot exist (the store refuses it), but the walk is bounded anyway.
 */
function withInheritedTrash(rows: Row[]): NoteTreeNode[] {
	const byId = new Map(rows.map((row) => [row.id, row]));
	return rows.map((row) => {
		let trashedAt = row.trashedAt;
		let parent = row.parentId === null ? undefined : byId.get(row.parentId);
		for (
			let depth = 0;
			parent && trashedAt === null && depth < 64;
			depth += 1
		) {
			trashedAt = parent.trashedAt;
			parent = parent.parentId === null ? undefined : byId.get(parent.parentId);
		}
		return toNode(row, trashedAt);
	});
}

export function createNoteTreeReader(
	store: Pick<NotesStore, "tree" | "get">,
): NoteTreeReader {
	return {
		nodes: () => withInheritedTrash(store.tree()),
		get(id) {
			const row = store.get(id);
			if (!row) return null;
			let trashedAt = row.trashedAt;
			let parent = row.parentId === null ? undefined : store.get(row.parentId);
			for (
				let depth = 0;
				parent && trashedAt === null && depth < 64;
				depth += 1
			) {
				trashedAt = parent.trashedAt;
				parent =
					parent.parentId === null ? undefined : store.get(parent.parentId);
			}
			return toNode(row, trashedAt);
		},
	};
}

/**
 * Rebuilds the document of a page from the store (snapshot + updates; every accepted update is saved before it is relayed,
 * so this is what the open editors have) and converts the shared type `content` to Slate with slate-yjs, the binding the
 * editor uses. `null` for a note that has no document yet or no longer exists. A document that cannot be read throws, so
 * the backup keeps the note pending and shows the error instead of writing an empty copy over a good one.
 */
export function createNoteContentSource(
	store: Pick<NotesStore, "get" | "loadDoc">,
): NoteContentSource {
	return {
		async slateJson(id) {
			const node = store.get(id);
			if (node?.kind !== "page") return null;
			const state = store.loadDoc(id);
			if (state.snapshot === null && state.updates.length === 0) return null;
			const doc = new Y.Doc();
			try {
				if (state.snapshot) Y.applyUpdate(doc, state.snapshot);
				for (const update of state.updates) Y.applyUpdate(doc, update.bytes);
				const element = yTextToSlateElement(
					doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText),
				);
				return element.children as unknown[];
			} finally {
				doc.destroy();
			}
		},
	};
}
