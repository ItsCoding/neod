// The block "Database": an element without text of its own that names a database and a view.

import { PathApi, type PathRef } from "platejs";
import {
	createPlatePlugin,
	type PlateEditor,
	useEditorRef,
	usePluginOption,
} from "platejs/react";
import { lazy, Suspense } from "react";
import { makeRoom } from "@/features/notes/editor/room";
import { guarded } from "@/features/notes/editor/ui/guard";
import { useNoteEditorEnv } from "../context";
import { DATABASE_BLOCK, insertDatabaseBlock } from "../database-element";
import { DatabaseElement } from "../ui/database-node";

const DatabasePicker = lazy(() => import("../../db/DatabasePicker"));

export type Picking = {
	at: PathRef;
	/** "new": straight to a new database. */
	start: "choose" | "new";
};

function PickerHost() {
	const editor = useEditorRef();
	const { noteId } = useNoteEditorEnv();
	const picking = usePluginOption(DatabasePlugin, "picking");
	if (!picking) return null;
	const close = () => {
		picking.at.unref();
		editor.setOption(DatabasePlugin, "picking", null);
	};
	return (
		<Suspense fallback={null}>
			<DatabasePicker
				noteId={noteId}
				onClose={() => {
					close();
					editor.tf.focus();
				}}
				onPick={(databaseId, viewId) => {
					const at = picking.at.current ?? [editor.children.length - 1];
					close();
					insertDatabaseBlock(editor, at, databaseId, viewId);
					editor.tf.focus();
				}}
				start={picking.start}
			/>
		</Suspense>
	);
}

export const DatabasePlugin = createPlatePlugin({
	key: DATABASE_BLOCK,
	node: { isElement: true, isVoid: true, component: guarded(DatabaseElement) },
	options: { picking: null as Picking | null },
	render: { afterEditable: PickerHost },
	handlers: {
		onKeyDown: ({ editor, event }) => {
			if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)
				return;
			const block = editor.api.block();
			if (block?.[0].type !== DATABASE_BLOCK) return;
			const [element, path] = block;
			// Enter on the block goes into its table, board or list.
			if (event.key === "Enter") {
				const inside = editor.api.toDOMNode(element);
				const cell =
					inside?.querySelector<HTMLElement>(
						'.db-table [tabindex="0"], .db-todo [data-row-main][tabindex="0"], .db-board [data-cell][tabindex="0"], .db-cal [data-cal-day][tabindex="0"]',
					) ??
					// A board with no card yet.
					inside?.querySelector<HTMLElement>(".db-board .db-newcard");
				if (!cell) return;
				event.preventDefault();
				cell.focus();
				return true;
			}
			// Past it: the browser cannot move the cursor up or down out of a block without text.
			if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
			const up = event.key === "ArrowUp";
			const to = up ? PathApi.previous(path) : PathApi.next(path);
			const point =
				to && editor.api.node(to) && editor.api[up ? "end" : "start"](to);
			if (!point) return;
			event.preventDefault();
			editor.tf.select(point);
			return true;
		},
	},
}).overrideEditor(({ editor, api: { isEmpty } }) => ({
	api: {
		// It has no text, but it is something: it is not removed as an empty block.
		isEmpty: (target, options) =>
			!(
				target &&
				"type" in (target as object) &&
				(target as { type?: unknown }).type === DATABASE_BLOCK
			) && isEmpty(target, options),
	},
}));

export const DatabaseKit = [DatabasePlugin];

/** Asks which database to show after the block the cursor is in. */
export function askForDatabase(editor: PlateEditor, start: Picking["start"]) {
	makeRoom(editor, "database");
	const at = editor.api.block()?.[1] ?? [editor.children.length - 1];
	editor.setOption(DatabasePlugin, "picking", {
		at: editor.api.pathRef(at),
		start,
	});
}
