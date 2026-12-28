import type { RefObject } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { TOUCH_QUERY, useMediaQuery } from "@/lib/hooks";
import { freeSizes } from "./engine";
import type { GridEditor } from "./useGrid";

/** What to do, for the grid as it is now. */
function hint(columns: number, adding: boolean, touch: boolean): string {
	if (!freeSizes(columns))
		return "Drag a tile by its handle to move it, tap or drag its corner to resize it, or hide it. The status line stays on top.";
	if (!adding)
		return "Drag a tile by its handle, resize it from its corner, or hide it.";
	return touch
		? "Tap a tile in the panel to add it."
		: "Drag a tile from the panel into the grid, or press Enter on it.";
}

/**
 * The panel above the grid in edit mode: what to do, Add tile, Reset layout (this width class only), Done. Done is also the title
 * bar's Edit button turned around.
 */
export function EditBar({
	editor,
	adding,
	addRef,
	onAdd,
	onReset,
}: {
	editor: GridEditor;
	/** The Add tile panel is open. */
	adding: boolean;
	addRef: RefObject<HTMLButtonElement | null>;
	onAdd: () => void;
	onReset: () => void;
}) {
	const touch = useMediaQuery(TOUCH_QUERY, false);
	return (
		<section className="card hm-editbar" aria-label="Edit Overview">
			<div className="hm-eh">
				<Icon name="sliders" size="sm" />
				<b>Edit Overview</b>
				<span>{hint(editor.columns, adding, touch)}</span>
			</div>
			<div className="hm-ea">
				<Button
					ref={addRef}
					size="sm"
					icon="plus"
					aria-expanded={adding}
					onClick={onAdd}
				>
					Add tile
				</Button>
				<Button size="sm" icon="undo" onClick={onReset}>
					Reset layout
				</Button>
				<Button
					size="sm"
					variant="primary"
					icon="check"
					onClick={() => void editor.done()}
				>
					Done
				</Button>
			</div>
		</section>
	);
}
