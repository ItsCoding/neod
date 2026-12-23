/** How the file browser lays itself out. */
export interface FilesLayout {
	/** A pane of a split window keeps its rare actions in one "More" menu, whatever the width of its frame. */
	toolbar: "wide" | "narrow" | "split";
	/** Where the folder tree is: beside the list, behind a button (a sheet), or in the sidebar column of the host. */
	tree: "side" | "sheet" | "slot";
	/** The uploads: a list at the foot, or a bar with a summary that opens a sheet. */
	tray: "list" | "bar";
	/** An open file is a screen of its own: the folder's toolbar and notices are not drawn over it. */
	editorScreen: boolean;
}

export function filesLayout({
	hosted,
	wideFrame,
	split,
	slot,
}: {
	/** The browser runs in an app frame (a desktop window, the phone). */
	hosted: boolean;
	/** That frame (without one, the viewport) is wide. */
	wideFrame: boolean;
	/** It is a pane of a split window. */
	split: boolean;
	/** The host has a sidebar column for the places and the tree. */
	slot: boolean;
}): FilesLayout {
	// A narrow app frame (a narrow window, the phone). Outside a frame the browser never takes its narrow form.
	const compact = hosted && !wideFrame;
	return {
		toolbar: split ? "split" : compact ? "narrow" : "wide",
		tree: slot ? "slot" : compact ? "sheet" : "side",
		tray: compact ? "bar" : "list",
		editorScreen: compact,
	};
}
