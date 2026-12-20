import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { AddTileSheet } from "./AddTileSheet";
import type { GridEditor } from "./useGrid";

/**
 * The panel above the grid in edit mode: what to do, Add tile, Reset layout (this width class only), Done. Done is also the title
 * bar's Edit button turned around.
 */
export function EditBar({
	editor,
	onReset,
}: {
	editor: GridEditor;
	onReset: () => void;
}) {
	const [adding, setAdding] = useState(false);
	return (
		<section className="card hm-editbar" aria-label="Edit Overview">
			<div className="hm-eh">
				<Icon name="sliders" size="sm" />
				<b>Edit Overview</b>
				<span>
					Drag a tile by its handle to move it, resize it from its corner or its
					size menu, or hide it. The status line stays on top.
				</span>
			</div>
			<div className="hm-ea">
				<Button size="sm" icon="plus" onClick={() => setAdding(true)}>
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
			{adding ? (
				<AddTileSheet
					columns={editor.columns}
					onAdd={(def, size, config) => {
						editor.add(def.kind, size, config);
					}}
					onClose={() => setAdding(false)}
				/>
			) : null}
		</section>
	);
}
