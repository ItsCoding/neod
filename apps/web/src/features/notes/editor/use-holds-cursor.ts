import { PathApi, type TElement } from "platejs";
import { useEditorRef, useSelected } from "platejs/react";

/**
 * Whether the cursor is somewhere in `element`. It asks slate-react's "selected", which costs a fraction of a
 * `useEditorSelector` for each element on each key: a page can hold hundreds of boxes and tabs.
 */
export function useHoldsCursor(element: TElement): boolean {
	const editor = useEditorRef();
	if (!useSelected()) return false;
	const at = editor.api.findPath(element);
	const cursor = editor.selection?.anchor.path;
	return !!at && !!cursor && PathApi.isAncestor(at, cursor);
}
