// The block "Database" as it is stored in a page. It names a database and a view and may carry a filter of this place;
// nothing of the database is in the page. `neoVoid` makes a neod that does not know it leave it as it is.
import { DbFilter } from "@neo/shared";
import { type Path, PathApi, type TElement } from "platejs";
import type { PlateEditor } from "platejs/react";

export const DATABASE_BLOCK = "database";

export type DatabaseBlockElement = TElement & {
	databaseId?: unknown;
	viewId?: unknown;
	extra?: unknown;
};

const text = (value: unknown) =>
	typeof value === "string" && value !== "" ? value : null;

/** What a stored block says. A filter this neod cannot read is not applied, and stays as it is. */
export function readDatabaseBlock(element: DatabaseBlockElement) {
	const extra =
		element.extra === undefined ? null : DbFilter.safeParse(element.extra);
	return {
		databaseId: text(element.databaseId),
		viewId: text(element.viewId),
		extra: extra?.success ? (element.extra as DbFilter) : undefined,
		extraUnknown: extra !== null && !extra.success,
	};
}

/** Puts the block after the block at `at`, or in its place when that is an empty paragraph. */
export function insertDatabaseBlock(
	editor: PlateEditor,
	at: Path,
	databaseId: string,
	viewId: string | null,
) {
	const found = editor.api.node<TElement>(at)?.[0];
	// Not inside a table or a code block: after the whole of it.
	let path = at;
	const top = editor.api.node<TElement>(at.slice(0, 1))?.[0];
	if (top && (top.type === "table" || top.type === "code_block"))
		path = at.slice(0, 1);
	const replaces =
		path === at &&
		found?.type === editor.getType("p") &&
		!found.listStyleType &&
		editor.api.string(at) === "" &&
		found.children.length === 1;
	const to = replaces ? path : PathApi.next(path);
	editor.tf.withoutNormalizing(() => {
		editor.tf.insertNodes(
			{
				type: DATABASE_BLOCK,
				neoVoid: true,
				databaseId,
				...(viewId ? { viewId } : {}),
				children: [{ text: "" }],
			},
			{ at: to },
		);
		if (replaces) editor.tf.removeNodes({ at: PathApi.next(to) });
	});
	// The cursor goes on below it.
	const after = PathApi.next(to);
	if (!editor.api.node(after))
		editor.tf.insertNodes(editor.api.create.block({ type: "p" }), {
			at: after,
		});
	const start = editor.api.start(after);
	if (start) editor.tf.select(start);
}
