/** How the file browser lays itself out. */
export interface FilesLayout {
	/** Narrow: two rows, with the rarer actions in New and More. */
	toolbar: "wide" | "narrow";
	/** Where the folder tree is: beside the list, behind "Folder tree" (a sheet), or in the sidebar column of the host. */
	tree: "side" | "sheet" | "slot";
	/** The uploads: a list at the foot, or a bar with a summary that opens a sheet. */
	tray: "list" | "bar";
	/** An open file is a screen of its own: the folder's toolbar and notices are not drawn over it. */
	editorScreen: boolean;
	/** How the toolbar switches between places; "none" where the sidebar column or the app's root screen does it. */
	places: "select" | "menu" | "none";
}

/** A browser narrower than this takes the narrow toolbar; `files.css` hides the tree and two columns at the same width. */
export const NARROW_BELOW = 560;

export function filesLayout({
	hosted,
	wideFrame,
	slot,
	width,
}: {
	/** The browser runs in an app frame (a desktop window, the phone). */
	hosted: boolean;
	/** That frame (without one, the viewport) is wide. */
	wideFrame: boolean;
	/** The host has a sidebar column for the places and the tree. */
	slot: boolean;
	/** The browser's own width in px, once measured. */
	width: number | undefined;
}): FilesLayout {
	// A narrow app frame (a narrow window, the phone).
	const compact = hosted && !wideFrame;
	const narrow = compact || (width !== undefined && width < NARROW_BELOW);
	return {
		toolbar: narrow ? "narrow" : "wide",
		tree: slot ? "slot" : narrow ? "sheet" : "side",
		tray: compact ? "bar" : "list",
		editorScreen: compact,
		places: slot || compact ? "none" : narrow ? "menu" : "select",
	};
}
