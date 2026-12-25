import type { Path } from "platejs";
import { useEditorRef } from "platejs/react";
import { useCallback } from "react";
import { useNotesApi } from "../queries";
import { useNoteEditorEnv } from "./context";
import { listAt, turnIntoTodo, turnTarget } from "./turn-into-todo";

/**
 * "Turn into to-do list" for the menus. `count`: how many entries it would make now, 0 when it would say why not, null
 * when what is selected has no check list and the menu says nothing of it.
 */
export function useTurnIntoTodo() {
	const editor = useEditorRef();
	const api = useNotesApi();
	const {
		noteId,
		title = "",
		catchUp = async () => "offline" as const,
		left,
		notify,
	} = useNoteEditorEnv();

	const count = useCallback(
		(selected: readonly Path[] = []): number | null => {
			const target = noteId ? turnTarget(editor, selected) : null;
			const list = target && listAt(editor, target, title);
			if (!list) return null;
			return "refused" in list ? 0 : list.items.length;
		},
		[editor, noteId, title],
	);

	const run = useCallback(
		(selected: readonly Path[] = []) => {
			const target = turnTarget(editor, selected);
			if (!noteId || !target) return;
			void turnIntoTodo(editor, target, {
				api: api.db,
				noteId,
				noteTitle: title,
				catchUp,
				left,
				notify,
			});
		},
		[editor, api, noteId, title, catchUp, left, notify],
	);

	return { count, run };
}
