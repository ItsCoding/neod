// Where a thing from a menu may go. Nothing is put into a block of code, and not everything into a cell of a table:
// for those an empty line is made after the block, and the cursor goes there.
import { KEYS, PathApi, type SlateEditor } from "platejs";

/** What a cell of a table does not hold, by the names of the menus. */
const NOT_IN_A_CELL: ReadonlySet<string> = new Set([
	KEYS.table,
	KEYS.codeBlock,
	KEYS.callout,
	"action_diagram",
	"action_two_columns",
	"action_three_columns",
	"action_tabs",
	"toc",
	"card",
	"database",
]);

export function makeRoom(editor: SlateEditor, what: string) {
	if (!editor.selection) return;
	const typeOf = (key: string) => editor.getType(key);
	const highest = (key: string) =>
		[
			...editor.api.nodes({
				at: editor.selection?.anchor.path,
				match: { type: typeOf(key) },
				mode: "highest",
			}),
		][0]?.[1];
	const around =
		(NOT_IN_A_CELL.has(what) || what.startsWith("action_box_")
			? highest(KEYS.table)
			: undefined) ?? highest(KEYS.codeBlock);
	if (!around) return;
	const at = PathApi.next(around);
	editor.tf.insertNodes(editor.api.create.block({ type: typeOf(KEYS.p) }), {
		at,
	});
	const start = editor.api.start(at);
	if (start) editor.tf.select(start);
}
